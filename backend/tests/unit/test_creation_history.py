import asyncio
import copy
import hashlib
from contextlib import asynccontextmanager
from dataclasses import replace
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest

from cubeplex.services import creation_history as h
from cubeplex.services import creation_project as p
from cubeplex.services import creation_skill as s
from cubeplex.skills.content_hash import _compute_skill_version_hash_sync as calculate
from cubeplex.skills.service import ResolvedSkill
from cubeplex.skills.storage_paths import org_skill_prefix


class Store:
    def __init__(self):
        self.data = {}

    @asynccontextmanager
    async def read_session(self):
        yield self

    async def list_sizes(self, prefix):
        return [(key, len(self.data[key])) for key in await self.list_objects(prefix)]

    async def read_exact(self, key, size):
        data, _ = await self.download_file(key)
        assert len(data) == size
        return data

    async def list_objects(self, prefix):
        return [key for key in self.data if key.startswith(prefix)]

    async def download_file(self, key):
        return self.data[key], "application/octet-stream"


def package(store, name, version, *, org_id="org"):
    prefix = org_skill_prefix(org_id, name, version)
    files = {
        "SKILL.md": f"---\nname: {name}\nversion: {version}\ndescription: Offline\n---\nText".encode()
    }
    if name == s.MAIN:
        files.update(dict.fromkeys(s.REQUIRED, b"Offline file"))
    store.data.update({prefix + rel: data for rel, data in files.items()})
    return ResolvedSkill(
        skill_id=name,
        skill_version_id=name + "-" + version,
        version=version,
        name="studio:" + name,
        description="Offline",
        storage_prefix=prefix,
        entry_file="SKILL.md",
        content_hash=calculate(files),
    )


def setup(monkeypatch, version="1.0.6"):
    store = Store()
    live = [package(store, s.MAIN, "1.0.15")]
    live.extend(package(store, n, "1.2.3") for n in s.DEPENDENCIES)
    old = package(store, s.MAIN, version)
    pin = {**s.receipt([old, *live[1:]]), "loaded": True, "sandbox_verified": True}
    doc = {"conversation_id": "source", "source_id": "src", "skill": pin}
    blob = p._encode(doc)
    digest = hashlib.sha256(blob).hexdigest()
    owner = {"user_id": "u", "workspace_id": "ws", "org_id": "org"}
    source = NS(
        id="src",
        conversation_id="source",
        state="delivered",
        **owner,
        data={
            "intent": {"skill": s.MAIN},
            "skill": pin,
            "delivery": {"snapshot_id": "snap-" + digest},
        },
    )
    row = NS(
        id="target",
        conversation_id="new",
        **owner,
        data={
            "intent": {"skill": s.MAIN, "base_snapshot_id": "snap-" + digest},
            "skill": s.receipt(live),
            "studio_request": "test",
            "brief_skill_digest": live[0].content_hash,
        },
    )
    store.data[p._prefix(row) + digest] = blob
    monkeypatch.setattr(p, "get_objectstore_client", lambda: store)
    monkeypatch.setattr(s, "get_objectstore_client", lambda: store)
    monkeypatch.setattr(p, "_lookup", AsyncMock(return_value=source))
    monkeypatch.setattr(s, "_resolve", AsyncMock(return_value=live))
    monkeypatch.setattr(h, "_version", AsyncMock(return_value=old))
    return row, source, old, live, store


@pytest.mark.parametrize(
    "version",
    ["1.0.6", "1.0.7", "1.0.9", "1.0.10", "1.0.12", "1.0.13", "1.0.14", "1.0.15"],
)
async def test_history_inspection_does_not_replace_execution_pin(monkeypatch, version):
    row, source, old, live, store = setup(monkeypatch, version)
    before = copy.deepcopy((row.data, source.data, store.data))
    result = await h.inspect_parent(row)
    assert result.packages[0].version == version
    assert result.packages[0].content_hash == old.content_hash
    assert len(result.packages) == 5
    assert not hasattr(result.packages[0], "storage_prefix")
    assert result.matches_active is (version == "1.0.15")
    assert result.requires_migration is not result.matches_active
    assert before == (row.data, source.data, store.data)
    if result.requires_migration:
        with pytest.raises(p.ProjectError, match="dependencies_changed"):
            await p._parent(row, p._base(row))
    else:
        assert (await p._parent(row, p._base(row)))["source_id"] == source.id


@pytest.mark.parametrize(
    "which",
    [
        "user_id",
        "org_id",
        "workspace_id",
        "conversation_id",
        "id",
        "failed",
        "moved",
        "pin",
        "base",
        "foreign",
        "old-key",
        "digest",
        "version",
        "prefix",
        "package",
        "disabled",
        "during-read",
        "dependency",
        "binding",
        "brief",
        "corrupt",
        "stale-pin",
        "missing",
    ],
)
async def test_reject_mismatch(monkeypatch, which):
    row, source, old, live, store = setup(monkeypatch)
    if which in vars(source) and which != "id" and which.endswith("_id"):
        setattr(source, which, "other")
    elif which == "id":
        source.id = "other"
    elif which == "failed":
        source.state = "failed"
    elif which == "moved":
        source.data["delivery"]["snapshot_id"] = "elsewhere"
    elif which == "pin":
        source.data["skill"]["digest"] = "other"
    elif which == "base":
        row.data["intent"]["base_snapshot_id"] = None
    elif which == "foreign":
        row.workspace_id = "other"
    elif which == "old-key":
        h._version.return_value = replace(old, skill_id="other")
    elif which == "digest":
        h._version.return_value = replace(old, content_hash="other")
    elif which == "version":
        h._version.return_value = replace(old, version="1.0.100")
    elif which == "prefix":
        h._version.return_value = replace(old, storage_prefix="other/")
    elif which == "package":
        store.data[old.storage_prefix + "SKILL.md"] += b"x"
    elif which == "disabled":
        s._resolve.side_effect = s.CreationSkillError("disabled")
    elif which == "during-read":
        s._resolve.side_effect = [live, s.CreationSkillError("revoked")]
    elif which == "dependency":
        store.data[live[2].storage_prefix + "SKILL.md"] += b"x"
    elif which == "binding":
        live[-1] = replace(live[-1], version="1.0.0")
        row.data["skill"] = s.receipt(live)
    elif which == "brief":
        row.data["brief_skill_digest"] = old.content_hash
    elif which == "corrupt":
        store.data[p._prefix(row) + p._base(row)[5:]] += b"!"
    elif which == "stale-pin":
        row.data["skill"]["digest"] = old.content_hash
    elif which == "missing":
        h._version.side_effect = s.CreationSkillError("missing")
    else:
        raise AssertionError(which)
    with pytest.raises((p.ProjectError, s.CreationSkillError)):
        await h.inspect_parent(row)


async def test_repeat_revocation_and_parallel_reads(monkeypatch):
    row, source, old, live, store = setup(monkeypatch)
    results = await asyncio.gather(*(h.inspect_parent(row) for i in range(8)))
    assert len(set(results)) == 1
    s._resolve.side_effect = s.CreationSkillError("revoked")
    with pytest.raises(s.CreationSkillError, match="revoked"):
        await h.inspect_parent(row)


@pytest.mark.parametrize(
    "kind", ["ok", "disabled", "absent", "org", "wrong-skill", "wrong-version"]
)
async def test_exact_database_identity_and_read_only_transaction(monkeypatch, kind):
    from contextlib import asynccontextmanager
    from importlib import import_module

    engine = import_module("cubeplex.db.engine")

    owner = NS(name="studio:" + s.MAIN, id="s", owner_org_id="org", deprecated_at=None)
    v = NS(
        id="v",
        skill_id="s",
        version="1.0.6",
        description="unit",
        storage_prefix="skills/org/finance-report-video/1.0.6/",
        entry_file="SKILL.md",
        content_hash="sha256:" + "b" * 64,
    )
    if kind == "disabled":
        owner.deprecated_at = True
    if kind == "org":
        owner.owner_org_id = "elsewhere"
    if kind == "wrong-skill":
        v.skill_id = "other"
    if kind == "wrong-version":
        v.id = "replaced"
    db = AsyncMock()
    db.get.side_effect = [owner, None if kind == "absent" else v]

    @asynccontextmanager
    async def session():
        yield db

    monkeypatch.setattr(engine, "async_session_maker", session)
    if kind == "ok":
        result = await h._version("s", "v", "org")
        assert result.skill_version_id == "v" and result.version == "1.0.6"
    else:
        with pytest.raises(s.CreationSkillError, match="history_version_unavailable"):
            await h._version("s", "v", "org")
    assert str(db.execute.await_args.args[0]) == "SET TRANSACTION READ ONLY"
    db.commit.assert_not_called()
    db.flush.assert_not_called()


from cubeplex.services import creation_resume as resume  # noqa: E402


def resume_case(monkeypatch, version, editable=True, bad=None):
    row, source, old, live, store = setup(monkeypatch, version)
    files = {"a/index.html": [1, "b" * 64, 0]}
    if editable:
        files["a/demo.html"] = [1, "a" * 64, 0]
    if bad:
        files[bad] = [1, "c" * 64, 0]
    data = {
        "conversation_id": "source",
        "source_id": "src",
        "skill": source.data["skill"],
        "files": files,
        "parts": {k: [v[1]] for k, v in files.items()},
    }
    blob = p._encode(data)
    key = hashlib.sha256(blob).hexdigest()
    store.data[p._prefix(row) + key] = blob
    source.data["delivery"]["snapshot_id"] = row.data["intent"]["base_snapshot_id"] = "snap-" + key
    return row, source, store


@pytest.mark.parametrize(
    "version,editable,expected",
    [
        ("1.0.15", True, "pin_match"),
        ("1.0.6", True, "migration_required"),
        ("1.0.7", False, "preview_only"),
        ("1.0.15", False, "preview_only"),
    ],
)
async def test_preflight(monkeypatch, version, editable, expected):
    row, source, store = resume_case(monkeypatch, version, editable)
    before = copy.deepcopy((row.data, source.data, store.data))
    assert await resume.preflight(row) == expected
    assert before == (row.data, source.data, store.data)


@pytest.mark.parametrize(
    "bad",
    [
        "../other",
        "/tmp/file",
        "b/second",
        "a/../file",
        "a//bad",
        "a/./file",
        "a/\\bad",
        "a/\0bad",
    ],
)
async def test_invalid_manifest(monkeypatch, bad):
    row, _, _ = resume_case(monkeypatch, "1.0.15", bad=bad)
    with pytest.raises(p.ProjectError, match="archive_invalid"):
        await resume.preflight(row)


@pytest.mark.parametrize("mode", ["no_pin", "foreign", "new_parent"])
async def test_no_shortcut(monkeypatch, mode):
    row, source, _ = resume_case(monkeypatch, "1.0.15")
    if mode == "no_pin":
        row.data.pop("skill")
    elif mode == "foreign":
        source.user_id = "another"
    else:
        source.data["delivery"]["snapshot_id"] = "snap-" + "c" * 64
    with pytest.raises(p.ProjectError):
        await resume.preflight(row)


@pytest.mark.parametrize(
    "version,editable,error",
    [
        ("1.0.15", True, "reached_mount"),
        ("1.0.6", True, "project_migration_required"),
        ("1.0.7", False, "project_preview_only"),
        ("1.0.15", False, "project_preview_only"),
    ],
)
async def test_preflight_before_mount(monkeypatch, version, editable, error):
    row, source, store = resume_case(monkeypatch, version, editable)
    before = copy.deepcopy((row.data, source.data, store.data))
    attach = AsyncMock(side_effect=p.ProjectError("reached_mount"))
    monkeypatch.setattr(p, "_attach", attach)
    with pytest.raises(p.ProjectError, match=error):
        await p.prepare_project(row)
    assert attach.await_count == int(error == "reached_mount")
    assert before == (row.data, source.data, store.data)


async def test_new_project_no_preflight(monkeypatch):
    row, _, _ = resume_case(monkeypatch, "1.0.15")
    row.data["intent"].pop("base_snapshot_id")
    monkeypatch.setattr(p, "_attach", AsyncMock(side_effect=p.ProjectError("reached_mount")))
    inspect = AsyncMock(side_effect=AssertionError)
    monkeypatch.setattr(resume, "preflight", inspect)
    with pytest.raises(p.ProjectError, match="reached_mount"):
        await p.prepare_project(row)
    inspect.assert_not_awaited()


async def test_missing_intent_cannot_skip_video_guard(monkeypatch):
    row, _, _ = resume_case(monkeypatch, "1.0.15")
    row.data["intent"].pop("skill")
    attach = AsyncMock(side_effect=AssertionError)
    monkeypatch.setattr(p, "_attach", attach)
    with pytest.raises(p.ProjectError, match="history_base_required"):
        await p.prepare_project(row)
    attach.assert_not_awaited()


@pytest.mark.parametrize(
    "change",
    [
        "stop",
        "cancel",
        "deleted",
        "retry",
        "expired",
        "nonce",
        "no_reservation",
        "no_guard",
        "no_provision",
        "complete",
    ],
)
async def test_resume_fence(monkeypatch, change):
    import time

    from cubeplex.services import creation_recovery as recovery

    lease = {
        "token": "first",
        "guarded": True,
        "reserved": True,
        "provisioning": True,
        "until": time.time() + 60,
        "instance_seen": True,
    }
    row = NS(state="allocated", data={"mount_nonce": "first", "preparing": lease})
    lookup = AsyncMock(return_value=row)
    monkeypatch.setattr(recovery, "by_conversation", lookup)
    session = NS()

    async def writer():
        await recovery.verify_reservation(session, "c", "first", attached=True)
        assert lookup.await_args.kwargs["lock"] is True

    await writer()
    if change == "stop":
        row.state = "stopping"
    elif change == "cancel":
        row.state = "cancelled"
    elif change == "deleted":
        lookup.return_value = None
    elif change == "retry":
        lease["token"] = "second"
    elif change == "expired":
        lease["until"] = time.time() - 1
    elif change == "nonce":
        row.data["mount_nonce"] = "second"
    elif change == "no_reservation":
        lease["reserved"] = False
    elif change == "no_guard":
        lease["guarded"] = False
    elif change == "no_provision":
        lease["provisioning"] = False
    elif change == "complete":
        row.data.pop("preparing")
    with pytest.raises(p.ProjectError, match="project_(reservation_fenced|not_reserved)"):
        await writer()


@pytest.mark.parametrize(
    "change",
    [
        "owner",
        "workspace",
        "org",
        "conversation",
        "source",
        "state",
        "pin",
        "link",
        "snapshot",
        "missing_main",
        "other_main",
        "invalid_digest",
        "duplicate",
        "new",
    ],
)
async def test_lineage(monkeypatch, change):
    from cubeplex.services.creation_lineage import reject_reused

    row, source, store = resume_case(monkeypatch, "1.0.6")
    source.data["delivery"]["files"] = [{"role": "main", "sha256": "a" * 64}]
    deny = "project_source_unavailable"
    if change == "owner":
        source.user_id = "another"
    if change == "workspace":
        source.workspace_id = "another"
    if change == "org":
        source.org_id = "another"
    if change == "conversation":
        source.conversation_id = "another"
    if change == "source":
        source.id = "another"
    if change == "state":
        source.state = "running"
    if change == "pin":
        source.data["skill"]["digest"] = "another"
    if change == "link":
        source.data["intent"]["base_snapshot_id"] = "snap-" + "1" * 64
    if change == "snapshot":
        source.data["delivery"]["snapshot_id"] = "snap-" + "1" * 64
    if change == "missing_main":
        source.data["delivery"]["files"] = []
    if change == "other_main":
        source.data["delivery"]["files"][0]["sha256"] = "0" * 64
    candidate = "d" * 64
    if change == "invalid_digest":
        candidate = "no"
        deny = "project_invalid_digest"
    if change == "duplicate":
        candidate = "a" * 64
        deny = "project_unchanged_video"
    if change == "new":
        assert await reject_reused(row, candidate) == 1
    else:
        with pytest.raises(p.ProjectError, match=deny):
            await reject_reused(row, candidate)


def status_case(monkeypatch, version="1.0.15", editable=True):
    from contextlib import nullcontext

    from cubeplex.api.routes.v1 import creations as api

    _, row, store = resume_case(monkeypatch, version, editable)
    row.key, row.generation, row.root_run_id, row.revision = "task", 1, "run", 13
    row.data["project"] = {"binding": p._binding(row), "scope_id": p.project_scope(row)}
    doc = __import__("json").loads(
        store.data[p._prefix(row) + row.data["delivery"]["snapshot_id"][5:]]
    )
    main = {"role": "main", "relative_path": "movie.mp4", "bytes": 123, "sha256": "d" * 64}
    doc["files"]["a/movie.mp4"] = [123, "d" * 64, 0]
    doc["parts"]["a/movie.mp4"] = ["d" * 64]
    pin = p._project_pin(row, doc["files"], main)
    doc.update(
        archive="e" * 32, entry="a/index.html", environment=["a"] * 4, parent=None, project_pin=pin
    )
    row.data["delivery"].update(id="del", checks="passed", files=[main], project_pin=pin)

    def seal():
        blob = p._encode(doc)
        key = hashlib.sha256(blob).hexdigest()
        store.data[p._prefix(row) + key] = blob
        row.data["delivery"]["snapshot_id"] = "snap-" + key

    seal()
    fake = NS(no_autoflush=nullcontext())
    monkeypatch.setattr(api, "lookup", AsyncMock(return_value=row))
    for func in ("refresh_activity", "refresh_controls", "refresh_usage"):
        monkeypatch.setattr(api, func, AsyncMock(side_effect=AssertionError("write path")))
    return api, fake, row, doc, seal, store


@pytest.mark.parametrize(
    "version,editable,expected",
    [
        ("1.0.15", True, "editable"),
        ("1.0.6", True, "migration_required"),
        ("1.0.7", False, "preview_only"),
        ("1.0.15", False, "preview_only"),
    ],
)
async def test_edit_status_http(monkeypatch, version, editable, expected):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    api, fake, row, _, _, store = status_case(monkeypatch, version, editable)
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[api.require_member] = lambda: NS()
    app.dependency_overrides[api.get_session] = lambda: fake
    before = copy.deepcopy((row.data, store.data))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r = await client.get("/ws/ws/creations/task?include_edit_status=true")
    assert r.status_code == 200
    assert r.json() == {**api._status(row), "edit_status": expected}
    assert (row.data, store.data) == before
    assert api.lookup.await_count == 2
    for fn in (api.refresh_controls, api.refresh_activity, api.refresh_usage):
        fn.assert_not_awaited()


@pytest.mark.parametrize(
    "event",
    [
        "running",
        "cancelled",
        "failed",
        "no_delivery",
        "no_project",
        "no_skill",
        "no_snapshot",
        "no_checks",
        "no_pin",
        "bad_digest",
        "bad_snapshot",
        "missing_archive",
        "wrong_source",
        "wrong_conversation",
        "wrong_base",
        "wrong_scope",
        "wrong_entry",
        "bad_file",
        "revoked",
        "bad_binding",
        "brief",
        "other_skill",
        "catalog_down",
        "archive_down",
        "late_revision",
        "late_snapshot",
        "late_owner",
        "late_state",
        "late_conversation",
        "late_task",
        "late_pin",
    ],
)
async def test_status_unavailable(monkeypatch, event):
    api, fake, row, doc, seal, store = status_case(monkeypatch)
    if event in ("running", "cancelled", "failed"):
        row.state = event
    elif event in ("no_skill", "no_project", "no_delivery"):
        del row.data[event[3:]]
    elif event == "no_snapshot":
        del row.data["delivery"]["snapshot_id"]
    elif event == "no_checks":
        del row.data["delivery"]["checks"]
    elif event == "no_pin":
        del row.data["delivery"]["project_pin"]
    elif event == "bad_digest":
        row.data["delivery"]["project_pin"]["digest"] = "x"
    elif event == "bad_snapshot":
        row.data["delivery"]["snapshot_id"] = "snap-" + "5" * 64
    elif event == "bad_binding":
        row.data["project"]["binding"] = "wrong"
    elif event == "wrong_scope":
        row.data["project"]["scope_id"] = "wrong"
    elif event == "brief":
        row.data["studio_request"] = "abc"
    elif event == "other_skill":
        row.data["intent"]["skill"] = "other"
    elif event == "archive_down":
        store.data.clear()
    elif event == "catalog_down":
        s._resolve.side_effect = TimeoutError
    elif event == "revoked":
        s._resolve.side_effect = [s._resolve.return_value, []]
    elif event.startswith("late_"):

        async def reread(*args):
            if api.lookup.await_count == 2:
                if event == "late_revision":
                    row.revision += 1
                if event == "late_snapshot":
                    row.data["delivery"]["snapshot_id"] = "snap-" + "6" * 64
                if event == "late_owner":
                    row.user_id = "changed"
                if event == "late_state":
                    row.state = "failed"
                if event == "late_conversation":
                    row.conversation_id = "other"
                if event == "late_task":
                    row.id = "other"
                if event == "late_pin":
                    row.data["skill"]["digest"] = "changed"
            return row

        api.lookup.side_effect = reread
    else:
        if event == "wrong_source":
            doc["source_id"] = "other"
        if event == "wrong_conversation":
            doc["conversation_id"] = "other"
        if event == "wrong_base":
            doc["parent"] = "snap-" + "1" * 64
        if event == "wrong_entry":
            doc["entry"] = "other/index.html"
        if event == "bad_file":
            doc["files"]["a/movie.mp4"][0] = 666
        if event == "missing_archive":
            del doc["archive"]
        seal()
    assert (await api.creation_status("task", fake, NS(), True))["edit_status"] == "unavailable"
    if row.state != "delivered" and not event.startswith("late_"):
        s._resolve.assert_not_awaited()


@pytest.mark.parametrize("when", ["before", "after", "default"])
async def test_query_authorization_and_default(monkeypatch, when):
    api, fake, row, _, _, _ = status_case(monkeypatch)
    if when == "default":
        monkeypatch.setattr(api, "refresh_usage", AsyncMock(return_value=row))
        result = await api.creation_status("task", fake, NS())
        assert result == api._status(row) and "edit_status" not in result
        api.refresh_usage.assert_awaited_once()
        s._resolve.assert_not_awaited()
        return
    deny = api.HTTPException(404, "Creation not found")
    api.lookup.side_effect = [deny] if when == "before" else [row, deny]
    with pytest.raises(api.HTTPException) as exc:
        await api.creation_status("task", fake, NS(), True)
    assert exc.value.status_code == 404
    if when == "before":
        s._resolve.assert_not_awaited()


async def test_scoped_reader_reloads_all_files_and_caps_concurrency(monkeypatch):
    api, fake, _, _, _, store = status_case(monkeypatch)
    opened = active = peak = 0
    seen = []
    read = store.read_exact

    @asynccontextmanager
    async def scope():
        nonlocal opened
        opened += 1
        try:
            yield store
        finally:
            assert active == 0

    async def tracked(key, size):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        try:
            await asyncio.sleep(0)
            seen.append(key)
            return await read(key, size)
        finally:
            active -= 1

    monkeypatch.setattr(store, "read_session", scope)
    monkeypatch.setattr(store, "read_exact", tracked)
    assert (await api.creation_status("task", fake, NS(), True))["edit_status"] == "editable"
    assert sorted(seen) == sorted(k for k in store.data if k.startswith("skills/"))
    assert 1 < peak <= 4 and opened == 1
    store.data[seen[0]] += b"x"
    assert (await api.creation_status("task", fake, NS(), True))["edit_status"] == "unavailable"
    assert opened == 2 and active == 0


@pytest.mark.parametrize("case", ["duplicate", "negative", "large", "bad_path", "error", "cancel"])
async def test_scoped_reader_fails_closed(monkeypatch, case):
    api, fake, _, _, _, store = status_case(monkeypatch)
    active = 0
    listing = store.list_sizes

    async def fake_list(prefix):
        result = await listing(prefix)
        key, _ = result[0]
        if case == "duplicate":
            result.append(result[0])
        if case == "negative":
            result[0] = (key, -1)
        if case == "large":
            result[0] = (key, s.MAX_TOTAL_BYTES + 1)
        if case == "bad_path":
            result[0] = (prefix + "../anything", 1)
        return result

    async def fail(key, size):
        nonlocal active
        active += 1
        try:
            if case == "cancel":
                await asyncio.sleep(10)
            raise OSError
        finally:
            active -= 1

    monkeypatch.setattr(store, "list_sizes", fake_list)
    reads = AsyncMock(side_effect=fail)
    monkeypatch.setattr(store, "read_exact", reads)
    if case == "cancel":
        request = asyncio.create_task(api.creation_status("task", fake, NS(), True))
        async with asyncio.timeout(2):
            while not active:
                await asyncio.sleep(0)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
    else:
        assert (await api.creation_status("task", fake, NS(), True))["edit_status"] == "unavailable"
    assert active == 0
    if case not in ("cancel", "error"):
        reads.assert_not_awaited()


@pytest.mark.parametrize("mode", ["exact", "truncated", "changed", "error"])
async def test_sized_body_cleanup(mode):
    from unittest.mock import MagicMock

    from cubeplex.objectstore.client import ObjectReadSession

    body = NS(
        read=AsyncMock(
            return_value=b"x" if mode == "truncated" else b"xy",
            side_effect=OSError if mode == "error" else None,
        ),
        close=MagicMock(),
    )
    client = NS(
        get_object=AsyncMock(
            return_value={"Body": body, "ContentLength": 1 if mode == "changed" else 2}
        )
    )
    reader = ObjectReadSession(client, "example")
    if mode == "exact":
        assert await reader.read_exact("file", 2) == b"xy"
    else:
        with pytest.raises((ValueError, OSError)):
            await reader.read_exact("file", 2)
    body.close.assert_called_once()
    if mode == "changed":
        body.read.assert_not_awaited()


async def test_approved_task_releases(monkeypatch):
    from cubeplex.services import creation_release as rel

    api, fake, row, doc, seal, store = status_case(monkeypatch)
    deps = s._resolve.return_value[1:]
    pins = {}
    for name, version in [("old", "1.0.15"), ("new", "1.0.16")]:
        resolved = package(store, s.MAIN, version)
        # Two distinct package bodies and storage versions.
        pins[name] = [resolved, *deps]
    old, new = pins["old"], pins["new"]
    doc["skill"] = row.data["skill"] = s.receipt(old) | {"loaded": True, "sandbox_verified": True}
    row.data.update(studio_request="test", brief_skill_digest=old[0].content_hash)
    h._version.return_value = old[0]
    seal()
    snapshot = row.data["delivery"]["snapshot_id"]
    before = copy.deepcopy((row.data, doc, store.data))

    async def status():
        return (await api.creation_status("task", fake, NS(), True))["edit_status"]

    def child(items, edit):
        intent = {"skill": s.MAIN}
        if edit:
            intent["base_snapshot_id"] = snapshot
        return NS(
            id="new",
            conversation_id="child",
            state="allocated",
            org_id=row.org_id,
            workspace_id=row.workspace_id,
            user_id=row.user_id,
            data={
                "intent": intent,
                "studio_request": "new request",
                "brief_skill_digest": items[0].content_hash,
            },
        )

    s._resolve.return_value = old
    assert await status() == "editable"
    print("PASS original active, original editable")
    s._resolve.return_value = new
    assert await status() == "migration_required"
    with pytest.raises(s.CreationSkillError, match="pin_mismatch"):
        await s.pin_skill(child(old, False))
    with pytest.raises(s.CreationSkillError, match="pin_mismatch"):
        s.require_pin(row.data["skill"], new)
    with pytest.raises(s.CreationSkillError, match="unavailable"):
        s.resolve_skills([old[0], *new], org_id=row.org_id, org_slug="studio")
    upgrade = child(new, True)
    upgrade.data["skill"] = await s.pin_skill(upgrade)
    attach = AsyncMock(side_effect=AssertionError)
    monkeypatch.setattr(p, "_attach", attach)
    with pytest.raises(p.ProjectError, match="migration_required"):
        await p.prepare_project(upgrade)
    attach.assert_not_awaited()
    print(
        "PASS replace active => migration_required; duplicate name, mixed admission, resume and mount rejected"
    )

    class Catalog:
        def __init__(self, items):
            self.items = items

        async def find_enabled_by_name(self, workspace_id, org_id, name):
            assert (workspace_id, org_id) == (row.workspace_id, row.org_id)
            return next(i for i in self.items if i.name == name)

        async def fetch_skill_md(self, vid):
            r = next(i for i in self.items if i.skill_version_id == vid)
            return store.data[r.storage_prefix + "SKILL.md"].decode()

        async def list_files_for_sandbox_sync(self, vid, storage_prefix):
            return [
                (k.removeprefix(storage_prefix), v)
                for k, v in store.data.items()
                if k.startswith(storage_prefix)
            ]

    class Sandbox:
        provider_name = "cubepod"

        def __init__(self, items):
            self.content = {
                s.sandbox_skill_dir(i.name, i.version) + "/" + k.removeprefix(i.storage_prefix): v
                for i in items
                for k, v in store.data.items()
                if k.startswith(i.storage_prefix)
            }

        async def download(self, paths):
            return [(k, self.content[k]) for k in paths]

    async def load(items, active):
        return await s.load_pinned(
            org_id=row.org_id,
            workspace_id=row.workspace_id,
            skills=items,
            catalog=Catalog(active),
            sandbox=Sandbox(items),
        )

    with pytest.raises(s.CreationSkillError, match="load_mismatch"):
        await load(old, new)
    print("PASS stale name-only runtime lookup blocked")
    grant = rel.Policy("approval-1", new[0], old[0], tuple(deps))
    approvals = {(row.org_id, row.workspace_id): grant}
    monkeypatch.setattr(rel, "APPROVED", approvals)

    # One active install; the historical version is not in the ordinary catalog.
    class DB:
        async def execute(self, stmt):
            from sqlalchemy.dialects import postgresql

            query = str(stmt.compile(dialect=postgresql.dialect()))
            assert "creations.user_id" in query and "creations.workspace_id" in query
            return NS(scalar_one_or_none=lambda: row)

    brief = {"studio_request": "new request", "brief_skill_digest": new[0].content_hash}

    async def create(edit):
        c = child(new, edit)
        c.data.update(await rel.freeze(DB(), c, snapshot if edit else None, brief))
        c.data["skill"] = await s.pin_skill(c)
        return c

    async def candidates():
        return await asyncio.gather(create(True), create(False))

    earlier, fresh = await candidates()
    assert await status() == "editable"
    assert (
        earlier.data["skill"]["version"] == "1.0.15" and fresh.data["skill"]["version"] == "1.0.16"
    )
    assert await resume.preflight(earlier) == "pin_match"
    print("PASS candidate freeze, read status, historical preflight and two concurrent pins")
    base = rel.SkillCatalogService(session=None, cache=None)
    unrelated = replace(deps[0], name="other", skill_id="other", skill_version_id="other-v1")

    async def ls(self, *args, **kwargs):
        return [*new, unrelated]

    monkeypatch.setattr(rel.SkillCatalogService, "list_enabled_for_workspace", ls)

    async def via_catalog(target, items):
        catalog = rel.scoped(target, base)
        enabled = await catalog.list_enabled_for_workspace("ws", org_id="org")
        assert enabled == [*items, unrelated]

        async def md(self, vid):
            return await Catalog([*new, old[0]]).fetch_skill_md(vid)

        async def listing(self, vid, *, storage_prefix):
            return await Catalog([*new, old[0]]).list_files_for_sandbox_sync(vid, storage_prefix)

        monkeypatch.setattr(rel.SkillCatalogService, "fetch_skill_md", md)
        monkeypatch.setattr(rel.SkillCatalogService, "list_files_for_sandbox_sync", listing)
        results = await s.load_pinned(
            org_id="org", workspace_id="ws", skills=items, catalog=catalog, sandbox=Sandbox(items)
        )
        assert [o.version for o in results] == [r.version for r in items]
        return catalog

    scoped, fresh_catalog = await asyncio.gather(via_catalog(earlier, old), via_catalog(fresh, new))
    with pytest.raises(s.CreationSkillError):
        await scoped.fetch_skill_md(new[0].skill_version_id)
    with pytest.raises(s.CreationSkillError):
        await fresh_catalog.list_files_for_sandbox_sync(
            old[0].skill_version_id, storage_prefix=old[0].storage_prefix
        )
    with pytest.raises(s.CreationSkillError):
        await scoped.list_files_for_sandbox_sync(
            old[0].skill_version_id, storage_prefix=new[0].storage_prefix
        )
    with pytest.raises(s.CreationSkillError):
        await rel.freeze(DB(), NS(org_id="org", workspace_id="ws", key="studio-abc"), None, {})
    assert await base.list_enabled_for_workspace("ws", org_id="org") == [*new, unrelated]
    print(
        "PASS both task-scoped catalogs, runtime by name and exact package validation; unrelated skill and default catalog unchanged"
    )
    with pytest.raises(s.CreationSkillError):
        await scoped.list_enabled_for_workspace("other", org_id="org")
    for bad in (
        "missing",
        "different",
        "alien",
        "invalid",
        "revoked",
        "wrong_parent",
        "replaced_pin",
        "corrupt",
    ):
        with monkeypatch.context() as mp:
            if bad == "missing":
                mp.setattr(h, "_version", AsyncMock(side_effect=ValueError))
            if bad == "different":
                mp.setattr(h, "_version", AsyncMock(return_value=new[0]))
            if bad == "alien":
                mp.setattr(row, "user_id", "other")
            if bad == "invalid":
                mp.setattr(row, "state", "failed")
            if bad == "revoked":
                mp.setattr(s, "_resolve", AsyncMock(side_effect=s.CreationSkillError("disabled")))
            if bad == "wrong_parent":
                mp.setitem(earlier.data, "release_parent", ["another", "source", snapshot])
            if bad == "replaced_pin":
                mp.setitem(row.data["delivery"], "project_pin", {})
            if bad == "corrupt":
                mp.setitem(store.data, p._prefix(earlier) + snapshot[5:], b"bad")
            with pytest.raises(s.CreationSkillError):
                await s.pin_skill(earlier)
            with pytest.raises(s.CreationSkillError):
                await scoped.list_enabled_for_workspace("ws", org_id="org")
    # Prove a second-generation continuation and fail closed on a lost grandparent.
    with monkeypatch.context() as mp:
        nextrow = copy.deepcopy(row)
        nextrow.id = "previous"
        nextrow.conversation_id = "intermediate"
        nextrow.data["intent"]["base_snapshot_id"] = snapshot
        nextrow.data["project"] = {
            "binding": p._binding(nextrow),
            "scope_id": p.project_scope(nextrow),
        }
        data = copy.deepcopy(doc)
        data.update(parent=snapshot, source_id=nextrow.id, conversation_id=nextrow.conversation_id)
        delivery = nextrow.data["delivery"]
        data["project_pin"] = delivery["project_pin"] = p._project_pin(
            nextrow, data["files"], delivery["files"][0]
        )
        blob = p._encode(data)
        vid = "snap-" + p._digest(blob)
        delivery["snapshot_id"] = vid
        mp.setitem(store.data, p._prefix(nextrow) + vid[5:], blob)

        async def find(cid):
            return {nextrow.conversation_id: nextrow, row.conversation_id: row}.get(cid)

        mp.setattr(p, "_lookup", find)
        fork = copy.deepcopy(earlier)
        fork.data["intent"]["base_snapshot_id"] = vid
        fork.data["release_parent"] = [nextrow.id, nextrow.conversation_id, vid]
        assert (await s.pin_skill(fork))["version"] == "1.0.15"
        mp.delitem(store.data, p._prefix(nextrow) + snapshot[5:])
        with pytest.raises(s.CreationSkillError):
            await s.pin_skill(fork)
    print("PASS two-generation chain and missing grandparent rejection")
    actual = s._resolve.return_value
    s._resolve.return_value = [new[0], replace(deps[0], version="other"), *deps[1:]]
    with pytest.raises(s.CreationSkillError):
        await s.pin_skill(earlier)
    s._resolve.return_value = actual
    target = child(old, False)
    target.data["release_revision"] = grant.revision
    with pytest.raises(s.CreationSkillError):
        await s.pin_skill(target)
    row.data["brief_skill_digest"] = new[0].content_hash
    with pytest.raises(s.CreationSkillError):
        await create(True)
    assert await status() == "unavailable"
    row.data["brief_skill_digest"] = old[0].content_hash
    approvals.clear()
    with pytest.raises(s.CreationSkillError):
        await s.pin_skill(earlier)
    assert await status() == "migration_required"
    print(
        "PASS single install; missing/replaced version, foreign owner, undelivered, revoked, wrong parent, corrupt manifest, dependency drift, mismatch blocked"
    )
    assert before == (row.data, doc, store.data)
