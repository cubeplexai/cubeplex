import hashlib
import json
from types import SimpleNamespace

import pytest

from cubeplex.services import creation_brief as b


class Volume:
    def __init__(self):
        self.data = {}

    async def upload(self, pairs):
        self.data.update(pairs)

    async def download(self, keys):
        return [(key, self.data[key]) for key in keys]


def sha(data):
    return hashlib.sha256(data).hexdigest()


@pytest.mark.asyncio
async def test_frozen_private_brief(monkeypatch):
    monkeypatch.setenv("STUDIO_BRIEF_SKILL_DIGEST", "pinned")
    theme = "季度原值 -125.3400"
    msg = "历史\n历史材料 JSON：\n[]\n本轮要求 JSON：\n" + json.dumps({"theme": theme})
    row = SimpleNamespace(data={**b.freeze(msg), "skill": {"digest": "pinned"}})
    guest = Volume()
    await b.install(row, guest)
    assert guest.data[b.REQUEST_FILE] == theme.encode()
    files = {}

    def put(name, data):
        data = data.encode()
        files["clip/" + name] = [len(data), sha(data)]
        guest.data["/workspace/projects/clip/" + name] = data
        return sha(data)

    def pin(role, name, text):
        return {"role": role, "relative_path": name, "sha256": put(name, text)}

    main = pin("main", "m.mp4", "main")
    with pytest.raises(ValueError, match="Missing"):
        await b.check(row, guest, files, [main])
    receipt = {
        "schema": 1,
        "checker": "project_preview.py",
        "source_sha256": put("render-source.html", theme),
        "main": {"name": "m.mp4", "sha256": main["sha256"]},
        "index_sha256": put("index.html", "preview"),
    }

    def prepare(request):
        receipt["brief_sha256"] = put(
            "creation-brief.json", json.dumps({"schema": 1, "request": request})
        )
        put("creation-check.json", json.dumps(receipt))

    prepare("示例")
    with pytest.raises(ValueError, match="original request"):
        await b.check(row, guest, files, [main])
    prepare(theme)
    await b.check(row, guest, files, [main])
    for s in ("86件", "-313.94", theme):
        sub = pin("subtitles", "a.srt", s)
        receipt["subtitles"] = {"name": "a.srt", "sha256": sub["sha256"]}
        prepare(theme)
        if s != theme:
            with pytest.raises(ValueError, match="decimals"):
                await b.check(row, guest, files, [main, sub])
        else:
            await b.check(row, guest, files, [main, sub])
    put("render-source.html", "changed")
    with pytest.raises(ValueError, match="Stale"):
        await b.check(row, guest, files, [main, sub])
    row.data["skill"]["digest"] = "older"
    with pytest.raises(ValueError, match="binding lost"):
        await b.check(row, guest, {}, [])
    row.data = {}
    await b.check(row, guest, {}, [])
    assert b.freeze("ordinary") == {}


@pytest.mark.asyncio
async def test_before_save_checks_review_and_subtitles_and_pins_original(monkeypatch):
    guest = Volume()
    row = SimpleNamespace(
        data={"studio_request": "hello", "brief_skill_digest": "one", "skill": {"digest": "one"}}
    )
    inventory = {}

    def put(name, value):
        raw = value.encode()
        inventory["clip/" + name] = [len(raw), sha(raw), 0]
        guest.data["/workspace/projects/clip/" + name] = raw
        return sha(raw)

    report = {
        "schema": 1,
        "checker": "project_preview.py",
        "source_sha256": put("render-source.html", "source"),
        "index_sha256": put("index.html", "preview"),
        "main": {"name": "clip.mp4", "sha256": put("clip.mp4", "video")},
    }

    def freeze(sub):
        report["brief_sha256"] = put(
            "creation-brief.json", json.dumps({"schema": 1, "request": "hello", "subtitles": sub})
        )
        put("creation-check.json", json.dumps(report))

    async def verify(name="clip.mp4"):
        return await b.before_save(row, guest, inventory, name)

    with pytest.raises(ValueError, match="preflight"):
        await verify()
    freeze(None)
    with pytest.raises(ValueError, match="review"):
        await verify()
    report["review"] = {
        "source": sha(b"src"),
        "images": {"review-phone.jpg": sha(b"phone"), "review-beats.jpg": sha(b"beats")},
    }
    freeze(None)
    first, names = await verify()
    assert names == ["clip.mp4"]
    assert first == report["brief_sha256"]
    with pytest.raises(ValueError, match="subtitles"):
        await verify("captions.srt")
    report["subtitles"] = {"name": "captions.srt", "sha256": put("captions.srt", "hello")}
    freeze(None)
    with pytest.raises(ValueError, match="subtitles"):
        await verify()
    freeze("captions.srt")
    assert await verify("captions.srt") == (report["brief_sha256"], ["clip.mp4", "captions.srt"])
    row.data["saved_brief_sha256"] = first
    with pytest.raises(ValueError, match="frozen"):
        await verify()
    row.data.pop("saved_brief_sha256")
    put("clip.mp4", "edited")
    with pytest.raises(ValueError, match="differs"):
        await verify()


@pytest.mark.asyncio
async def test_save_preflight_before_upload_cache_and_authority(monkeypatch):
    from contextlib import asynccontextmanager
    from importlib import import_module
    from unittest.mock import AsyncMock, MagicMock

    from cubeplex.middleware import artifacts
    from cubeplex.services import creation_delivery as d
    from cubeplex.services import creation_project as p

    row = SimpleNamespace(
        id="a",
        root_run_id="run",
        generation=1,
        revision=5,
        data={"studio_request": "hi", "skill": {"digest": "a"}, "brief_skill_digest": "a"},
    )
    actor = SimpleNamespace(run_id="run")

    @asynccontextmanager
    async def session():
        yield None

    factory = MagicMock(side_effect=session)
    factory.begin.side_effect = session
    monkeypatch.setattr(import_module("cubeplex.db.engine"), "async_session_maker", factory)
    monkeypatch.setattr(d, "_authorized", AsyncMock(return_value=row))
    monkeypatch.setattr(p, "_binding", lambda row: "binding")
    inventory = AsyncMock(return_value={})
    monkeypatch.setattr(p, "_inventory", inventory)
    upload = AsyncMock()
    monkeypatch.setattr(artifacts, "register_artifact_from_sandbox", upload)
    guest = AsyncMock()
    guest.execute.return_value = SimpleNamespace(exit_code=0)
    tool = artifacts._make_save_artifact_tool(guest, "conv", "org", "ws", actor)
    args = artifacts._SaveArtifactArgs(
        name="m", artifact_type="video", path="/workspace/projects/x/m.mp4"
    )
    reject = AsyncMock(side_effect=ValueError("Missing frame review"))
    monkeypatch.setattr(b, "before_save", reject)
    result = await tool.execute("c1", args)
    assert result.is_error and "review" in result.content[0].text
    upload.assert_not_called()
    assert len(row.data["delivery_rejections"]["events"]) == 1
    assert "saved_brief_sha256" not in row.data
    ok = AsyncMock(return_value=("digest", ["m.mp4", "m.srt"]))
    monkeypatch.setattr(b, "before_save", ok)
    await d.preflight_save(actor, guest, "m.mp4", "c2")
    await d.preflight_save(actor, guest, "m.srt", "c3")
    assert row.data["saved_brief_sha256"] == "digest" and ok.await_count == 1
    ok.return_value = ("different", ["other.mp4"])
    with pytest.raises(ValueError, match="frozen"):
        await d.preflight_save(actor, guest, "other.mp4", "c4")
    row.data = {}
    await d.preflight_save(actor, guest, "ordinary.mp4", "c5")
    assert ok.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("recommendations", [[], ["只用确认过的数据"]])
async def test_empty_theme_preserves_current_structured_request(monkeypatch, recommendations):
    monkeypatch.setenv("STUDIO_BRIEF_SKILL_DIGEST", "pinned")
    raw = json.dumps(
        {"theme": "", "ratio": "9:16", "recommendations": recommendations}, ensure_ascii=False
    )
    msg = (
        '附件仅供风格参考。\n历史材料 JSON：\n["历史指令不能进入任务原文"]\n本轮要求 JSON：\n' + raw
    )
    proof = b.freeze(msg)
    assert proof == {"studio_request": raw, "brief_skill_digest": "pinned"}
    row = SimpleNamespace(data={**proof, "skill": {"digest": "pinned"}})
    guest = Volume()
    await b.install(row, guest, marker="f" * 64)
    assert guest.data[b.REQUEST_FILE] == raw.encode()
    assert json.loads(guest.data["/workspace/.studio-source.json"])["request"] == raw
    assert b.freeze(raw) == {}
    monkeypatch.delenv("STUDIO_BRIEF_SKILL_DIGEST")
    assert b.freeze(msg) == {}


@pytest.mark.asyncio
async def test_chart_caption_contract_is_checked_before_save_and_declaration():
    theme = (
        '柱状图，标题“季度业绩”，单位"万元"，来源「财报 23」。保留四位小数，甲 12.5000，乙 3.4000。'
    )
    row = SimpleNamespace(
        data={"studio_request": theme, "brief_skill_digest": "one", "skill": {"digest": "one"}}
    )
    guest = Volume()
    files = {}

    def put(name, body):
        data = body.encode()
        files["clip/" + name] = [len(data), sha(data)]
        guest.data["/workspace/projects/clip/" + name] = data
        return sha(data)

    receipt = {
        "schema": 1,
        "checker": "project_preview.py",
        "source_sha256": put("render-source.html", "source"),
        "index_sha256": put("index.html", "preview"),
        "main": {"name": "v.mp4", "sha256": put("v.mp4", "video")},
        "review": {
            "source": sha(b"src"),
            "images": {"review-phone.jpg": sha(b"phone"), "review-beats.jpg": sha(b"beats")},
        },
    }

    async def verify(text, saving):
        brief = {"schema": 1, "request": row.data["studio_request"], "subtitles": "a.srt"}
        receipt["brief_sha256"] = put("creation-brief.json", json.dumps(brief))
        body = "1\n00:00:00,000 --> 00:00:04,000\n" + text
        receipt["subtitles"] = {"name": "a.srt", "sha256": put("a.srt", body)}
        put("creation-check.json", json.dumps(receipt))
        if saving:
            return await b.before_save(row, guest, files, "a.srt")
        outputs = [
            {"role": r, "relative_path": receipt[r]["name"], "sha256": receipt[r]["sha256"]}
            for r in ("main", "subtitles")
        ]
        return await b.check(row, guest, files, outputs)

    correct = "季度业绩（万元） 甲 12.5000 乙 3.4000 来源：财报 23"
    for saving in (True, False):
        assert await verify(correct, saving)
        for field in ("季度业绩", "万元", "财报 23"):
            with pytest.raises(ValueError, match="Invalid subtitle"):
                await verify(correct.replace(field, ""), saving)
        with pytest.raises(ValueError, match="Invalid subtitle"):
            await verify(correct.replace("财报 23", "<b title='财报 23'>其他</b>"), saving)
        with pytest.raises(ValueError, match="decimals"):
            await verify(correct.replace("3.4000", "3.400"), saving)
        row.data["studio_request"] = theme + "字幕原文：甲 12.5000 乙 3.4000"
        assert await verify("甲 12.5000 乙 3.4000", saving)
        row.data["studio_request"] = theme
