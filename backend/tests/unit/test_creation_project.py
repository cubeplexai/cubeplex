"""Synthetic guest filesystems and private storage. No application or database fixture."""

from __future__ import annotations

import asyncio
import shlex
import subprocess
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest


@dataclass
class Task:
    conversation_id: str
    org_id: str = "org"
    workspace_id: str = "ws"
    user_id: str = "author"
    state: str = "running"
    data: dict[str, Any] = field(
        default_factory=lambda: {
            "intent": {"base_snapshot_id": None},
            "skill": {"version": "1", "digest": "pinned"},
        }
    )

    @property
    def id(self) -> str:
        return f"task-{self.conversation_id}"


class Guest:
    provider_name = "cubepod"
    workdir = "/workspace"
    mounted = True

    def __init__(self, root: Path) -> None:
        self.root = root
        self.id = root.name
        root.mkdir()

    async def close(self) -> None:
        pass

    def local(self, path: str) -> Path:
        return self.root / Path(path).relative_to(self.workdir)

    async def execute(self, command: str, **kwargs: Any) -> SimpleNamespace:
        # Exercise the actual guest file checks on synthetic trees only.
        args = shlex.split(command)
        assert args[:3] == ["python3", "-I", "-c"]
        if "os.path.ismount" in args[3] and self.mounted:
            args[3] = args[3][args[3].rindex("print(") :]
        result = await asyncio.to_thread(
            subprocess.run,
            [sys.executable, *args[1:]],
            cwd=self.root,
            capture_output=True,
            text=True,
            check=False,
        )
        return SimpleNamespace(exit_code=result.returncode, output=result.stdout + result.stderr)

    async def upload(self, files: list[tuple[str, bytes]]) -> None:
        for path, data in files:
            self.local(path).write_bytes(data)

    @asynccontextmanager
    async def stream_file(self, path: str) -> AsyncIterator[AsyncIterator[bytes]]:
        async def chunks() -> AsyncIterator[bytes]:
            yield self.local(path).read_bytes()

        yield chunks()


class MemoryStore:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    async def upload_file(self, key: str, data: bytes) -> None:
        if getattr(self, "truncate", False):
            data = data[:-1]
        self.objects[key] = data

    async def download_file(self, key: str) -> tuple[bytes, str]:
        return self.objects[key], "application/octet-stream"


@pytest.fixture
def runtime(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    from cubeplex.services import creation_project as project

    monkeypatch.setattr(project, "_ENVIRONMENT", "print('[1, 2, 3, 4]')")
    guests: dict[str, Guest] = {}
    rows: dict[str, Task] = {}
    store = MemoryStore()

    async def attach(row: Task) -> Guest:
        scope = project.project_scope(row)
        if scope not in guests:
            guests[scope] = Guest(tmp_path / scope)
        return guests[scope]

    async def source(conversation_id: str) -> Task | None:
        return rows.get(conversation_id)

    monkeypatch.setattr(project, "_attach", attach)
    monkeypatch.setattr(project, "_lookup", source)
    monkeypatch.setattr(project, "get_objectstore_client", lambda: store)
    monkeypatch.setattr(project, "_CHUNK", 5)
    return SimpleNamespace(
        api=project, attach=attach, rows=rows, objects=store.objects, store=store
    )


async def create(runtime: SimpleNamespace, row: Task) -> Path:
    row.data["project"] = await runtime.api.prepare_project(row)
    runtime.rows[row.conversation_id] = row
    guest = await runtime.attach(row)
    return guest.root / "projects" / "same-name"


async def publish(runtime: SimpleNamespace, row: Task, *, editable: bool = False) -> str:
    root = await create(runtime, row)
    root.mkdir()
    (root / "index.html").write_bytes(b"<html>source</html>")
    if editable:
        (root / "render-source.html").write_bytes(b"<html>editable renderer</html>")
    (root / "package.json").write_bytes(b'{"dependencies":{}}')
    (root / "package-lock.json").write_bytes(b'{"lockfileVersion":3,"packages":{"":{}}}')
    (root / "assets").mkdir()
    (root / "assets/voice.wav").write_bytes(b"original audio")
    version = await runtime.api.snapshot_project(row)
    row.state = "delivered"
    row.data["delivery"] = {"snapshot_id": version}
    return str(version)


def child(name: str, version: str) -> Task:
    row = Task(name)
    row.data["intent"]["base_snapshot_id"] = version
    return row


async def test_same_slug_independent_domains_and_parallel_forks(runtime: SimpleNamespace) -> None:
    first = Task("c-A")
    version = await publish(runtime, first)
    parent = await runtime.attach(first)
    parent.root.rename(parent.root.with_suffix(".destroyed"))
    a, b = child("c-B", version), child("c-b", version)
    left, right = await asyncio.gather(create(runtime, a), create(runtime, b))
    assert left != right
    assert (left / "assets/voice.wav").read_bytes() == b"original audio"
    (left / "index.html").write_bytes(b"revision")
    assert (right / "index.html").read_bytes() == b"<html>source</html>"
    assert await runtime.api.snapshot_project(a) != version
    assert await create(runtime, a) == left
    assert (left / "index.html").read_bytes() == b"revision"
    old = await create(runtime, child("c-C", version))
    assert (old / "index.html").read_bytes() == b"<html>source</html>"


@pytest.mark.parametrize(
    "field", ["org_id", "workspace_id", "user_id", "state", "delivery", "skill"]
)
async def test_parent_authority_and_dependencies(runtime: SimpleNamespace, field: str) -> None:
    source = Task("c-source")
    version = await publish(runtime, source)
    target = child("c-edit", version)
    if field == "delivery":
        source.data["delivery"]["snapshot_id"] = "other"
    elif field == "state":
        source.state = "cancelled"
    elif field == "skill":
        target.data["skill"]["digest"] = "changed"
    else:
        setattr(target, field, "other")
    with pytest.raises(runtime.api.ProjectError):
        await create(runtime, target)
    assert not ((await runtime.attach(target)).root / "projects").exists()


async def test_corruption_and_partial_restore_never_publish(runtime: SimpleNamespace) -> None:
    version = await publish(runtime, Task("c-source"))
    key = next(key for key, data in runtime.objects.items() if data == b"origi")
    runtime.objects[key] = b"other"
    target = child("c-edit", version)
    with pytest.raises(runtime.api.ProjectError):
        await create(runtime, target)
    assert not ((await runtime.attach(target)).root / "projects").exists()
    runtime.objects[key] = b"origi"
    assert (await create(runtime, target) / "assets/voice.wav").read_bytes() == b"original audio"


@pytest.mark.parametrize("bad", ["link", "missing", "ambiguous", "lock", "asset", "external"])
async def test_unrecoverable_project_cannot_be_delivered(
    runtime: SimpleNamespace, bad: str
) -> None:
    row = Task("c-bad")
    root = await create(runtime, row)
    root.mkdir()
    (root / "index.html").write_bytes(b"source")
    (root / "package.json").write_bytes(b"{}")
    if bad != "missing":
        (root / "package-lock.json").write_bytes(
            b"{}" if bad == "lock" else b'{"lockfileVersion":3,"packages":{"":{}}}'
        )
    if bad == "link":
        (root / "escape").symlink_to("../..")
    if bad == "asset":
        (root / "index.html").write_text('<video src="missing.mp4"></video>')
    if bad == "external":
        (root / "index.html").write_text('<img src="../private.png">')
    if bad == "ambiguous":
        (root.parent / "other").mkdir()
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.snapshot_project(row)
    assert not runtime.objects


async def test_run_binding_never_falls_back_to_shared_sandbox(runtime: SimpleNamespace) -> None:
    api = runtime.api
    row = Task("c-run")
    runtime.rows[row.conversation_id] = row
    ctx = SimpleNamespace(
        user_id=row.user_id,
        workspace_id=row.workspace_id,
        org_id=row.org_id,
        conversation_id="ordinary",
        execution_target_type=None,
    )
    assert await api.project_for_run(ctx) is None
    ctx.conversation_id = row.conversation_id
    with pytest.raises(api.ProjectError):
        await api.project_for_run(ctx)
    await create(runtime, row)
    assert (await api.project_for_run(ctx)).id == row.id
    ctx.execution_target_type = "desktop_device"
    with pytest.raises(api.ProjectError):
        await api.project_for_run(ctx)
    ctx.execution_target_type = None
    ctx.user_id = "other"
    with pytest.raises(api.ProjectError):
        await api.project_for_run(ctx)


async def test_replacement_container_must_have_the_bound_volume(runtime: SimpleNamespace) -> None:
    row = Task("c-run")
    await create(runtime, row)
    guest = await runtime.attach(row)
    guest.id = "resumed"
    await runtime.api.verify_project(row, guest)
    (guest.root / "projects/.creation").unlink()
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.verify_project(row, guest)
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.snapshot_project(row)


async def test_snapshot_verifies_stored_bytes_before_publication(runtime: SimpleNamespace) -> None:
    runtime.store.truncate = True
    with pytest.raises(runtime.api.ProjectError):
        await publish(runtime, Task("c-source"))
    assert all(b'"source_id"' not in data for data in runtime.objects.values())


async def test_failed_fork_cannot_overwrite_unchanged_parent_chunks(
    runtime: SimpleNamespace,
) -> None:
    version = await publish(runtime, Task("c-published"))
    before = runtime.objects.copy()
    fork = child("c-edit", version)
    await create(runtime, fork)
    runtime.store.truncate = True
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.snapshot_project(fork)
    assert all(runtime.objects[k] == data for k, data in before.items())
    runtime.store.truncate = False
    restored = await create(runtime, child("c-retry", version))
    assert (restored / "index.html").read_bytes() == b"<html>source</html>"


async def test_real_lazy_attachment_rechecks_before_use(runtime: SimpleNamespace) -> None:
    from cubeplex.sandbox.lazy import LazySandbox

    a, b = Task("c-A"), Task("c-B")
    await asyncio.gather(create(runtime, a), create(runtime, b))
    guest = await runtime.attach(a)

    class Manager:
        async def get_or_create(self, **kwargs: Any) -> SimpleNamespace:
            assert kwargs["scope_type"] == "conversation"
            assert kwargs["scope_id"] == a.data["project"]["scope_id"]
            return SimpleNamespace(sandbox=guest, user_sandbox_id="sbx")

    sb = LazySandbox(
        manager=Manager(),
        scope_type="conversation",
        scope_id=a.data["project"]["scope_id"],
        org_id=a.org_id,
        workspace_id=a.workspace_id,
        user_id=a.user_id,
        verify_attachment=lambda g: runtime.api.verify_project(a, g),
    )
    assert await sb._ensure() is guest
    await sb.invalidate()
    guest = await runtime.attach(b)
    with pytest.raises(runtime.api.ProjectError):
        await sb._ensure()
    assert not sb.initialized


async def test_manager_selects_private_volumes_or_fails_before_provisioning(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from cubeplex.sandbox import manager
    from cubeplex.services import creation_project as api

    provider = SimpleNamespace(name="cubepod")
    volumes: dict[str, str] = {}
    scopes: dict[str, str] = {}

    class Manager:
        async def resolve_scope_runtime(self, **kwargs: Any) -> tuple[SimpleNamespace, str]:
            assert kwargs["scope_type"] == "conversation"
            return provider, "/workspace"

        def scope_volume_key(self, *, workspace_id: str, scope_id: str, **kwargs: Any) -> str:
            return manager.build_sandbox_pvc_name(
                "cubeplex-user", workspace_id, "conversation", scope_id
            )

        async def get_or_create(self, **kwargs: Any) -> SimpleNamespace:
            assert kwargs["scope_type"] == "conversation"
            assert kwargs["user_id"] == "author"
            sid = kwargs["scope_id"]
            claim = self.scope_volume_key(**kwargs)
            volumes[sid] = claim
            guest = Guest(tmp_path / claim)
            scopes[sid] = guest.id
            return SimpleNamespace(sandbox=guest)

    manager_instance = Manager()
    monkeypatch.setattr(manager, "get_sandbox_manager", lambda: manager_instance)
    a, b = await asyncio.gather(
        api.prepare_project(Task("C-ID")), api.prepare_project(Task("C-id"))
    )
    assert volumes[a["scope_id"]] != volumes[b["scope_id"]]
    assert scopes[a["scope_id"]] != scopes[b["scope_id"]]
    provider.name = "local"
    with pytest.raises(api.ProjectError):
        await api.prepare_project(Task("c-local"))
    assert len(scopes) == 2


async def test_missing_mount_fails_before_writes(runtime: SimpleNamespace) -> None:
    task = Task("c-unmounted")
    guest = await runtime.attach(task)
    guest.mounted = False
    with pytest.raises(runtime.api.ProjectError):
        await create(runtime, task)
    assert not list(guest.root.iterdir())


async def test_restore_rejects_incompatible_runtime(
    runtime: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    version = await publish(runtime, Task("c-parent"))
    monkeypatch.setattr(runtime.api, "_ENVIRONMENT", "print('[1, 2, 3, 5]')")
    target = child("c-edit", version)
    with pytest.raises(runtime.api.ProjectError):
        await create(runtime, target)
    assert not list((await runtime.attach(target)).root.iterdir())


async def test_fork_uses_admission_pin_before_runtime_load(runtime: SimpleNamespace) -> None:
    from cubeplex.services.creation_skill import loaded_receipt

    parent = Task("source")
    pin = {**parent.data["skill"], "loaded": False, "files_verified": True}
    parent.data["skill"] = loaded_receipt(pin, {"python": "3.12"})
    version = await publish(runtime, parent)
    target = child("next", version)
    target.data["skill"] = pin
    root = await create(runtime, target)
    assert (root / "assets/voice.wav").read_bytes() == b"original audio"
    assert not target.data["skill"]["loaded"]


def test_recovered_attempt_keeps_abandoned_volume_isolated() -> None:
    from cubeplex.services.creation_project import project_scope

    original = Task("same")
    retried = Task("same")
    original.data["mount_nonce"] = "first"
    retried.data["mount_nonce"] = "second"
    assert project_scope(original) != project_scope(retried)


async def test_declaration_requires_restorable_project(runtime: SimpleNamespace) -> None:
    row = Task("draft")
    root = await create(runtime, row)
    guest = await runtime.attach(row)
    root.mkdir()
    (root / "video.mp4").write_bytes(b"sample")
    main = {"relative_path": "video.mp4", "bytes": 6, "sha256": runtime.api._digest(b"sample")}
    with pytest.raises(runtime.api.ProjectError, match="package-lock.json"):
        await runtime.api.check_delivery_project(row, guest, main)
    (root / "index.html").write_text('<video src="video.mp4"></video>')
    (root / "package.json").write_text('{"private":true}')
    (root / "package-lock.json").write_text('{"lockfileVersion":3,"packages":{"":{}}}')
    # A captured player and its thumbnail cannot reproduce the animation.
    (root / "cover.png").write_bytes(b"poster")
    (root / "render-source.html").write_bytes((root / "index.html").read_bytes())
    with pytest.raises(runtime.api.ProjectError, match="project_source_missing"):
        await runtime.api.check_delivery_project(row, guest, main)
    (root / "render-source.html").write_text('<section data-composition-id="scene">title</section>')
    pin = await runtime.api.check_delivery_project(row, guest, main)
    assert pin["path"] == "same-name/video.mp4"
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.snapshot_project(row, main=main)
    (root / "extra.py").write_text("changed")
    with pytest.raises(runtime.api.ProjectError, match="changed_since_declaration"):
        await runtime.api.snapshot_project(row, main=main, project_pin=pin)
    (root / "extra.py").unlink()
    assert not runtime.objects
    assert (await runtime.api.snapshot_project(row, main=main, project_pin=pin)).startswith("snap-")
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.snapshot_project(row, main={**main, "bytes": 9})
    (root / "index.html").write_text("<html>missing video</html>")
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.check_delivery_project(row, guest, main)
    (root / "video.mp4").unlink()
    with pytest.raises(runtime.api.ProjectError):
        await runtime.api.check_delivery_project(row, guest, main)


async def test_parent_mp4_rejected_even_after_rename(runtime: SimpleNamespace) -> None:
    parent = Task("original")
    root = await create(runtime, parent)
    root.mkdir()
    (root / "package.json").write_text('{"private":true}')
    (root / "package-lock.json").write_text('{"lockfileVersion":3,"packages":{"":{}}}')
    (root / "index.html").write_text('<video src="initial.mp4"></video>')
    (root / "initial.mp4").write_bytes(b"sample")
    version = await runtime.api.snapshot_project(parent)
    parent.state = "delivered"
    parent.data["delivery"] = {"snapshot_id": version}
    row = child("child", version)
    directory = await create(runtime, row)
    (directory / "initial.mp4").rename(directory / "new.mp4")
    (directory / "index.html").write_text('<video src="new.mp4"></video>')
    guest = await runtime.attach(row)
    main = {"relative_path": "new.mp4", "bytes": 6, "sha256": runtime.api._digest(b"sample")}
    with pytest.raises(runtime.api.ProjectError, match="unchanged_video"):
        await runtime.api.check_delivery_project(row, guest, main)
    (directory / "new.mp4").write_bytes(b"edited")
    (directory / "render.py").write_text("print(123)")
    changed = {**main, "sha256": runtime.api._digest(b"edited")}
    pin = await runtime.api.check_delivery_project(row, guest, changed)
    assert pin["path"] == "same-name/new.mp4"
    with pytest.raises(runtime.api.ProjectError, match="changed_since_declaration"):
        await runtime.api.snapshot_project(row, main={**changed, "version": 2}, project_pin=pin)
    edited = await runtime.api.snapshot_project(row, main=changed, project_pin=pin)
    row.state = "delivered"
    row.data["delivery"] = {"snapshot_id": edited}
    later = child("grandchild", edited)
    restored = await create(runtime, later)
    (restored / "new.mp4").write_bytes(b"sample")
    with pytest.raises(runtime.api.ProjectError, match="unchanged_video"):
        await runtime.api.check_delivery_project(later, await runtime.attach(later), main)


@pytest.mark.parametrize("base", [None, "snap-" + "f" * 64])
async def test_run_rejects_conflicting_project_mode(
    runtime: SimpleNamespace, base: str | None
) -> None:
    api = runtime.api
    row = Task("mode")
    row.data["intent"]["base_snapshot_id"] = base
    row.data["project"] = {
        "scope_id": api.project_scope(row),
        "binding": api._binding(row),
        "base_snapshot_id": None if base else "snap-" + "d" * 64,
    }
    runtime.rows[row.conversation_id] = row
    ctx = SimpleNamespace(
        user_id=row.user_id,
        workspace_id=row.workspace_id,
        org_id=row.org_id,
        conversation_id=row.conversation_id,
        execution_target_type=None,
    )
    with pytest.raises(api.ProjectError, match="project_binding_lost"):
        await api.project_for_run(ctx)


@pytest.mark.parametrize("base", [None, "snap-" + "b" * 64])
def test_mode_uses_bound_project_not_user_content(base: str | None) -> None:
    from cubeplex.services import creation_project as api

    row = Task("verified")
    row.data["intent"]["base_snapshot_id"] = base
    row.data["project"] = {
        "scope_id": api.project_scope(row),
        "binding": api._binding(row),
        "base_snapshot_id": base,
    }
    row.data["studio_request"] = "create" if base else "revise"
    assert api.creation_mode(row) == ("revise" if base else "create")
    if base:
        del row.data["project"]["base_snapshot_id"]
        with pytest.raises(api.ProjectError, match="project_binding_lost"):
            api.creation_mode(row)
        row.data["project"]["base_snapshot_id"] = base
    row.data["project"]["binding"] = "stale"
    with pytest.raises(api.ProjectError, match="project_binding_lost"):
        api.creation_mode(row)


async def test_selected_snapshot_supplies_only_its_own_review_pin(runtime: SimpleNamespace) -> None:
    from cubeplex.services.storyboard_runtime import RevisionReview, Script, _base_script

    source = Task("source")
    pin = {"archive": "a" * 32, "sha256": "b" * 64, "size": 150}
    source.data["approved_script"] = pin.copy()
    version = await publish(runtime, source)
    source.data["approved_script"]["sha256"] = "c" * 64
    visual = child("visual", version)
    visual.data["intent"]["storyboard_review"] = True
    await create(runtime, visual)
    request = RevisionReview(scenes=[])
    assert _base_script(visual, request) == pin
    edit = Script.model_validate(
        {"scenes": [{"title": "Changed", "duration": 2, "voiceover": "New text"}]}
    )
    assert _base_script(visual, edit) is None
    visual.data["intent"]["base_snapshot_id"] = "snap-" + "1" * 64
    with pytest.raises(runtime.api.ProjectError, match="binding"):
        _base_script(visual, request)
    ordinary = child("ordinary", version)
    await create(runtime, ordinary)
    assert "base_script" not in ordinary.data["project"]
    with pytest.raises(ValueError, match="Missing original"):
        _base_script(ordinary, request)
