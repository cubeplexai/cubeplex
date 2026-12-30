"""LazySandbox — defers sandbox creation until first actual use.

Tools are registered immediately so the LLM knows they exist,
but the sandbox container is only created/connected when a tool
is actually invoked (execute, write, edit, save_artifact).

If the underlying sandbox becomes unhealthy, the next call will
transparently create a new one.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Sequence,
)
from contextlib import AbstractAsyncContextManager, asynccontextmanager, suppress
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, TypeVar

from loguru import logger

from cubeplex.sandbox.base import (
    ExecuteResult,
    FileEntry,
    ProcessHandle,
    ProcessSnapshot,
    Sandbox,
    SandboxCapabilities,
    SandboxError,
    SandboxInstanceGoneError,
)
from cubeplex.sandbox.provider import SandboxProvider
from cubeplex.sandbox.sync_events import UserSandboxSyncEventService
from cubeplex.sandbox.sync_result import SyncResult
from cubeplex.skills.sandbox_paths import SKILLS_ROOT, safe_skill_name
from cubeplex.skills.sync_diff import ResolvedLike, compute_skill_sync_diff
from cubeplex.skills.sync_manifest import (
    MANIFEST_PATH,
    build_manifest,
    hash_manifest,
    parse_manifest,
)
from cubeplex.skills.sync_tar import build_tarball

if TYPE_CHECKING:
    from cubeplex.sandbox.manager import SandboxManager
    from cubeplex.skills.service import SkillCatalogService

T = TypeVar("T")


async def _collect_files_for_push(
    catalog: SkillCatalogService, to_push: Sequence[ResolvedLike]
) -> list[tuple[str, bytes]]:
    """Flatten per-skill file lists into tar-relative ``(rel, bytes)`` pairs.

    Each skill version contributes
    ``<safe_name>/<version>/<rel-inside-bundle>`` paths — no leading slash, so
    sandbox-side ``tar -xzf -C /workspace/.skills`` puts them at the right
    place.
    """
    result: list[tuple[str, bytes]] = []
    for s in to_push:
        per_skill = await catalog.list_files_for_sandbox_sync(
            s.skill_version_id, storage_prefix=s.storage_prefix
        )
        for rel, data in per_skill:
            tar_rel = f"{safe_skill_name(s.name)}/{s.version}/{rel}"
            result.append((tar_rel, data))
    return result


async def _sync_skills(
    *,
    catalog: SkillCatalogService,
    workspace_id: str,
    org_id: str,
    sandbox: Sandbox,
) -> SyncResult:
    """Sync skills via PVC-persistent manifest + tar.gz batch transport.

    Returns a SyncResult describing what happened so the controller can
    decide whether to emit an event. Three outcomes:
      - noop: manifest already matches desired → no transfer
      - success: pushed / removed / both
      - failed: any exception during the flow
    """
    started = datetime.now(UTC)
    try:
        # 1) Read manifest (PVC truth)
        try:
            download_result = await sandbox.download([MANIFEST_PATH])
            if not download_result:
                manifest: dict[str, Any] = {"skills": {}}
            else:
                _, raw = download_result[0]
                manifest = parse_manifest(raw)
        except FileNotFoundError:
            manifest = {"skills": {}}
        except SandboxError:
            manifest = {"skills": {}}

        # 2) Desired
        enabled = await catalog.list_enabled_for_workspace(workspace_id, org_id=org_id)

        # 3) Diff
        diff = compute_skill_sync_diff(manifest, enabled)
        if diff.is_empty():
            return SyncResult(
                started_at=started,
                finished_at=datetime.now(UTC),
                status="noop",
                manifest=manifest,
                manifest_hash=hash_manifest(manifest),
                skills_count=len(manifest.get("skills", {})),
            )

        # 4) Push + remove via Sandbox.sync_archive
        files: list[tuple[str, bytes]] = []
        if diff.to_push:
            files = await _collect_files_for_push(catalog, diff.to_push)
        files_uploaded = bool(files)
        tarball: bytes | None = None
        tarball_size: int | None = None
        if files_uploaded:
            tarball = await asyncio.to_thread(build_tarball, files)
            tarball_size = len(tarball)

        repush_names = [safe_skill_name(s.name) for s in diff.to_push] if files_uploaded else []
        await sandbox.sync_archive(
            tarball,
            dest=SKILLS_ROOT,
            repush_names=repush_names,
            remove_paths=diff.to_remove,
        )

        # Spec §7: if diff said to push skills but catalog returned no files,
        # do NOT write the manifest (which would lie that the skills are synced).
        # Return failed so the next sync retries.
        desired_push_count = len(diff.to_push)
        if desired_push_count > 0 and not files_uploaded:
            logger.warning(
                "_sync_skills: catalog returned no files for {} to_push skill(s); "
                "skipping manifest write so next sync retries",
                desired_push_count,
            )
            return SyncResult(
                started_at=started,
                finished_at=datetime.now(UTC),
                status="failed",
                error_type="EmptyCollectFiles",
                error_message=f"to_push had {desired_push_count} entries but collect_files returned empty",
            )

        # 5) Manifest last
        new_manifest = build_manifest(enabled)
        blob = json.dumps(new_manifest, ensure_ascii=False).encode("utf-8")
        await sandbox.upload([(MANIFEST_PATH, blob)])

        return SyncResult(
            started_at=started,
            finished_at=datetime.now(UTC),
            status="success",
            n_pushed=len(diff.to_push),
            n_removed=len(diff.to_remove),
            tar_size_bytes=tarball_size,
            manifest=new_manifest,
            manifest_hash=hash_manifest(new_manifest),
            skills_count=len(new_manifest.get("skills", {})),
        )
    except Exception as exc:
        return SyncResult(
            started_at=started,
            finished_at=datetime.now(UTC),
            status="failed",
            error_type=type(exc).__name__,
            error_message=str(exc)[:1024],
        )


class LazySandbox(Sandbox):
    """Sandbox proxy that defers creation until first use.

    Args:
        manager: SandboxManager instance for get_or_create / release.
        scope_type: Polymorphic scope discriminator (``'workspace'`` /
            ``'user'`` / ``'conversation'`` / ``'topic'``).
        scope_id: The corresponding scope id.
        user_id: Audit + egress owner for the underlying sandbox row
            (``None`` when ``scope_type == 'workspace'``).
        org_id: Active org scope for sandbox persistence.
        workspace_id: Active workspace scope for sandbox persistence.
        workdir: Working directory (used for prompt injection before sandbox exists).
    """

    def __init__(
        self,
        *,
        manager: SandboxManager,
        scope_type: str,
        scope_id: str,
        user_id: str | None,
        org_id: str,
        workspace_id: str,
        workdir: str | None = None,
        provider: SandboxProvider | None = None,
        catalog: SkillCatalogService | None = None,
        op_timeout_seconds: int | None = None,
        event_service: UserSandboxSyncEventService | None = None,
        verify_attachment: Callable[[Sandbox], Awaitable[None]] | None = None,
    ) -> None:
        self._manager = manager
        self._verify_attachment = verify_attachment
        self._scope_type = scope_type
        self._scope_id = scope_id
        self._user_id: str | None = user_id
        self._org_id = org_id
        self._workspace_id = workspace_id
        if isinstance(provider, SandboxProvider):
            self._initial_provider: SandboxProvider | None = provider
        else:
            default_prov = getattr(manager, "default_provider", None)
            self._initial_provider = (
                default_prov if isinstance(default_prov, SandboxProvider) else None
            )
        if workdir is not None:
            self._workdir = workdir
        elif self._initial_provider is not None and callable(
            getattr(manager, "resolve_scope_workdir", None)
        ):
            resolved = manager.resolve_scope_workdir(
                provider=self._initial_provider,
                workspace_id=workspace_id,
                scope_type=scope_type,
                scope_id=scope_id,
            )
            self._workdir = (
                resolved if isinstance(resolved, str) else self._initial_provider.default_workdir
            )
        elif self._initial_provider is not None:
            self._workdir = self._initial_provider.default_workdir
        else:
            self._workdir = "/workspace"
        self._catalog = catalog
        # Sizes the in-use lease window passed to ``manager.renew_lease``. None
        # falls back to the manager's default (``sandbox.lease_seconds``).
        self._op_timeout_seconds = op_timeout_seconds
        # How often to refresh last_activity / lease while a command is running.
        # Must stay below both ``sandbox.lease_seconds`` and the run stale
        # threshold so a single long execute cannot look idle.
        self._keepalive_interval_seconds = 30.0
        self._event_service = event_service
        self._sandbox: Sandbox | None = None
        self._user_sandbox_id: str | None = None
        self._lock = asyncio.Lock()
        self._skills_generation = 0
        self._synced_skills_generation: int | None = None
        self._attachment_hydrator: Callable[[Sandbox], Awaitable[None]] | None = None
        self._hydrated_attachments = False
        self._codemode_sync: Callable[[Sandbox], Awaitable[None]] | None = None
        self._codemode_synced = False
        self._sync_lock = asyncio.Lock()  # independent of _lock; serialises _sync_skills

    def set_attachment_hydrator(
        self,
        hydrator: Callable[[Sandbox], Awaitable[None]],
    ) -> None:
        """Register a callback to hydrate attachments when the sandbox starts."""
        self._attachment_hydrator = hydrator
        self._hydrated_attachments = False

    def set_codemode_sync(
        self,
        sync: Callable[[Sandbox], Awaitable[None]],
    ) -> None:
        """Register a callback that uploads the tool stub once the sandbox exists."""
        self._codemode_sync = sync
        self._codemode_synced = False

    # ------------------------------------------------------------------
    # Properties
    # ------------------------------------------------------------------

    @property
    def id(self) -> str:
        if self._sandbox is None:
            return "<not-created>"
        return self._sandbox.id

    @property
    def provider_name(self) -> str:
        if self._sandbox is not None:
            return self._sandbox.provider_name
        if self._initial_provider is not None:
            return self._initial_provider.name
        default_provider = getattr(self._manager, "default_provider", None)
        name = getattr(default_provider, "name", None)
        return name if isinstance(name, str) and name else "opensandbox"

    @property
    def capabilities(self) -> SandboxCapabilities:
        if self._sandbox is not None:
            return self._sandbox.capabilities
        if self._initial_provider is not None:
            return self._initial_provider.capabilities
        default_caps = getattr(self._manager, "default_capabilities", None)
        if isinstance(default_caps, SandboxCapabilities):
            return default_caps
        return SandboxCapabilities(background=True)

    @property
    def workdir(self) -> str:
        if self._sandbox is not None:
            return self._sandbox.workdir
        return self._workdir

    @property
    def initialized(self) -> bool:
        """Whether the underlying sandbox has been created."""
        return self._sandbox is not None

    @property
    def user_sandbox_id(self) -> str | None:
        return self._user_sandbox_id

    @property
    def owner_user_id(self) -> str | None:
        return self._user_id

    async def ensure_created(self) -> None:
        """Create/connect the underlying sandbox so ``user_sandbox_id`` is set."""
        await self._ensure_with_retry()

    # ------------------------------------------------------------------
    # Internal: ensure a live sandbox exists
    # ------------------------------------------------------------------

    async def _ensure(self) -> Sandbox:
        """Return the underlying sandbox, creating it on first call."""
        if self._sandbox is not None:
            return self._sandbox

        async with self._lock:
            # Double-check after acquiring the lock
            if self._sandbox is not None:
                return self._sandbox

            logger.info(
                "Lazy sandbox: creating sandbox for scope {}/{}",
                self._scope_type,
                self._scope_id,
            )
            attachment = await self._manager.get_or_create(
                scope_type=self._scope_type,
                scope_id=self._scope_id,
                user_id=self._user_id,
                org_id=self._org_id,
                workspace_id=self._workspace_id,
            )
            if self._verify_attachment is not None:
                try:
                    await self._verify_attachment(attachment.sandbox)
                except BaseException:
                    await attachment.sandbox.close()
                    raise
            self._sandbox = attachment.sandbox
            self._user_sandbox_id = attachment.user_sandbox_id
            logger.info("Lazy sandbox: ready (id={})", self._sandbox.id)
            return self._sandbox

    async def _ensure_skills_synced(self, sandbox: Sandbox) -> None:
        """Sync skills into sandbox at most once per run.

        Double-check pattern: fast path avoids lock acquisition after first sync.
        Failure does NOT set the flag so the next tool call retries (F4).
        """
        generation = self._skills_generation
        if self._catalog is None or self._synced_skills_generation == generation:
            return
        async with self._sync_lock:
            generation = self._skills_generation
            # Second concurrent call may have already completed the sync.
            if self._synced_skills_generation == generation:
                return
            await self._sync_skills_locked(sandbox, generation)

    async def _ensure_attachments_hydrated(self, sandbox: Sandbox) -> None:
        """Hydrate attachments into the sandbox at most once per sandbox lifecycle."""
        if self._attachment_hydrator is None or self._hydrated_attachments:
            return
        async with self._sync_lock:
            if self._attachment_hydrator is None or self._hydrated_attachments:
                return
            await self._attachment_hydrator(sandbox)
            self._hydrated_attachments = True

    async def _ensure_codemode_synced(self, sandbox: Sandbox) -> None:
        """Upload the tool stub at most once per sandbox. Failure retries next call."""
        if self._codemode_sync is None or self._codemode_synced:
            return
        async with self._sync_lock:
            if self._codemode_sync is None or self._codemode_synced:
                return
            try:
                await self._codemode_sync(sandbox)
            except Exception:
                # The stub is advisory. A render or upload failure must not
                # fail the user's command; leave the flag clear so the next
                # call retries. sync_tools_stub documents this contract.
                logger.warning(
                    "codemode stub upload failed; command continues without it",
                    exc_info=True,
                )
                return
            self._codemode_synced = True

    async def _sync_on_ready(self, sandbox: Sandbox) -> None:
        await self._ensure_skills_synced(sandbox)
        await self._ensure_attachments_hydrated(sandbox)
        await self._ensure_codemode_synced(sandbox)

    async def _sync_skills_locked(self, sandbox: Sandbox, generation: int) -> None:
        """Run one sync while the caller holds ``_sync_lock``."""
        assert self._catalog is not None
        user_sandbox_id = self._user_sandbox_id
        result = await _sync_skills(
            catalog=self._catalog,
            workspace_id=self._workspace_id,
            org_id=self._org_id,
            sandbox=sandbox,
        )
        # Hot path: nothing changed → no event, no snapshot bump
        if result.status == "noop":
            if self._skills_generation == generation:
                self._synced_skills_generation = generation
            return
        # Cold / delta / failed → emit event (best-effort)
        if self._event_service is not None and user_sandbox_id is not None:
            try:
                await self._event_service.record(
                    user_sandbox_id=user_sandbox_id,
                    org_id=self._org_id,
                    workspace_id=self._workspace_id,
                    result=result,
                )
            except Exception:
                logger.exception(
                    "Failed to record sync event for ws {}; continuing",
                    self._workspace_id,
                )
        if result.status == "success" and self._skills_generation == generation:
            self._synced_skills_generation = generation
        # Failed or superseded syncs leave the current generation unsynced.

    def _invalidate_skills_sync(self) -> int:
        """Advance the generation so an older sync cannot mark current state ready."""
        self._skills_generation += 1
        self._synced_skills_generation = None
        return self._skills_generation

    def _clear_cached_sandbox_locked(self) -> None:
        """Drop the cached sandbox handle and sync state while holding ``_lock``."""
        self._sandbox = None
        self._invalidate_skills_sync()
        self._hydrated_attachments = False
        self._codemode_synced = False
        self._user_sandbox_id = None

    async def invalidate(self) -> None:
        """Clear the cached sandbox handle so the next access re-ensures via manager."""
        async with self._lock:
            self._clear_cached_sandbox_locked()

    async def refresh_skills(self) -> None:
        """Refresh an existing sandbox after the enabled skill set changes.

        Keep sandbox creation lazy. If this run has not used the sandbox yet,
        its first filesystem operation will perform the normal initial sync.
        """
        if self._catalog is None:
            return
        async with self._sync_lock:
            generation = self._invalidate_skills_sync()
            if self._sandbox is None:
                return
            await self._sync_skills_locked(self._sandbox, generation)

    async def _ensure_with_retry(self) -> Sandbox:
        """Ensure sandbox, retrying once if the existing one is broken."""
        try:
            sandbox = await self._ensure()
        except Exception:
            # First attempt failed — reset and try creating a fresh one
            async with self._lock:
                self._clear_cached_sandbox_locked()
            logger.warning(
                "Lazy sandbox: first attempt failed for scope {}/{}, retrying",
                self._scope_type,
                self._scope_id,
            )
            sandbox = await self._ensure()

        await self._sync_on_ready(sandbox)

        # Refresh last_activity so cleanup_expired won't kill an in-use
        # sandbox mid-turn. Throttled inside the manager.
        try:
            await self._manager.touch(
                sandbox.id,
                org_id=self._org_id,
                workspace_id=self._workspace_id,
            )
        except Exception:
            logger.exception("Lazy sandbox: touch failed (non-fatal)")

        # Renew the in-use lease so the idle-pause reaper skips this sandbox
        # while a tool call is in flight. Window is the default lease
        # (``sandbox.lease_seconds``, 300s) unless the caller set
        # ``op_timeout_seconds`` at construction — never the command timeout.
        try:
            await self._manager.renew_lease(
                sandbox.id,
                org_id=self._org_id,
                workspace_id=self._workspace_id,
                lease_seconds=self._op_timeout_seconds,
            )
        except Exception:
            logger.exception("Lazy sandbox: lease renew failed (non-fatal)")
        return sandbox

    # ------------------------------------------------------------------
    # Sandbox interface
    # ------------------------------------------------------------------

    def set_run_env(self, env: dict[str, str]) -> None:
        """Forward to the underlying backend if it has been resolved already.

        Called by SandboxManager after get_or_create returns; at that point the
        backend is always resolved (manager creates it before returning).  If for
        any reason the backend is not yet resolved, the env is silently dropped —
        the manager will set it again on the next get_or_create call.
        """
        if self._sandbox is not None:
            self._sandbox.set_run_env(env)

    def supports_pause(self) -> bool:
        return self._sandbox.supports_pause() if self._sandbox is not None else False

    async def _run_with_keepalive(self, awaitable: Awaitable[T]) -> T:
        """Keep last_activity and the in-use lease fresh while ``awaitable`` runs.

        Each beat extends the default lease window (300s), not the command
        timeout. A 10s install must not pin the sandbox as in-use for 600s.
        """

        async def _beat() -> None:
            while True:
                await asyncio.sleep(self._keepalive_interval_seconds)
                if self._sandbox is None:
                    continue
                try:
                    await self._manager.touch(
                        self._sandbox.id,
                        org_id=self._org_id,
                        workspace_id=self._workspace_id,
                    )
                except Exception:
                    logger.exception("Lazy sandbox: keepalive touch failed (non-fatal)")
                try:
                    await self._manager.renew_lease(
                        self._sandbox.id,
                        org_id=self._org_id,
                        workspace_id=self._workspace_id,
                        lease_seconds=self._op_timeout_seconds,
                    )
                except Exception:
                    logger.exception("Lazy sandbox: keepalive lease failed (non-fatal)")

        task = asyncio.create_task(_beat())
        try:
            return await awaitable
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    async def execute(
        self,
        command: str,
        *,
        timeout: int | None = None,
        envs: dict[str, str] | None = None,
        as_root: bool = False,
        on_chunk: Callable[[str], None] | None = None,
    ) -> ExecuteResult:
        sandbox = await self._ensure_with_retry()
        try:
            return await self._run_with_keepalive(
                sandbox.execute(
                    command,
                    timeout=timeout,
                    envs=envs,
                    as_root=as_root,
                    on_chunk=on_chunk,
                ),
            )
        except Exception:
            # Sandbox may have died — invalidate and retry once
            async with self._lock:
                self._clear_cached_sandbox_locked()
            logger.warning("Lazy sandbox: execute failed, recreating sandbox")
            sandbox = await self._ensure()
            await self._sync_on_ready(sandbox)
            return await self._run_with_keepalive(
                sandbox.execute(
                    command,
                    timeout=timeout,
                    envs=envs,
                    as_root=as_root,
                    on_chunk=on_chunk,
                ),
            )

    def supports_background(self) -> bool:
        return self.capabilities.background

    async def run_with_backend(self, operation: Callable[[Sandbox], Awaitable[T]]) -> T:
        sandbox = await self._ensure_with_retry()
        try:
            return await self._run_with_keepalive(operation(sandbox))
        except SandboxInstanceGoneError:
            async with self._lock:
                if self._sandbox is sandbox:
                    self._clear_cached_sandbox_locked()
            raise

    async def observe(self, handle: ProcessHandle) -> ProcessSnapshot:
        sandbox = await self._ensure_with_retry()
        return await sandbox.observe(handle)

    async def start(
        self,
        command: str,
        *,
        timeout: int | None = None,
        provider_timeout: bool = False,
        envs: dict[str, str] | None = None,
        as_root: bool = False,
        on_chunk: Callable[[str], None] | None = None,
        on_started: Callable[[str], Awaitable[None] | None] | None = None,
    ) -> ProcessHandle:
        sandbox = await self._ensure_with_retry()
        return await sandbox.start(
            command,
            timeout=timeout,
            provider_timeout=provider_timeout,
            envs=envs,
            as_root=as_root,
            on_chunk=on_chunk,
            on_started=on_started,
        )

    async def poll(self, handle: ProcessHandle) -> ProcessSnapshot:
        sandbox = await self._ensure_with_retry()
        return await sandbox.poll(handle)

    async def acknowledge_output(self, handle: ProcessHandle, cursor: str) -> None:
        sandbox = await self._ensure_with_retry()
        await sandbox.acknowledge_output(handle, cursor)

    async def kill(self, handle: ProcessHandle) -> None:
        sandbox = await self._ensure_with_retry()
        await sandbox.kill(handle)

    async def upload(self, files: list[tuple[str, bytes]]) -> None:
        sandbox = await self._ensure_with_retry()
        try:
            await sandbox.upload(files)
        except Exception:
            async with self._lock:
                self._clear_cached_sandbox_locked()
            logger.warning("Lazy sandbox: upload failed, recreating sandbox")
            sandbox = await self._ensure()
            await self._sync_on_ready(sandbox)
            await sandbox.upload(files)

    async def download(self, paths: list[str]) -> list[tuple[str, bytes]]:
        sandbox = await self._ensure_with_retry()
        # A download failure is almost always a missing / unreadable path (e.g.
        # the agent guessed a wrong skill-file path), NOT a dead sandbox.
        # Recreating the sandbox here would wipe /workspace AND still not
        # produce the file (a fresh sandbox can't hold work it never ran), so
        # the recreate is pure data loss. Surface the error to the caller
        # instead — the read tool turns it into a corrigible error the
        # agent can act on. A genuinely dead sandbox is detected and recreated
        # by the next execute/upload call.
        return await sandbox.download(paths)

    async def list_dir(self, path: str) -> list[FileEntry]:
        sandbox = await self._ensure_with_retry()
        return await sandbox.list_dir(path)

    async def stat_file(self, path: str) -> FileEntry:
        sandbox = await self._ensure_with_retry()
        return await sandbox.stat_file(path)

    async def read_text(self, path: str, *, max_bytes: int | None = None) -> str:
        sandbox = await self._ensure_with_retry()
        return await sandbox.read_text(path, max_bytes=max_bytes)

    def stream_file(self, path: str) -> AbstractAsyncContextManager[AsyncIterator[bytes]]:
        @asynccontextmanager
        async def _stream() -> AsyncIterator[AsyncIterator[bytes]]:
            sandbox = await self._ensure_with_retry()
            async with sandbox.stream_file(path) as chunks:
                yield chunks

        return _stream()

    def stream_file_range(
        self,
        path: str,
        *,
        offset: int = 0,
        length: int | None = None,
    ) -> AbstractAsyncContextManager[AsyncIterator[bytes]]:
        @asynccontextmanager
        async def _stream() -> AsyncIterator[AsyncIterator[bytes]]:
            sandbox = await self._ensure_with_retry()
            async with sandbox.stream_file_range(path, offset=offset, length=length) as chunks:
                yield chunks

        return _stream()

    async def close(self) -> None:
        if self._sandbox is not None:
            await self._sandbox.close()
