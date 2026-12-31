from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from cubeplex.services import creation_project as project
from cubeplex.services import creation_rebuild as rebuild
from cubeplex.services.creation_retention import digest, plan, subject
from tests.unit.test_creation_retention import POLICY, case


def archive(monkeypatch, script=None):
    c, v, b, reg, _, receipt = case()
    delivery = c.data["delivery"]
    raw = {
        "demo/index.html": b'<video src="final.mp4"></video>',
        "demo/final.mp4": b"offline",
        "demo/render-source.html": b"demo",
        "demo/package.json": b"{}",
        "demo/package-lock.json": b'{"lockfileVersion":3,"packages":{"":{}}}',
    }
    files = {name: [len(body), project._digest(body), 0] for name, body in raw.items()}
    main = delivery["files"][0]
    main.update(bytes=files["demo/final.mp4"][0], sha256=files["demo/final.mp4"][1])
    pin = project._project_pin(c, files, main)
    parts = {name: [entry[1]] for name, entry in files.items()}
    doc = {
        "source_id": c.id,
        "conversation_id": c.conversation_id,
        "archive": "1" * 32,
        "files": files,
        "parts": parts,
        "project_pin": pin,
        "entry": "demo/index.html",
    }
    if script is not None:
        doc["script"] = {
            "archive": doc["archive"],
            "size": len(script),
            "sha256": project._digest(script),
        }
        c.data.update(approved_script=doc["script"], script_pin=doc["script"])
        c.data["intent"]["storyboard_review"] = True
    version = "snap-" + project._digest(project._encode(doc))
    delivery.update(snapshot_id=version, project_pin=pin)
    objects = {project._digest(body): body for body in raw.values()}
    if script is not None:
        delivery["script_data"] = {
            "delivery_id": delivery["id"],
            "snapshot_id": version,
            "size": len(script),
            "sha256": project._digest(script),
        }
        objects[project._digest(script)] = script
    objects[version[5:]] = project._encode(doc)

    async def read(prefix, key):
        assert prefix == project._prefix(c) or prefix == project._prefix(c) + doc["archive"] + "/"
        return objects[key]

    monkeypatch.setattr(project, "_read", read)
    receipt = replace(
        receipt,
        subject=subject(c, b, reg),
        restored_box=None,
        restored_pvc_uid=None,
        restarted=False,
        archive=version,
        delivery_digest=digest(delivery),
    )
    return c, v, b, reg, receipt, objects


@pytest.mark.asyncio
async def test_independent_rebuild(monkeypatch):
    c, v, b, reg, r, _ = archive(monkeypatch)
    assert plan(c, v, b, reg, reg, r, **POLICY).disposition == "hold"
    p = await rebuild.reconstruct(c, reg.identity)
    assert p == await rebuild.reconstruct(c, reg.identity)
    assert p.files == 5 and p.before != p.edited and p.restored == p.before
    assert plan(c, v, b, reg, reg, r, rebuild=p, **POLICY).disposition == "review_only"
    for key, bad in (
        ("snapshot", "wrong"),
        ("owner", "wrong"),
        ("objects", "wrong"),
        ("edited", p.before),
        ("restored", "bad"),
        ("inventory", "bad"),
    ):
        assert (
            plan(c, v, b, reg, reg, r, rebuild=replace(p, **{key: bad}), **POLICY).disposition
            == "hold"
        )
    for bad in (
        replace(r, manual_hold=True),
        replace(r, restarted=True),
        replace(r, restored_box="fake"),
        replace(r, ledger_matched=False),
        replace(r, download_verified=False),
    ):
        assert plan(c, v, b, reg, reg, bad, rebuild=p, **POLICY).disposition == "hold"


@pytest.mark.asyncio
async def test_corrupt_or_incomplete(monkeypatch):
    c, v, b, reg, r, objects = archive(monkeypatch)
    objects[project._digest(b"demo")] = b"bad!"
    with pytest.raises(ValueError):
        await rebuild.reconstruct(c, reg.identity)
    objects[project._digest(b"demo")] = b"demo"
    monkeypatch.setattr(rebuild, "_inspect", AsyncMock(return_value={}))
    with pytest.raises(ValueError):
        await rebuild.reconstruct(c, reg.identity)


@pytest.mark.asyncio
async def test_review_archive_is_part_of_restore_proof(monkeypatch):
    data = b'{"scenes":[{"voiceover":"A"}],"supplemental_facts":[]}'
    c, _, _, reg, _, objects = archive(monkeypatch, data)
    await rebuild.reconstruct(c, reg.identity)
    objects[project._digest(data)] = data.replace(b"A", b"B")
    with pytest.raises(ValueError):
        await rebuild.reconstruct(c, reg.identity)
