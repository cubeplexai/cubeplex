"""Private, conversation-bound project volumes and content-addressed project versions."""

from __future__ import annotations

import hashlib
import json
import re
import shlex
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any, Literal
from uuid import uuid4

from cubeplex.objectstore import get_objectstore_client
from cubeplex.sandbox.base import Sandbox, closing_sandbox

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from cubeplex.models.creation import Creation
    from cubeplex.sandbox.lazy import LazySandbox
    from cubeplex.sandbox.manager import SandboxManager
    from cubeplex.sandbox.provider import SandboxProvider
    from cubeplex.skills.service import SkillCatalogService
    from cubeplex.streams.run_manager import RunContext

_CHUNK = 8 * 1024 * 1024
_VERSION = re.compile(r"snap-([0-9a-f]{64})")
_ROOT = "/workspace/projects"


class ProjectError(ValueError):
    """Project preparation or verification failed. Never fall back to a fresh render."""


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _encode(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def _owner(row: Creation) -> list[str]:
    values = [row.org_id, row.workspace_id, row.user_id]
    if not all(values) or not row.conversation_id or not row.id:
        raise ProjectError("project_identity_missing")
    return values


def project_scope(row: Creation) -> str:
    # PVC sanitization folds case. Public IDs are case sensitive. Keep this key distinct
    # from chat IDs so chat-to-topic upgrades cannot reassign a private project volume.
    identity = [*_owner(row), row.conversation_id, row.id]
    # A recovered preparation gets a different volume. Published versions
    # and older tasks keep their existing identity.
    if row.data.get("mount_nonce"):
        identity.append(row.data["mount_nonce"])
    return "p-" + _digest(_encode(identity))[:18]


def _base(row: Creation) -> str | None:
    intent = row.data.get("intent")
    if not isinstance(intent, dict):
        raise ProjectError("project_intent_missing")
    version = intent.get("base_snapshot_id")
    if version is not None and (not isinstance(version, str) or not _VERSION.fullmatch(version)):
        raise ProjectError("project_invalid_version")
    return version


async def _lookup(conversation_id: str) -> Creation | None:
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_store import by_conversation

    async with async_session_maker() as session:
        return await by_conversation(session, conversation_id)


async def _runtime(row: Creation) -> tuple[SandboxManager, SandboxProvider]:
    from cubeplex.sandbox.manager import get_sandbox_manager

    manager = get_sandbox_manager()
    scope = project_scope(row)
    provider, workdir = await manager.resolve_scope_runtime(
        org_id=row.org_id, workspace_id=row.workspace_id, scope_type="conversation", scope_id=scope
    )
    volume = manager.scope_volume_key(
        provider=provider, workspace_id=row.workspace_id, scope_type="conversation", scope_id=scope
    )
    if provider.name not in ("cubepod", "opensandbox") or not volume or workdir != "/workspace":
        raise ProjectError("project_isolation_unavailable")
    return manager, provider


async def _attach(row: Creation) -> Sandbox:
    manager, provider = await _runtime(row)
    lease = row.data.get("preparing") or {}

    async def check_reservation(session: AsyncSession) -> str | None:
        from cubeplex.services.creation_recovery import verify_reservation
        from cubeplex.services.creation_template import reserve_template

        locked = await verify_reservation(session, row.conversation_id, lease["token"])
        template = await reserve_template(session, row, locked, provider.name)
        if template:
            # Transient on the detached preparation only. Publish with the
            # project after the original writer checks, never before provisioning.
            lease["cubepod_template"] = template
        return template

    attachment = await manager.get_or_create(
        before_reserve=check_reservation if lease else None,
        scope_type="conversation",
        scope_id=project_scope(row),
        user_id=row.user_id,
        org_id=row.org_id,
        workspace_id=row.workspace_id,
    )
    guest = attachment.sandbox
    if guest.provider_name != provider.name or guest.workdir != "/workspace":
        await guest.close()
        raise ProjectError("project_sandbox_mismatch")
    return guest


async def _guest(guest: Sandbox, script: str, *args: str, timeout: int = 120) -> str:
    # Some providers can report exit 0 for a command without an exit status.
    proof = uuid4().hex
    command = shlex.join(["python3", "-I", "-c", script + f"\nprint('{proof}')", *args])
    result = await guest.execute(command, timeout=timeout)
    output = result.output.strip()
    if result.exit_code != 0 or not output.endswith(proof):
        raise ProjectError("project_guest_check_failed")
    return output.removesuffix(proof).strip()


async def _require_volume(guest: Sandbox) -> None:
    # A configured claim alone does not prove that provisioning mounted the volume.
    await _guest(
        guest,
        """
import os
if os.getcwd() != '/workspace' or not os.path.ismount('/workspace'):
    raise ValueError()
""",
    )


# Run as the sandbox user. The marker moves together with the staged tree. Attaching a
# second time must never reinstall the parent over edits made by a previous run.
_INIT = """
import pathlib, sys
root, stage = map(pathlib.Path, sys.argv[1:3])
marker = sys.argv[3]
if root.is_symlink():
    raise ValueError()
if root.exists():
    if (root / '.creation').read_text() != marker:
        raise ValueError()
    print('ready')
else:
    stage.mkdir(mode=0o700)
    (stage / '.creation').write_text(marker)
    print('new')
"""

_ENVIRONMENT = """
import json, platform, subprocess
def version(*args):
    return subprocess.check_output(args, text=True).splitlines()[0]
print(json.dumps([platform.machine(), platform.python_version(), version('node', '--version'),
                  version('ffmpeg', '-version')]))
"""

_INVENTORY = """
import hashlib, json, pathlib, stat, sys
root = pathlib.Path(sys.argv[1])
if root.is_symlink() or (root / '.creation').read_text() != sys.argv[2]:
    raise ValueError()
project, = [p for p in root.iterdir() if p.name != '.creation']
if project.is_symlink() or not project.is_dir():
    raise ValueError()
def required(name):
    item = project / name
    if item.is_symlink() or not item.is_file() or not item.stat().st_size:
        raise ValueError()
    return item
entry = required('index.html')
package = json.loads(required('package.json').read_bytes())
lock = json.loads(required('package-lock.json').read_bytes())
if lock['lockfileVersion'] not in (2, 3):
    raise ValueError()
for section in ('dependencies', 'devDependencies', 'optionalDependencies'):
    if package.get(section, {}) != lock['packages'][''].get(section, {}):
        raise ValueError()
    for name in package.get(section, {}):
        if not lock['packages']['node_modules/' + name].get('integrity'):
            raise ValueError()
files = {}
def walk(directory):
    for p in sorted(directory.iterdir()):
        if p.name in ('node_modules', '.git'):
            continue
        info = p.lstat()
        if stat.S_ISDIR(info.st_mode):
            walk(p)
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            with p.open('rb') as f:
                digest = hashlib.file_digest(f, 'sha256').hexdigest()
            files[str(p.relative_to(root))] = [info.st_size, digest, info.st_mode & 0o111]
        else:
            raise ValueError()
walk(project)
from html.parser import HTMLParser
from urllib.parse import unquote, urlsplit
linked = set()
class References(HTMLParser):
    def handle_starttag(self, tag, attrs):
        for attr, value in attrs:
            if attr not in ('src', 'poster') or not value or value.startswith('data:'):
                continue
            url = urlsplit(value)
            path = pathlib.PurePosixPath(unquote(url.path))
            if url.netloc or url.scheme or path.is_absolute() or '..' in path.parts:
                raise ValueError()
            if tag in ("video","source") and attr=="src":
                linked.add(str((project/path).relative_to(root)))
            if str((project / path).relative_to(root)) not in files:
                raise ValueError()
refs = References()
refs.feed(entry.read_text())
refs.close()
if len(sys.argv)>3:
    main=json.loads(sys.argv[3])
    key=str((project / main["relative_path"]).relative_to(root))
    if key not in linked or files[key][:2]!=[main["bytes"],main["sha256"]]:
        raise ValueError()
print(json.dumps(files, sort_keys=True))
"""


async def _inventory(
    guest: Sandbox, root: str, marker: str, main: dict[str, Any] | None = None
) -> dict[str, list[Any]]:
    extra = [json.dumps(main)] if main is not None else []
    files = json.loads(await _guest(guest, _INVENTORY, root, marker, *extra))
    if not isinstance(files, dict) or not files:
        raise ProjectError("project_inventory_missing")
    roots: set[str] = set()
    for name, info in files.items():
        path = PurePosixPath(name)
        if (
            path.is_absolute()
            or ".." in path.parts
            or str(path) != name
            or len(path.parts) < 2
            or "\\" in name
            or "\x00" in name
        ):
            raise ProjectError("project_path_invalid")
        roots.add(path.parts[0])
        if (
            not isinstance(info, list)
            or len(info) != 3
            or type(info[0]) is not int
            or info[0] < 0
            or not isinstance(info[1], str)
            or not re.fullmatch("[0-9a-f]{64}", info[1])
            or type(info[2]) is not int
            or info[2] & ~0o111
        ):
            raise ProjectError("project_invalid_file")
    if len(roots) != 1:
        raise ProjectError("project_ambiguous_root")
    root_name = roots.pop()
    for required in ("index.html", "package.json", "package-lock.json"):
        if not files.get(f"{root_name}/{required}", [0])[0]:
            raise ProjectError("project_required_file_missing")
    return files


async def _environment(guest: Sandbox) -> list[str]:
    versions = json.loads(await _guest(guest, _ENVIRONMENT))
    if not isinstance(versions, list) or len(versions) != 4 or not all(versions):
        raise ProjectError("project_runtime_missing")
    return versions


def _binding(row: Creation) -> str:
    return _digest(_encode([project_scope(row), _base(row)]))


def _check_binding(row: Creation) -> None:
    meta = row.data.get("project")
    if (
        not isinstance(meta, dict)
        or meta.get("scope_id") != project_scope(row)
        or meta.get("binding") != _binding(row)
    ):
        raise ProjectError("project_binding_lost")


def creation_mode(row: Creation) -> Literal["create", "revise"]:
    """Only the prepared project and bound task determine the workflow."""
    _check_binding(row)
    # Historical source proofs use the binding digest. Only a running project
    # must also agree with the base recorded by prepare_project.
    base = _base(row)
    if row.data["project"].get("base_snapshot_id") != base:
        raise ProjectError("project_binding_lost")
    return "revise" if base is not None else "create"


async def verify_project(row: Creation, guest: Sandbox) -> None:
    """Verify the mounted copy on every attach, including transparent reconnects."""
    creation_mode(row)
    if guest.workdir != "/workspace" or row.data["project"]["provider"] != guest.provider_name:
        raise ProjectError("project_sandbox_mismatch")
    await _require_volume(guest)
    await _guest(
        guest,
        """
import pathlib, sys
root = pathlib.Path('projects')
if root.is_symlink() or (root / '.creation').read_text() != sys.argv[1]:
    raise ValueError()
""",
        _binding(row),
    )


async def project_for_run(ctx: RunContext) -> Creation | None:
    row = await _lookup(ctx.conversation_id)
    if row is None:
        return None
    if (
        _owner(row) != [ctx.org_id, ctx.workspace_id, ctx.user_id]
        or row.conversation_id != ctx.conversation_id
        or ctx.execution_target_type == "desktop_device"
        or row.state not in ("running", "waiting_input")
    ):
        raise ProjectError("project_run_denied")
    creation_mode(row)
    return row


async def run_sandbox(row: Creation, catalog: SkillCatalogService | None) -> LazySandbox:
    from cubeplex.db.engine import async_session_maker
    from cubeplex.sandbox.lazy import LazySandbox
    from cubeplex.sandbox.sync_events import UserSandboxSyncEventService

    if catalog is None:
        raise ProjectError("project_catalog_missing")
    manager, provider = await _runtime(row)
    sandbox = LazySandbox(
        manager=manager,
        provider=provider,
        scope_type="conversation",
        scope_id=project_scope(row),
        user_id=row.user_id,
        org_id=row.org_id,
        workspace_id=row.workspace_id,
        workdir="/workspace",
        catalog=catalog,
        event_service=UserSandboxSyncEventService(async_session_maker),
        verify_attachment=lambda guest: verify_project(row, guest),
    )
    await sandbox.ensure_created()
    return sandbox


async def _save(guest: Sandbox, path: str, expected: list[Any], prefix: str) -> list[str]:
    digest = hashlib.sha256()
    parts: list[str] = []
    size = 0
    pending = bytearray()
    async with guest.stream_file(path) as stream:
        async for data in stream:
            size += len(data)
            if size > expected[0]:
                raise ProjectError("project_file_changed")
            digest.update(data)
            remaining = memoryview(data)
            while remaining:
                take = min(_CHUNK - len(pending), len(remaining))
                pending.extend(remaining[:take])
                remaining = remaining[take:]
                if len(pending) == _CHUNK:
                    parts.append(await _put(prefix, bytes(pending)))
                    pending.clear()
    if [size, digest.hexdigest()] != expected[:2]:
        raise ProjectError("project_file_changed")
    if pending:
        parts.append(await _put(prefix, bytes(pending)))
    return parts


def _prefix(row: Creation) -> str:
    return "private/creation-projects/" + _digest(_encode(_owner(row))) + "/"


async def _read(prefix: str, digest: str) -> bytes:
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise ProjectError("project_invalid_digest")
    try:
        data, _ = await get_objectstore_client().download_file(prefix + digest)
    except Exception as exc:
        raise ProjectError("project_snapshot_unavailable") from exc
    if _digest(data) != digest:
        raise ProjectError("project_corrupt_snapshot")
    return data


async def _put(prefix: str, data: bytes) -> str:
    digest = _digest(data)
    await get_objectstore_client().upload_file(prefix + digest, data)
    await _read(prefix, digest)
    return digest


async def _parent(row: Creation, version: str) -> dict[str, Any]:
    data = await _read(_prefix(row), version.removeprefix("snap-"))
    manifest = json.loads(data)
    source = await _lookup(manifest["conversation_id"])
    if (
        source is None
        or source.conversation_id != manifest["conversation_id"]
        or source.conversation_id == row.conversation_id
        or source.id != manifest["source_id"]
        or _owner(source) != _owner(row)
        or source.state != "delivered"
        or not isinstance(source.data.get("delivery"), dict)
        or source.data["delivery"].get("snapshot_id") != version
    ):
        raise ProjectError("project_source_unavailable")

    # Compare immutable package identities only. Runtime proof belongs to
    # each execution. _restore checks the guest environment independently.
    def package(pin: Any) -> dict[str, Any]:
        if not isinstance(pin, dict) or not pin.get("digest"):
            raise ProjectError("project_dependencies_missing")
        return {k: v for k, v in pin.items() if k not in {"runtime", "loaded", "sandbox_verified"}}

    if package(manifest.get("skill")) != package(row.data.get("skill")):
        raise ProjectError("project_dependencies_changed")
    return dict(manifest)


_JOIN = """
import pathlib, shutil, sys
stage, name, mode, count = sys.argv[1:]
dest = pathlib.Path(stage) / name
dest.parent.mkdir(parents=True, exist_ok=True)
with dest.open('xb') as out:
    for i in range(int(count)):
        part = pathlib.Path(stage) / ('.part-' + str(i))
        with part.open('rb') as src:
            shutil.copyfileobj(src, out)
        part.unlink()
dest.chmod(0o600 | int(mode))
"""


async def _restore(row: Creation, guest: Sandbox, stage: str, parent: dict[str, Any]) -> None:
    if parent["environment"] != await _environment(guest):
        raise ProjectError("project_runtime_changed")
    archive = parent["archive"]
    if not isinstance(archive, str) or not re.fullmatch("[0-9a-f]{32}", archive):
        raise ProjectError("project_archive_invalid")
    prefix = _prefix(row) + archive + "/"
    for name, parts in parent["parts"].items():
        for index, digest in enumerate(parts):
            data = await _read(prefix, digest)
            await guest.upload([(f"/workspace/{stage}/.part-{index}", data)])
        mode = parent["files"][name][2]
        await _guest(guest, _JOIN, stage, name, str(mode), str(len(parts)))
    if await _inventory(guest, stage, _binding(row)) != parent["files"]:
        raise ProjectError("project_restore_mismatch")


async def _check_writer(row: Creation) -> None:
    lease = row.data.get("preparing")
    if lease:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.creation_recovery import verify_reservation

        async with async_session_maker.begin() as session:
            await verify_reservation(session, row.conversation_id, lease["token"], attached=True)


async def prepare_project(row: Creation) -> dict[str, Any]:
    """Call before run admission. Persist the return value as data.project."""
    base = _base(row)
    if base and "finance-report-video" in (
        row.data["intent"].get("skill"),
        (row.data.get("skill") or {}).get("name"),
    ):
        from cubeplex.services.creation_resume import preflight

        decision = await preflight(row)
        if decision != "pin_match":
            raise ProjectError("project_" + decision)
    parent = await _parent(row, base) if base else None
    marker = _binding(row)
    stage = ".creation-" + uuid4().hex
    async with closing_sandbox(await _attach(row)) as guest:
        await _check_writer(row)
        await _require_volume(guest)
        state = await _guest(guest, _INIT, "projects", stage, marker)
        if state == "new":
            try:
                if parent:
                    await _restore(row, guest, stage, parent)
                await _check_writer(row)
                await _guest(guest, "import os,sys; os.rename(sys.argv[1], 'projects')", stage)
            finally:
                await _guest(guest, "import shutil,sys; shutil.rmtree(sys.argv[1], True)", stage)
        elif state != "ready":
            raise ProjectError("project_not_ready")
        from cubeplex.services.creation_brief import install

        try:
            await install(row, guest, marker=marker)
        except ValueError as exc:
            raise ProjectError("project_brief_unavailable") from exc
        template = (row.data.get("preparing") or {}).get("cubepod_template")
        return {
            **({"cubepod_template": template} if template else {}),
            "scope_id": project_scope(row),
            "binding": marker,
            "provider": guest.provider_name,
            "root": _ROOT,
            "base_snapshot_id": base,
            **(
                {"base_script": parent["script"]}
                if parent and "script" in parent and row.data["intent"].get("storyboard_review")
                else {}
            ),
        }


PROJECT_REQUIREMENTS = (
    "Before declaring, keep exactly one project directory under /workspace/projects. "
    "Its root needs a working index.html preview with local relative assets, package.json "
    "and matching package-lock.json (v2 or v3 with packages including the root entry). "
    "Keep a separate, editable renderer and its inputs alongside the playable MP4. "
    "For HyperFrames, save the original composition as render-source.html before "
    "making index.html the MP4 preview. For Python, keep the actual render script. "
    "Never replace the only source with a playback page. Save each deliverable "
    "as its own artifact. For a dependency-free preview, "
    "use npm install --package-lock-only --offline --ignore-scripts. Reference the exact main MP4 basename from <video src> in index.html. Keep temporary frames outside the project. Do not publish project sources."
)


def _require_editable_source(files: dict[str, list[Any]]) -> None:
    """Reject preview-only bundles. This is not a render or semantic check."""
    root = next(iter(files)).split("/", 1)[0]
    preview = files[root + "/index.html"][1]
    for name, (size, digest, _) in files.items():
        path = PurePosixPath(name)
        if not size or digest == preview or "vendor" in path.parts[1:-1]:
            continue
        if path.suffix.lower() in {
            ".html",
            ".htm",
            ".py",
            ".js",
            ".jsx",
            ".ts",
            ".tsx",
            ".mjs",
            ".cjs",
            ".vue",
            ".svelte",
            ".sh",
            ".ipynb",
            ".blend",
        } and not path.name.endswith((".min.js", ".config.js", ".config.ts", ".d.ts")):
            return
    raise ProjectError("project_source_missing")


def _project_pin(
    row: Creation, files: dict[str, list[Any]], main: dict[str, Any]
) -> dict[str, Any]:
    root = next(iter(files)).split("/", 1)[0]
    return {
        "schema": 1,
        "path": root + "/" + main["relative_path"],
        "digest": _digest(_encode([_binding(row), files, main])),
    }


async def check_delivery_project(
    row: Creation, guest: Sandbox, main: dict[str, Any]
) -> dict[str, Any]:
    """Freeze the complete project and the saved main version together."""
    try:
        files = await _inventory(guest, "projects", _binding(row), main)
        base = _base(row)
        visited: set[str] = set()
        while base:
            if base in visited:
                raise ProjectError("project_cycle")
            visited.add(base)
            parent = await _parent(row, base)
            base = parent.get("parent")
            if any(info[1] == main["sha256"] for info in parent["files"].values()):
                raise ProjectError("project_unchanged_video")
        _require_editable_source(files)
        return _project_pin(row, files, main)
    except ProjectError as exc:
        raise ProjectError(f"Project preflight failed ({exc}). {PROJECT_REQUIREMENTS}") from exc


async def snapshot_project(
    row: Creation, *, main: dict[str, Any] | None = None, project_pin: dict[str, Any] | None = None
) -> str:
    """Seal the sole project after execution drains. Publish the ID on delivery."""
    if not isinstance(row.data.get("skill"), dict) or not row.data["skill"]:
        raise ProjectError("project_dependencies_missing")
    # Even a failed upload of a byte-identical file must not write a published object's key.
    archive = uuid4().hex
    prefix = _prefix(row) + archive + "/"
    async with closing_sandbox(await _attach(row)) as guest:
        await verify_project(row, guest)
        files = await _inventory(guest, "projects", _binding(row), main)
        if main is not None and project_pin != _project_pin(row, files, main):
            raise ProjectError("project_changed_since_declaration")
        if main is not None:
            _require_editable_source(files)
        parts = {
            name: await _save(guest, f"{_ROOT}/{name}", info, prefix)
            for name, info in files.items()
        }
        if files != await _inventory(guest, "projects", _binding(row), main):
            raise ProjectError("project_changed")
        payload = _encode(
            {
                "archive": archive,
                **(
                    {"script": row.data["approved_script"]}
                    if row.data.get("approved_script")
                    else {}
                ),
                "project_pin": project_pin,
                "source_id": row.id,
                "conversation_id": row.conversation_id,
                "parent": _base(row),
                "entry": next(iter(files)).split("/", 1)[0] + "/index.html",
                "skill": row.data["skill"],
                "environment": await _environment(guest),
                "files": files,
                "parts": parts,
            }
        )
    digest = await _put(_prefix(row), payload)
    return "snap-" + digest
