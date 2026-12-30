"""SandboxManager — manages sandbox lifecycle per user.

Core responsibilities:
- Get or create a sandbox for a user (reuse existing running sandbox)
- Health-check existing sandboxes before reuse
- Build user-specific PVC volumes
- Clean up expired sandboxes in the background

Note: skill sync no longer happens here. After M3 it is handled by
``LazySandbox._ensure()`` via the SkillCatalogService — only the skills
that are enabled for the request's workspace get pushed, and they get
versioned paths under ``/workspace/.skills/<name>/<version>/`` (see
``cubeplex.skills.sandbox_paths.sandbox_skill_dir`` — a ``:`` in the canonical
name is normalised to ``__`` so the path is filesystem-safe). Files live
under the workspace PVC so they survive pause/resume and kill+recreate.
"""

import asyncio
import hashlib
import inspect
import re
import time
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from loguru import logger
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col

from cubeplex.config import config
from cubeplex.credentials.encryption import EncryptionBackend
from cubeplex.models import EgressRef
from cubeplex.models.background_task import BackgroundTask, TaskStopReason
from cubeplex.models.sandbox_command import SandboxCommand
from cubeplex.models.user_sandbox import UserSandbox
from cubeplex.repositories.credential import CredentialRepository
from cubeplex.repositories.egress_ref import EgressRefRepository
from cubeplex.repositories.sandbox_env import SandboxEnvRepository
from cubeplex.repositories.sandbox_policy import SandboxPolicyRepository
from cubeplex.repositories.user_sandbox import (
    SandboxCleanupRequestedError,
    UserSandboxRepository,
)
from cubeplex.sandbox.base import (
    Sandbox,
    SandboxCapabilities,
    SandboxCapabilityUnsupportedError,
    SandboxConflictError,
    SandboxError,
    SandboxInstanceGoneError,
    SandboxNotFoundError,
    closing_sandbox,
)
from cubeplex.sandbox.provider import (
    ProviderInstanceState,
    RunIdentity,
    SandboxCreateSpec,
    SandboxProvider,
    resolve_default_image,
)
from cubeplex.sandbox.registry import (
    ProviderRegistry,
    UnknownSandboxProviderError,
    get_provider_registry,
)
from cubeplex.sandbox.scope import (
    ResolvedSandboxTarget,
    WorkspaceSandboxMode,
    get_workspace_sandbox_mode,
)
from cubeplex.sandbox_env.injector import InjectionResult, SandboxEnvInjector
from cubeplex.sandbox_policy.rules import SandboxNetworkPolicy, build_network_policy
from cubeplex.services.background_tasks import BackgroundTaskService
from cubeplex.services.credential import CredentialService
from cubeplex.services.sandbox_env import SANDBOX_ENV_KIND, ResolvedEnv, SandboxEnvResolver
from cubeplex.services.sandbox_policy import EffectivePolicy, SandboxPolicyResolver

# ---------------------------------------------------------------------------
# PVC naming — shared between SandboxManager and the one-time PVC migrator
# (`backend/cubeplex/scripts/dev/migrate_user_pvcs.py`). Keeping the helpers
# here is the single source of truth so an operator wiring up the migrator
# can't accidentally drift from the actual claim names the manager mounts.
# ---------------------------------------------------------------------------

# k8s PVC names are bounded at 63 chars; we reserve room for the prefix + the
# separating hyphen.
_PVC_NAME_MAX_LEN = 63


def _sanitize_pvc_suffix(raw: str, prefix: str) -> str:
    """Make ``raw`` safe to embed in a PVC claim name under ``prefix``.

    - lowercases + replaces any run of non-`[a-z0-9-]` with a single hyphen
      and strips leading/trailing hyphens, matching k8s name rules.
    - falls back to a sha256-derived 16-char hex when the cleaned string is
      empty or would exceed the 63-char PVC budget once the prefix is added.
    """
    sanitized = re.sub(r"[^a-z0-9-]+", "-", raw.lower()).strip("-")
    max_suffix_len = _PVC_NAME_MAX_LEN - len(prefix) - 1
    if not sanitized or len(sanitized) > max_suffix_len:
        sanitized = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
    return sanitized


def build_user_pvc_name(prefix: str, workspace_id: str, user_id: str) -> str:
    """The CURRENT (post-#144) PVC claim name for a sandbox.

    Shape: ``<prefix>-<sanitize(f"ws-{ws}-user-{user}")>``. Used by both
    ``SandboxManager._build_user_volume`` and the migrator's plan builder so
    the operator never has to mirror the rule by hand.
    """
    raw = f"ws-{workspace_id}-user-{user_id}"
    return f"{prefix}-{_sanitize_pvc_suffix(raw, prefix)}"


def build_sandbox_pvc_name(prefix: str, workspace_id: str, scope_type: str, scope_id: str) -> str:
    """PVC claim name for one UserSandbox entity. user-scope keeps the
    legacy (workspace_id, user_id) shape so existing PVCs keep mounting
    (authorized backwards-compat carve-out, spec §4.8); topic/conversation
    scope get their own PVC, fixing the cross-scope storage leak."""
    if scope_type == "user":
        return build_user_pvc_name(prefix, workspace_id, scope_id)
    raw = f"ws-{workspace_id}-{scope_type}-{scope_id}"
    return f"{prefix}-{_sanitize_pvc_suffix(raw, prefix)}"


def build_legacy_user_pvc_name(prefix: str, user_id: str) -> str:
    """The PRE-#144 PVC claim name (workspace-blind).

    Shape: ``<prefix>-<sanitize(user_id)>``. The migrator scans for PVCs of
    this shape and proposes renaming each to ``build_user_pvc_name(...)``.
    """
    return f"{prefix}-{_sanitize_pvc_suffix(user_id, prefix)}"


@dataclass(frozen=True)
class SandboxAttachment:
    """Bundles the live Sandbox handle with the persistent row it backs.

    Returned by SandboxManager.get_or_create so callers (LazySandbox) can
    record sync events without re-resolving the UserSandbox row by scope.
    """

    sandbox: Sandbox
    user_sandbox_id: str


_RESET_ROOTFS_CONFLICT_STATES = frozenset({"provisioning", "pausing", "resuming", "kill_pending"})


@dataclass(frozen=True, slots=True)
class SandboxResetRootfsResult:
    """Outcome of a capability-gated RootFS reset."""

    user_sandbox_id: str
    sandbox_id: str


# (env_var_id, env_name, is_secret, value-if-plain) per entry — see _egress_signature.
EgressSignature = tuple[tuple[str, str, bool, str | None], ...]


@dataclass(frozen=True)
class _EgressGeneration:
    """One process's minted placeholders for a sandbox, kept so re-attaching can
    renew them instead of minting a new generation every time.

    ``signature`` is what the placeholders were minted for; when it still matches
    the freshly resolved env there is nothing to re-mint.
    """

    signature: EgressSignature
    env: dict[str, str]
    ref_hashes: tuple[str, ...]
    stored_at: datetime


def _egress_signature(resolved: list[ResolvedEnv]) -> EgressSignature:
    """What a generation is valid for.

    Secrets contribute no value: the placeholder stands in for whatever the
    credential currently holds, and the exchange reads that live, so rotating a
    secret must NOT force a new generation. Plain entries carry their value into
    the sandbox directly, so a change there does.
    """
    return tuple(
        sorted((r.id, r.env_name, r.is_secret, None if r.is_secret else r.value) for r in resolved)
    )


class SandboxManager:
    """Manages sandbox lifecycle per scope using registered ``SandboxProvider``s."""

    def __init__(
        self,
        session_factory: async_sessionmaker[AsyncSession],
        encryption_backend: EncryptionBackend,
        registry: ProviderRegistry | None = None,
    ) -> None:
        self._session_factory = session_factory
        self._encryption_backend = encryption_backend
        self._registry: ProviderRegistry = (
            registry if registry is not None else get_provider_registry()
        )

        self._request_timeout: int = config.get("sandbox.request_timeout", 1860)
        # Longer create budget: providers may wait for image pull / pod boot.
        self._create_timeout: int = config.get("sandbox.create_timeout", 300)
        self._ttl: int = config.get("sandbox.ttl", 600)
        self._touch_interval: int = config.get("sandbox.touch_interval", 60)
        self._touchable_statuses: tuple[str, ...] = ("running", "paused")
        self._ready_timeout: int = config.get("sandbox.ready_timeout", 60)

        # Agent shell identity; None keeps provider/container default.
        raw_uid = config.get("sandbox.run_uid", 1000)
        raw_gid = config.get("sandbox.run_gid", 1000)
        raw_user = config.get("sandbox.run_user", "cubeplex")
        self._run_uid: int | None = int(raw_uid) if raw_uid is not None else None
        self._run_gid: int | None = int(raw_gid) if raw_gid is not None else None
        self._run_user: str | None = str(raw_user) if raw_user else None

        # Resource config
        self._resource_cpu: str = config.get("sandbox.resource.cpu", "100m")
        self._resource_memory: str = config.get("sandbox.resource.memory", "100Mi")

        # Volume config
        self._volume_enabled: bool = config.get("sandbox.volume.enabled", True)
        self._volume_mount_path: str = config.get("sandbox.volume.mount_path", "/workspace")
        self._volume_pvc_prefix: str = config.get("sandbox.volume.pvc_prefix", "cubeplex-user")

        # Egress injection: empty disables secret proxy exchange.
        self._exchange_host: str = config.get("sandbox.egress_exchange_host", "")

        # Pause/resume knobs
        self._pause_on_idle: bool = config.get("sandbox.pause_on_idle", True)
        self._idle_ttl_seconds: int = config.get("sandbox.idle_ttl_seconds", 30 * 60)
        self._paused_ttl_seconds: int = config.get("sandbox.paused_ttl_seconds", 0)
        self._resume_timeout: int = config.get("sandbox.resume_timeout", 30)
        self._lease_seconds: int = config.get("sandbox.lease_seconds", 5 * 60)
        self._pause_attempt_grace_seconds: int = config.get(
            "sandbox.pause_attempt_grace_seconds", 3 * self._idle_ttl_seconds
        )

        # Reserve-row race polling: wait at least as long as the winner's
        # create + ready budget so cold starts do not time out race losers early.
        default_reserve_wait = float(self._create_timeout + self._ready_timeout)
        self._reserve_wait_timeout: float = float(
            config.get("sandbox.reserve_wait_timeout", default_reserve_wait)
        )
        self._reserve_poll_interval: float = config.get("sandbox.reserve_poll_interval", 0.5)

        self._touch_cache: dict[str, datetime] = {}
        self._egress_generations: dict[str, _EgressGeneration] = {}
        self._lifecycle_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = (
            weakref.WeakValueDictionary()
        )

    @property
    def registry(self) -> ProviderRegistry:
        return self._registry

    @property
    def default_provider(self) -> SandboxProvider:
        return self._registry.default()

    @property
    def default_capabilities(self) -> SandboxCapabilities:
        return self._registry.default().capabilities

    def _provider_for_record(self, record: UserSandbox | None) -> SandboxProvider:
        raw_name = getattr(record, "provider", None) if record is not None else None
        name = raw_name if isinstance(raw_name, str) and raw_name else None
        return self._registry.get(name)

    def scope_volume_key(
        self,
        *,
        provider: SandboxProvider,
        workspace_id: str,
        scope_type: str,
        scope_id: str,
    ) -> str | None:
        """Return the persistent volume key for *scope*, or ``None`` if disabled."""
        if self._volume_enabled and provider.capabilities.persistent_volume:
            return self._build_user_volume_key(workspace_id, scope_type, scope_id)
        return None

    def resolve_scope_workdir(
        self,
        *,
        provider: SandboxProvider,
        workspace_id: str,
        scope_type: str,
        scope_id: str,
    ) -> str:
        """Return the deterministic working directory for *scope* on *provider*."""
        volume_key = self.scope_volume_key(
            provider=provider,
            workspace_id=workspace_id,
            scope_type=scope_type,
            scope_id=scope_id,
        )
        return provider.resolve_workdir(volume_key=volume_key)

    async def resolve_scope_runtime(
        self,
        *,
        org_id: str,
        workspace_id: str,
        scope_type: str,
        scope_id: str,
    ) -> tuple[SandboxProvider, str]:
        """Resolve effective ``(provider, workdir)`` for a scope before first execution."""
        provider = self.default_provider
        async with self._session_factory() as session:
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            row = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
            if row is not None and row.status not in ("terminated", "failed"):
                with suppress(UnknownSandboxProviderError):
                    provider = self._provider_for_record(row)
        workdir = self.resolve_scope_workdir(
            provider=provider,
            workspace_id=workspace_id,
            scope_type=scope_type,
            scope_id=scope_id,
        )
        return provider, workdir

    async def resolve_run_sandbox_runtime(
        self,
        *,
        org_id: str,
        workspace_id: str,
        resolve_target: Callable[[WorkspaceSandboxMode], ResolvedSandboxTarget],
    ) -> tuple[ResolvedSandboxTarget, SandboxProvider, str]:
        """Resolve ``(target, provider, workdir)`` in one ``_session_factory`` round-trip."""
        provider = self.default_provider
        async with self._session_factory() as session:
            ws_mode = await get_workspace_sandbox_mode(session, workspace_id)
            target = resolve_target(ws_mode)
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            row = await repo.get_active_by_scope(
                scope_type=target.scope_type, scope_id=target.scope_id
            )
            if row is not None and row.status not in ("terminated", "failed"):
                with suppress(UnknownSandboxProviderError):
                    provider = self._provider_for_record(row)
        workdir = self.resolve_scope_workdir(
            provider=provider,
            workspace_id=workspace_id,
            scope_type=target.scope_type,
            scope_id=target.scope_id,
        )
        return target, provider, workdir

    def _run_identity(self) -> RunIdentity:
        return RunIdentity(user=self._run_user, uid=self._run_uid, gid=self._run_gid)

    async def _decrypt_env_values(
        self,
        session: AsyncSession,
        *,
        org_id: str,
        resolved: list[ResolvedEnv],
    ) -> None:
        """Decrypt credential values for non-secret (env value) entries in-place."""
        non_secret = [r for r in resolved if not r.is_secret and r.credential_id is not None]
        if not non_secret:
            return
        cred_svc = CredentialService(
            CredentialRepository(session, org_id=org_id),
            self._encryption_backend,
            org_id=org_id,
            actor_user_id=None,
        )
        for r in non_secret:
            assert r.credential_id is not None  # guaranteed by the filter above
            r.value = await cred_svc.get_decrypted(
                credential_id=r.credential_id,
                requesting_kind=SANDBOX_ENV_KIND,
            )

    @asynccontextmanager
    async def connect_command_instance(
        self, *, command_id: str, org_id: str, workspace_id: str
    ) -> AsyncIterator[Sandbox]:
        """Attach only to the immutable instance recorded for a managed task."""
        async with self._session_factory() as session:
            row = (
                await session.execute(
                    select(SandboxCommand, col(UserSandbox.sandbox_id))
                    .join(BackgroundTask, col(BackgroundTask.id) == col(SandboxCommand.task_id))
                    .join(UserSandbox, col(UserSandbox.id) == col(SandboxCommand.user_sandbox_id))
                    .where(
                        col(SandboxCommand.id) == command_id,
                        col(SandboxCommand.org_id) == org_id,
                        col(SandboxCommand.workspace_id) == workspace_id,
                        col(BackgroundTask.org_id) == org_id,
                        col(BackgroundTask.workspace_id) == workspace_id,
                        col(UserSandbox.org_id) == org_id,
                        col(UserSandbox.workspace_id) == workspace_id,
                    )
                )
            ).one_or_none()
            if row is None:
                raise LookupError("command not found")
            command, current_sandbox_id = row
            instance_id, provider_name = command.sandbox_instance_id, command.provider
        if not instance_id:
            raise SandboxError("original command instance is unknown")
        try:
            provider = self._registry.get(provider_name)
        except UnknownSandboxProviderError as exc:
            raise SandboxError(str(exc)) from exc
        if not provider.capabilities.reconnect:
            raise SandboxError(f"{provider.name} does not support cross-worker process reconnect")

        backend: Sandbox | None = None
        try:
            async with asyncio.timeout(10):
                state = await provider.inspect_state(instance_id)
                superseded = current_sandbox_id != instance_id
                if (
                    state is None
                    or state in (ProviderInstanceState.FAILED, ProviderInstanceState.TERMINATED)
                    or (
                        state == ProviderInstanceState.PAUSED
                        and self._supports_pause_restart(provider)
                    )
                    or (superseded and state != ProviderInstanceState.RUNNING)
                ):
                    raise SandboxInstanceGoneError(instance_id)
                if state != ProviderInstanceState.RUNNING:
                    raise SandboxError(f"original sandbox instance is {state.value}")
            async with asyncio.timeout(10):
                backend = await provider.connect_observer(instance_id, timeout_seconds=10)
            if backend.id != instance_id:
                raise SandboxError("provider attached a different sandbox instance")
            yield backend
        except SandboxError:
            raise
        except TimeoutError as exc:
            raise SandboxError(f"could not observe original sandbox instance: {exc}") from exc
        finally:
            if backend is not None:
                try:
                    async with asyncio.timeout(5):
                        await backend.close()
                except Exception:
                    logger.warning("failed to close command observer for {}", instance_id)

    async def _renew_provider_ttl(
        self,
        sandbox_id: str,
        *,
        provider: SandboxProvider | None = None,
    ) -> None:
        """Best-effort extend the provider-side expiration. Non-fatal on failure."""
        target_provider = provider or self.default_provider
        try:
            await target_provider.renew_ttl(sandbox_id, self._ttl)
        except Exception:
            logger.debug("Provider-side renew failed for {} (non-fatal)", sandbox_id)

    def _build_user_volume_key(
        self,
        workspace_id: str,
        scope_type: str,
        scope_id: str,
    ) -> str:
        """Build the provider-neutral persistent volume key for a scope."""
        return build_sandbox_pvc_name(self._volume_pvc_prefix, workspace_id, scope_type, scope_id)

    async def _resolve_active_env(
        self,
        session: AsyncSession,
        *,
        provider: SandboxProvider,
        org_id: str,
        workspace_id: str,
        user_id: str | None,
        scope_type: str | None = None,
    ) -> tuple[list[ResolvedEnv], EgressSignature, bool]:
        """Resolve env entries, decrypt plains, and drop secrets if unproxied."""
        effective_user_id = None if scope_type == "workspace" or user_id is None else user_id
        resolver = SandboxEnvResolver(SandboxEnvRepository(session, org_id=org_id))
        resolved = await resolver.resolve(workspace_id=workspace_id, user_id=effective_user_id)
        await self._decrypt_env_values(session, org_id=org_id, resolved=resolved)

        can_proxy_secrets = bool(self._exchange_host) and provider.capabilities.egress_proxy
        if can_proxy_secrets:
            active_resolved = resolved
        else:
            active_resolved = [r for r in resolved if not r.is_secret]
            skipped_secrets = len(resolved) - len(active_resolved)
            if skipped_secrets:
                reason = (
                    f"provider {provider.name!r} does not support egress_proxy"
                    if not provider.capabilities.egress_proxy
                    else "sandbox.egress_exchange_host is not configured"
                )
                logger.warning(
                    "Skipping {} secret sandbox env var(s) on attach ({})",
                    skipped_secrets,
                    reason,
                )
        return active_resolved, _egress_signature(active_resolved), can_proxy_secrets

    async def _apply_egress(
        self,
        session: AsyncSession,
        backend: Sandbox,
        *,
        provider: SandboxProvider,
        org_id: str,
        workspace_id: str,
        user_id: str | None,
        sandbox_id: str,
        scope_type: str | None = None,
        injection: InjectionResult | None = None,
        signature: EgressSignature | None = None,
    ) -> None:
        """Resolve vault secrets/plain env, set run env, and persist EgressRefs."""
        effective_user_id = None if scope_type == "workspace" or user_id is None else user_id
        ref_repo = EgressRefRepository(session)
        expires_at = datetime.now(UTC) + timedelta(seconds=self._ttl)

        if injection is None:
            active_resolved, signature, can_proxy_secrets = await self._resolve_active_env(
                session,
                provider=provider,
                org_id=org_id,
                workspace_id=workspace_id,
                user_id=effective_user_id,
                scope_type=scope_type,
            )

            cached = self._egress_generations.get(sandbox_id)
            if cached is not None and cached.signature == signature:
                renewed = await ref_repo.extend_for_hashes(cached.ref_hashes, expires_at)
                if renewed == len(cached.ref_hashes):
                    backend.set_run_env(cached.env)
                    return
                self._egress_generations.pop(sandbox_id, None)

            injection = SandboxEnvInjector(
                exchange_host=self._exchange_host if can_proxy_secrets else ""
            ).build(active_resolved)

        backend.set_run_env(injection.env)

        for b in injection.bindings:
            await ref_repo.add(
                EgressRef(
                    ref_hash=b["ref_hash"],
                    sandbox_id=sandbox_id,
                    org_id=org_id,
                    workspace_id=workspace_id,
                    user_id=effective_user_id,
                    run_id=None,
                    bindings=[b],
                    expires_at=expires_at,
                )
            )

        if signature is not None:
            self._prune_egress_generations()
            self._egress_generations[sandbox_id] = _EgressGeneration(
                signature=signature,
                env=dict(injection.env),
                ref_hashes=tuple(b["ref_hash"] for b in injection.bindings),
                stored_at=datetime.now(UTC),
            )

    def _prune_egress_generations(self) -> None:
        """Drop memo entries older than the ref TTL.

        Teardown evicts, but only in the process that ran it: another worker's
        cleanup leaves this process holding an entry for a sandbox it will never
        attach to again, so eviction alone does not bound the dict. An entry is
        worthless once its rows would have expired anyway, which makes age the
        natural bound — what survives is the sandboxes this process attached to
        within one TTL window.
        """
        cutoff = datetime.now(UTC) - timedelta(seconds=self._ttl)
        stale = [k for k, v in self._egress_generations.items() if v.stored_at < cutoff]
        for key in stale:
            del self._egress_generations[key]

    async def _revoke_egress(self, session: AsyncSession, sandbox_id: str) -> None:
        """Revoke a sandbox's refs and forget the generation this process minted.

        Paired so a teardown can't leave the memo pointing at revoked rows. The
        cache-hit path re-checks anyway, but dropping the entry here is what keeps
        the dict from growing with every sandbox this process ever saw.
        """
        await EgressRefRepository(session).revoke_for_sandbox(sandbox_id)
        self._egress_generations.pop(sandbox_id, None)

    async def resolve_command_rules(self, org_id: str) -> list[dict[str, Any]]:
        """Return the org's effective ``command_rules`` for middleware enforcement."""
        async with self._session_factory() as session:
            policy = await SandboxPolicyResolver(
                SandboxPolicyRepository(session, org_id=org_id),
                default_image=resolve_default_image(self.default_provider),
            ).resolve()
        return list(policy.command_rules)

    async def _resolve_policy(
        self,
        session: AsyncSession,
        *,
        org_id: str,
        provider: SandboxProvider,
    ) -> EffectivePolicy:
        return await SandboxPolicyResolver(
            SandboxPolicyRepository(session, org_id=org_id),
            default_image=resolve_default_image(provider),
        ).resolve()

    async def get_or_create(
        self,
        *,
        scope_type: str,
        scope_id: str,
        user_id: str | None,
        org_id: str,
        workspace_id: str,
        before_reserve: Callable[[AsyncSession], Awaitable[str | None]] | None = None,
    ) -> SandboxAttachment:
        """Get the active sandbox for this scope, or create/revive one."""
        effective_user_id: str | None = None if scope_type == "workspace" else user_id

        async def provisioning_policy(
            session: AsyncSession, provider: SandboxProvider
        ) -> EffectivePolicy:
            policy = await self._resolve_policy(session, org_id=org_id, provider=provider)
            template = await before_reserve(session) if before_reserve else None
            if (
                provider.name == "cubepod"
                and scope_type == "conversation"
                and re.fullmatch(r"p-[0-9a-f]{18}", scope_id)
            ):
                from cubeplex.services.creation_template import project_policy

                return await project_policy(
                    session,
                    policy,
                    provider,
                    scope_id,
                    org_id,
                    workspace_id,
                    effective_user_id,
                    fresh=before_reserve is not None,
                    template=template,
                )
            return policy

        async with self._session_factory() as session:
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            record = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)

            # Creation preparation has a unique scope per attempt. Never
            # reconnect, revive or join a winner outside the reservation guard.
            if before_reserve is not None and record is not None:
                raise SandboxError("Fresh reservation required")

            if record and record.status in ("pausing", "resuming"):
                try:
                    await self.reconcile_transients(claim_timeout=0)
                except Exception as exc:
                    logger.warning("Inline reconcile during get_or_create failed: {}", exc)
                record = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)

            if record and record.status in ("pausing", "resuming"):
                stable = await self._await_stable_status(
                    record.id, org_id=org_id, workspace_id=workspace_id
                )
                record = stable

            if record and record.status == "paused":
                resumed = await self._resume_record(
                    session,
                    repo,
                    record,
                    org_id=org_id,
                    workspace_id=workspace_id,
                    user_id=effective_user_id,
                )
                if resumed is not None:
                    return SandboxAttachment(sandbox=resumed, user_sandbox_id=record.id)
                async with self._session_factory() as recheck_session:
                    recheck_repo = UserSandboxRepository(
                        recheck_session, org_id=org_id, workspace_id=workspace_id
                    )
                    record = await recheck_repo.get_active_by_scope(
                        scope_type=scope_type, scope_id=scope_id
                    )

            # --- Branch on record status (every branch returns or raises) ---

            if record is None:
                provider = self.default_provider
                try:
                    policy = await provisioning_policy(session, provider)
                    reserved = await repo.reserve(
                        user_id=effective_user_id,
                        image=policy.default_image,
                        ttl_seconds=self._ttl,
                        paused_ttl_seconds=self._paused_ttl_seconds,
                        scope_type=scope_type,
                        scope_id=scope_id,
                        provider=provider.name,
                    )
                except IntegrityError as exc:
                    await session.rollback()
                    if before_reserve is not None:
                        raise SandboxError("Fresh reservation lost") from exc
                    winner = await self._await_provisioning_winner(repo, scope_type, scope_id)
                    if winner is not None and winner.status == "running":
                        backend = await self._connect_existing(
                            session,
                            repo,
                            winner,
                            provider=self._provider_for_record(winner),
                            user_id=effective_user_id,
                        )
                        return SandboxAttachment(sandbox=backend, user_sandbox_id=winner.id)
                    raise SandboxError(
                        f"provisioning race lost for scope {scope_type}/{scope_id}"
                    ) from exc
                backend = await self._provision_new_container(
                    session,
                    reserved,
                    provider=provider,
                    policy=policy,
                    user_id=effective_user_id,
                )
                return SandboxAttachment(sandbox=backend, user_sandbox_id=reserved.id)

            if record.status == "running":
                existing_provider = self._provider_for_record(record)
                policy = await self._resolve_policy(
                    session, org_id=org_id, provider=existing_provider
                )
                if record.image != policy.default_image:
                    logger.info(
                        "Image drift detected (sandbox={} on={}, policy now={}); "
                        "reusing existing sandbox; new image takes effect on next "
                        "new conversation",
                        record.sandbox_id,
                        record.image,
                        policy.default_image,
                    )
                try:
                    backend = await self._connect_existing(
                        session,
                        repo,
                        record,
                        provider=existing_provider,
                        user_id=effective_user_id,
                    )
                    return SandboxAttachment(sandbox=backend, user_sandbox_id=record.id)
                except SandboxError:
                    revived = await repo.get_active_by_scope(
                        scope_type=scope_type, scope_id=scope_id
                    )
                    if revived is None or revived.status not in (
                        "terminated",
                        "failed",
                    ):
                        raise
                    record = revived

            if record.status in ("terminated", "failed"):
                provider = self.default_provider
                policy = await provisioning_policy(session, provider)
                claimed = await repo.claim_for_provisioning(record.id)
                if not claimed:
                    winner = await self._await_provisioning_winner(repo, scope_type, scope_id)
                    if winner is not None and winner.status == "running":
                        backend = await self._connect_existing(
                            session,
                            repo,
                            winner,
                            provider=self._provider_for_record(winner),
                            user_id=effective_user_id,
                        )
                        return SandboxAttachment(sandbox=backend, user_sandbox_id=winner.id)
                    raise SandboxError(f"provisioning race lost for scope {scope_type}/{scope_id}")
                backend = await self._provision_new_container(
                    session,
                    record,
                    provider=provider,
                    policy=policy,
                    user_id=effective_user_id,
                    is_revive=True,
                )
                return SandboxAttachment(sandbox=backend, user_sandbox_id=record.id)

            if record.status == "provisioning":
                winner = await self._await_provisioning_winner(repo, scope_type, scope_id)
                if winner is not None and winner.status == "running":
                    backend = await self._connect_existing(
                        session,
                        repo,
                        winner,
                        provider=self._provider_for_record(winner),
                        user_id=effective_user_id,
                    )
                    return SandboxAttachment(sandbox=backend, user_sandbox_id=winner.id)
                raise SandboxError(f"provisioning timed out for scope {scope_type}/{scope_id}")

            if record.status == "kill_pending":
                raise SandboxError(
                    f"sandbox {record.id} is kill_pending; retry after reaper cleans up"
                )

            if record.status in ("paused", "pausing", "resuming"):
                raise SandboxError(
                    f"sandbox {record.id} resume failed (status={record.status}); retry later"
                )

            raise SandboxError(f"unreachable status {record.status!r}")

    async def ensure_running(self, user_sandbox_id: str) -> SandboxAttachment:
        """Return a running sandbox for an existing row, reviving it if needed.

        Entry point for callers that hold our stable ``UserSandbox.id`` but no
        scope context -- notably the public preview download, whose nonce is
        minted long before the file is fetched and must survive the container
        being paused or reaped in between. ``UserSandbox.sandbox_id`` is not
        usable as that handle: it is the opensandbox container ID and is
        cleared on terminate, whereas the row is revived in place.

        ``get_by_id_system`` is a cross-scope PK lookup; the row's own scope
        tuple re-enters ``get_or_create``, which owns all revive/resume/race
        handling.
        """
        async with self._session_factory() as session:
            row = await UserSandboxRepository.get_by_id_system(session, user_sandbox_id)
            if row is None or row.deleted_at is not None:
                raise SandboxError(f"sandbox record {user_sandbox_id} not found")
            scope_type, scope_id = row.scope_type, row.scope_id
            user_id, org_id, workspace_id = row.user_id, row.org_id, row.workspace_id

        return await self.get_or_create(
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=user_id,
            org_id=org_id,
            workspace_id=workspace_id,
        )

    async def _provision_new_container(
        self,
        session: AsyncSession,
        record: UserSandbox,
        *,
        provider: SandboxProvider,
        policy: EffectivePolicy,
        user_id: str | None,
        is_revive: bool = False,
    ) -> Sandbox:
        """Provision a fresh provider sandbox for an existing UserSandbox row."""
        repo = UserSandboxRepository(
            session, org_id=record.org_id, workspace_id=record.workspace_id
        )
        sandbox_id: str | None = None
        promoted = False
        backend: Sandbox | None = None
        injection: InjectionResult | None = None
        signature: EgressSignature | None = None
        try:
            volume_key = self.scope_volume_key(
                provider=provider,
                workspace_id=record.workspace_id,
                scope_type=record.scope_type,
                scope_id=record.scope_id,
            )
            owner_desc = (
                f"user {record.user_id}"
                if record.user_id is not None
                else f"scope {record.scope_type}/{record.scope_id}"
            )
            if volume_key is not None:
                logger.info(
                    "Creating new {} sandbox for {} with volume {}",
                    provider.name,
                    owner_desc,
                    volume_key,
                )
            else:
                logger.info("Creating new {} sandbox for {}", provider.name, owner_desc)

            active_resolved, signature, can_proxy_secrets = await self._resolve_active_env(
                session,
                provider=provider,
                org_id=record.org_id,
                workspace_id=record.workspace_id,
                user_id=user_id,
                scope_type=record.scope_type,
            )
            injection = SandboxEnvInjector(
                exchange_host=self._exchange_host if can_proxy_secrets else ""
            ).build(active_resolved)

            network_policy: SandboxNetworkPolicy | None = None
            if provider.capabilities.network_policy:
                network_policy = build_network_policy(
                    admin_rules=policy.network_rules,
                    default_action=policy.network_default_action,
                    force_allow_hosts=(
                        [self._exchange_host]
                        if (self._exchange_host and provider.capabilities.egress_proxy)
                        else []
                    ),
                    upstream_proxy=(
                        policy.egress_proxy if provider.capabilities.egress_proxy else None
                    ),
                )

            async def _on_created(created_id: str) -> None:
                nonlocal sandbox_id
                sandbox_id = created_id
                await repo.set_sandbox_id(record.id, created_id)

            spec = SandboxCreateSpec(
                volume_key=volume_key,
                volume_mount_path=self._volume_mount_path,
                storage=policy.storage,
                image=policy.default_image or resolve_default_image(provider),
                workdir=provider.resolve_workdir(volume_key=volume_key),
                ttl_seconds=self._ttl,
                create_timeout_seconds=self._create_timeout,
                ready_timeout_seconds=self._ready_timeout,
                request_timeout_seconds=self._request_timeout,
                run_identity=self._run_identity(),
                env={},
                resource_cpu=policy.resource_cpu or self._resource_cpu,
                resource_memory=policy.resource_memory or self._resource_memory,
                network_policy=network_policy,
                user_sandbox_id=record.id,
            )
            backend = await provider.create(spec, on_created=_on_created)
            sandbox_id = backend.id
            logger.info("Sandbox ready: {}", sandbox_id)

            await repo.promote_to_running(
                record.id,
                sandbox_id=sandbox_id,
                image=policy.default_image,
                provider=provider.name,
                paused_ttl_seconds=self._paused_ttl_seconds,
            )
            promoted = True
        except SandboxCleanupRequestedError as exc:
            if backend is not None:
                with suppress(Exception):
                    await backend.close()
            if sandbox_id:
                logger.warning(
                    "Sandbox {} finished creating after cleanup was requested; "
                    "the cleanup path owns that recorded instance",
                    sandbox_id,
                )
            raise SandboxConflictError(str(exc)) from exc
        except SandboxError:
            if backend is not None:
                with suppress(Exception):
                    await backend.close()
            if not promoted:
                if sandbox_id:
                    logger.warning(
                        "Provisioning failed after sandbox {} was created; "
                        "row stays for reaper cleanup",
                        sandbox_id,
                    )
                else:
                    await self._release_failed_provisioning(repo, record.id, is_revive)
            raise
        except Exception:
            if backend is not None:
                with suppress(Exception):
                    await backend.close()
            if not promoted:
                if sandbox_id:
                    logger.warning(
                        "Provisioning failed after sandbox {} was created; "
                        "row stays for reaper cleanup",
                        sandbox_id,
                    )
                else:
                    await self._release_failed_provisioning(repo, record.id, is_revive)
            raise

        try:
            await backend.ensure_workspace_owner()
            await self._apply_egress(
                session,
                backend,
                provider=provider,
                org_id=record.org_id,
                workspace_id=record.workspace_id,
                user_id=user_id,
                sandbox_id=sandbox_id,
                scope_type=record.scope_type,
                injection=injection,
                signature=signature,
            )
        except Exception:
            logger.error(
                "Post-promote setup failed for newly created sandbox {}; terminating row",
                sandbox_id,
            )
            with suppress(Exception):
                await backend.close()
            await repo.mark_terminated(record.id)
            if self._exchange_host:
                await self._revoke_egress(session, sandbox_id)
            raise
        return backend

    async def _release_failed_provisioning(
        self, repo: UserSandboxRepository, record_id: str, is_revive: bool
    ) -> None:
        if is_revive:
            await repo.mark_failed(record_id)
        else:
            await repo.delete_record(record_id)

    async def _connect_existing(
        self,
        session: AsyncSession,
        repo: UserSandboxRepository,
        record: UserSandbox,
        *,
        provider: SandboxProvider,
        user_id: str | None,
    ) -> Sandbox:
        """Connect + health-check an existing running sandbox, then refresh its env/refs."""
        sandbox_id = record.sandbox_id
        if sandbox_id is None:
            raise SandboxError(f"sandbox {record.id} has no sandbox_id; cannot connect")
        owner_desc = (
            f"user {user_id}"
            if user_id is not None
            else f"scope {record.scope_type}/{record.scope_id}"
        )
        logger.info("Found existing sandbox {} for {}", sandbox_id, owner_desc)
        backend: Sandbox | None = None
        healthy = False
        try:
            backend = await provider.connect(
                sandbox_id,
                workdir=self.resolve_scope_workdir(
                    provider=provider,
                    workspace_id=record.workspace_id,
                    scope_type=record.scope_type,
                    scope_id=record.scope_id,
                ),
                user_sandbox_id=record.id,
                run_identity=self._run_identity(),
            )
            healthy = await backend.is_healthy()
        except Exception as e:
            logger.warning("Failed to connect to sandbox {}: {}", sandbox_id, e)
            healthy = False
        if healthy and backend is not None:
            await repo.update_activity(record.id)
            logger.info("Reusing healthy sandbox {}", sandbox_id)
            try:
                await self._apply_egress(
                    session,
                    backend,
                    provider=provider,
                    org_id=record.org_id,
                    workspace_id=record.workspace_id,
                    user_id=user_id,
                    sandbox_id=sandbox_id,
                    scope_type=record.scope_type,
                )
            except Exception:
                with suppress(Exception):
                    await backend.close()
                raise
            return backend
        if backend is not None:
            with suppress(Exception):
                await backend.close()
        with suppress(Exception):
            await provider.terminate(sandbox_id)
        await repo.mark_terminated(record.id, clear_sandbox_id=True)
        if self._exchange_host:
            await self._revoke_egress(session, sandbox_id)
        raise SandboxError(f"sandbox {sandbox_id} unhealthy, will revive")

    async def _await_provisioning_winner(
        self,
        repo: UserSandboxRepository,
        scope_type: str,
        scope_id: str,
    ) -> UserSandbox | None:
        """Poll for a provisioning row to reach a non-provisioning status.
        Used by race-losers (both fresh-reserve and revive paths) to wait for
        the winner's container to come up, then attach to it.

        Re-reads in the caller's transaction with a ``rollback`` between polls
        to drop the identity-map snapshot so the winner's committed
        ``running``/``terminated`` transition is visible. Returns the row
        (whatever its final status) or ``None`` on timeout.
        """
        deadline = time.monotonic() + self._reserve_wait_timeout
        winner = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
        while (
            winner is not None and winner.status == "provisioning" and time.monotonic() < deadline
        ):
            await asyncio.sleep(self._reserve_poll_interval)
            await repo.session.rollback()  # drop snapshot before re-reading
            winner = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
        return winner

    async def release(
        self,
        sandbox_id: str,
        *,
        org_id: str,
        workspace_id: str,
    ) -> None:
        """Mark a sandbox as idle (update last activity time).

        Called after a request finishes. Does NOT kill the sandbox.

        Args:
            sandbox_id: The OpenSandbox sandbox ID
            org_id: The active org scope
            workspace_id: The active workspace scope
        """
        async with self._session_factory() as session:
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            await repo.update_activity_by_sandbox_id(sandbox_id)
            logger.debug("Released sandbox {}", sandbox_id)

    async def touch(
        self,
        sandbox_id: str,
        *,
        org_id: str,
        workspace_id: str,
        force: bool = False,
    ) -> None:
        """Refresh `last_activity_at` for an in-use sandbox.

        Called from `LazySandbox` before each tool invocation so that
        cleanup_expired won't kill a sandbox in active use mid-turn.
        Throttled by `sandbox.touch_interval` to avoid one DB write per
        execute call. Pass ``force=True`` to bypass the throttle — used by the
        browser keepalive so every ping reliably extends the TTL regardless of
        the client cadence vs. ``touch_interval``.
        """
        now = datetime.now(UTC)
        if not force:
            last = self._touch_cache.get(sandbox_id)
            if last is not None and (now - last).total_seconds() < self._touch_interval:
                return
        self._touch_cache[sandbox_id] = now

        provider: SandboxProvider | None = None
        async with self._session_factory() as session:
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            record = await repo.get_by_sandbox_id(sandbox_id)
            provider = self._provider_for_record(record)
            await repo.update_activity_by_sandbox_id(sandbox_id)
            if self._exchange_host:
                await EgressRefRepository(session).extend_expiry_for_sandbox(
                    sandbox_id, now + timedelta(seconds=self._ttl)
                )

        await self._renew_provider_ttl(sandbox_id, provider=provider)

    async def touch_active(
        self,
        *,
        scope_type: str,
        scope_id: str,
        org_id: str,
        workspace_id: str,
    ) -> bool:
        """Refresh activity for the scope's *existing* active sandbox, if any.

        Unlike :meth:`touch` (keyed by sandbox_id) this never creates a sandbox —
        used by the browser keepalive so a dead/reaped sandbox isn't silently
        re-provisioned on every ping while the panel stays open. Returns whether
        an active sandbox was found. Bypasses the touch throttle.

        ``scope_type`` / ``scope_id`` follow the same polymorphic convention
        as :meth:`get_or_create`.
        """
        async with self._session_factory() as session:
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            record = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
            if (
                record is None
                or record.deleted_at is not None
                or not record.sandbox_id
                or record.status not in self._touchable_statuses
            ):
                return False
            sandbox_id = record.sandbox_id
            provider = self._provider_for_record(record)
            await repo.update_activity(record.id)
            if self._exchange_host:
                await EgressRefRepository(session).extend_expiry_for_sandbox(
                    sandbox_id, datetime.now(UTC) + timedelta(seconds=self._ttl)
                )
            self._touch_cache[sandbox_id] = datetime.now(UTC)
        await self._renew_provider_ttl(sandbox_id, provider=provider)
        return True

    async def renew_lease(
        self,
        sandbox_id: str,
        *,
        org_id: str,
        workspace_id: str,
        lease_seconds: int | None = None,
    ) -> None:
        """Extend the in-use lease on a sandbox so the idle-pause reaper
        skips it. ``lease_seconds`` defaults to ``sandbox.lease_seconds``.

        Pair with :meth:`release_lease` in a ``finally`` for bounded operations;
        for long-running flows, call repeatedly on a heartbeat shorter than
        ``lease_seconds``.
        """
        window = lease_seconds if lease_seconds is not None else self._lease_seconds
        async with self._session_factory() as session:
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            record = await repo.get_by_sandbox_id(sandbox_id)
            if record:
                await repo.acquire_in_use(record.id, window)

    async def release_lease(
        self,
        sandbox_id: str,
        *,
        org_id: str,
        workspace_id: str,
    ) -> None:
        """Clear ``in_use_until`` so the idle-pause reaper can pick the row up
        once it goes stale-idle. Safe to call when no lease is held."""
        async with self._session_factory() as session:
            repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
            record = await repo.get_by_sandbox_id(sandbox_id)
            if record:
                await repo.release_in_use(record.id)

    @staticmethod
    def _supports_pause_restart(provider: SandboxProvider) -> bool:
        return bool(provider.capabilities.pause and provider.capabilities.reset_rootfs)

    async def _request_user_cleanup(
        self,
        user_sandbox_id: str,
        *,
        action: Literal["restart", "delete"],
        raise_on_delete_conflict: bool,
    ) -> None:
        """Snapshot row state, fence new work, and finalize or terminate."""
        async with self._get_lifecycle_lock(user_sandbox_id):
            async with self._session_factory() as session:
                row = await UserSandboxRepository.get_by_id_system(session, user_sandbox_id)
                if row is None or row.deleted_at is not None:
                    return
                row_id = row.id
                prior_status = row.status
                prior_action = row.cleanup_action
                prior_requested_at = row.cleanup_requested_at
                prior_paused_at = row.paused_at
                instance_id = self._cleanup_instance_id(row.sandbox_id)
                repo = UserSandboxRepository(
                    session, org_id=row.org_id, workspace_id=row.workspace_id
                )
                requested_at = datetime.now(UTC)
                if not await repo.request_cleanup(
                    row_id,
                    action=action,
                    requested_at=requested_at,
                ):
                    if raise_on_delete_conflict and (
                        prior_status == "kill_pending" and prior_action == "delete"
                    ):
                        raise SandboxConflictError("sandbox deletion is already pending")
                    return
                if instance_id is None:
                    await self._finalize_cleanup_without_instance(
                        repo,
                        row,
                        action=action,
                        now=requested_at,
                        prior_status=prior_status,
                        prior_cleanup_action=prior_action,
                        prior_cleanup_requested_at=prior_requested_at,
                    )
                    return
                await self._request_managed_task_stop(
                    row,
                    sandbox_instance_id=instance_id,
                    now=requested_at,
                )
                provider = self._provider_for_record(row)
                if (
                    action == "restart"
                    and prior_status != "provisioning"
                    and self._supports_pause_restart(provider)
                ):
                    await self._pause_record_for_restart(
                        session,
                        repo,
                        row,
                        prior_status=prior_status,
                        prior_paused_at=prior_paused_at,
                    )
                    return
                await self._kill_record(
                    session,
                    repo,
                    row,
                    delete_on_success=(action == "delete"),
                )

    async def restart_user_sandbox(self, user_sandbox_id: str) -> None:
        """Request restart, fence new work, then stop the original instance."""
        await self._request_user_cleanup(
            user_sandbox_id,
            action="restart",
            raise_on_delete_conflict=True,
        )

    async def delete_user_sandbox(self, user_sandbox_id: str) -> None:
        """Request deletion and hide the row only after provider cleanup."""
        await self._request_user_cleanup(
            user_sandbox_id,
            action="delete",
            raise_on_delete_conflict=False,
        )

    async def _cleanup_rows_for_hard_delete(
        self,
        session: AsyncSession,
        rows: list[UserSandbox],
    ) -> bool:
        """Destroy provider instances + volumes for rows being hard-deleted.

        Returns ``True`` if any row remains unconfirmed (``deleted_at is None``).
        """
        pending = False
        for row in rows:
            if row.deleted_at is not None:
                continue
            row_id = row.id
            async with self._get_lifecycle_lock(row_id):
                current = await UserSandboxRepository.get_by_id_system(session, row_id)
                if current is None or current.deleted_at is not None:
                    continue
                prior_status = current.status
                prior_action = current.cleanup_action
                prior_requested_at = current.cleanup_requested_at
                instance_id = self._cleanup_instance_id(current.sandbox_id)
                repo = UserSandboxRepository(
                    session, org_id=current.org_id, workspace_id=current.workspace_id
                )
                requested_at = datetime.now(UTC)
                await repo.request_cleanup(row_id, action="delete", requested_at=requested_at)
                if instance_id is None:
                    finalized = await self._finalize_cleanup_without_instance(
                        repo,
                        current,
                        action="delete",
                        now=requested_at,
                        prior_status=prior_status,
                        prior_cleanup_action=prior_action,
                        prior_cleanup_requested_at=prior_requested_at,
                    )
                    if not finalized:
                        pending = True
                    continue
                await BackgroundTaskService(
                    session,
                    org_id=current.org_id,
                    workspace_id=current.workspace_id,
                ).request_environment_stop(
                    user_sandbox_id=row_id,
                    sandbox_instance_id=instance_id,
                    reason=TaskStopReason.user_stop,
                    now=requested_at,
                )
                await session.commit()
                await self._kill_record(session, repo, current, delete_on_success=True)
                refreshed = await UserSandboxRepository.get_by_id_system(session, row_id)
                if refreshed is not None and refreshed.deleted_at is None:
                    pending = True
        return pending

    async def delete_workspace_sandboxes(
        self,
        workspace_id: str,
        *,
        session: AsyncSession | None = None,
    ) -> bool:
        """Delete all provider sandboxes and volumes owned by ``workspace_id``."""

        async def _run(active_session: AsyncSession) -> bool:
            stmt = select(UserSandbox).where(
                UserSandbox.workspace_id == workspace_id,  # type: ignore[arg-type]
                col(UserSandbox.deleted_at).is_(None),
            )
            rows = list((await active_session.execute(stmt)).scalars().all())
            if not rows:
                return False
            return await self._cleanup_rows_for_hard_delete(active_session, rows)

        if session is not None:
            return await _run(session)
        async with self._session_factory() as owned_session:
            return await _run(owned_session)

    async def delete_user_sandboxes(
        self,
        user_id: str,
        *,
        session: AsyncSession | None = None,
    ) -> bool:
        """Delete all provider sandboxes and volumes owned by ``user_id``."""

        async def _run(active_session: AsyncSession) -> bool:
            stmt = select(UserSandbox).where(
                UserSandbox.user_id == user_id,  # type: ignore[arg-type]
                col(UserSandbox.deleted_at).is_(None),
            )
            rows = list((await active_session.execute(stmt)).scalars().all())
            if not rows:
                return False
            return await self._cleanup_rows_for_hard_delete(active_session, rows)

        if session is not None:
            return await _run(session)
        async with self._session_factory() as owned_session:
            return await _run(owned_session)

    def _get_lifecycle_lock(self, user_sandbox_id: str) -> asyncio.Lock:
        lock = self._lifecycle_locks.get(user_sandbox_id)
        if lock is None:
            lock = asyncio.Lock()
            self._lifecycle_locks[user_sandbox_id] = lock
        return lock

    def _validate_reset_rootfs_row(
        self,
        row: UserSandbox | None,
        user_sandbox_id: str,
    ) -> tuple[UserSandbox, SandboxProvider, str]:
        if row is None or row.deleted_at is not None or row.status in ("terminated", "failed"):
            raise SandboxNotFoundError(f"Sandbox {user_sandbox_id} not found")
        provider = self._provider_for_record(row)
        if not provider.capabilities.reset_rootfs:
            raise SandboxCapabilityUnsupportedError("reset_rootfs", provider.name)
        if row.status in _RESET_ROOTFS_CONFLICT_STATES or row.cleanup_action is not None:
            raise SandboxConflictError(f"Sandbox {row.id} cannot reset rootfs while {row.status}")
        if row.status not in ("running", "paused") or not row.sandbox_id:
            raise SandboxConflictError(
                f"Sandbox {row.id} is in state {row.status!r} and cannot reset rootfs"
            )
        return row, provider, row.sandbox_id

    async def reset_sandbox_rootfs(self, user_sandbox_id: str) -> SandboxResetRootfsResult:
        """Reset an active or paused sandbox RootFS and re-bootstrap guest state."""
        async with self._session_factory() as session:
            pre_row = await UserSandboxRepository.get_by_id_system(session, user_sandbox_id)
        self._validate_reset_rootfs_row(pre_row, user_sandbox_id)

        async with self._get_lifecycle_lock(user_sandbox_id):
            async with self._session_factory() as session:
                current = await UserSandboxRepository.get_by_id_system(session, user_sandbox_id)
                row, provider, sandbox_id = self._validate_reset_rootfs_row(
                    current, user_sandbox_id
                )
                repo = UserSandboxRepository(
                    session, org_id=row.org_id, workspace_id=row.workspace_id
                )
                org_id = row.org_id
                workspace_id = row.workspace_id
                user_id = row.user_id
                scope_type = row.scope_type
                scope_id = row.scope_id
                was_paused = row.status == "paused"
                paused_at = row.paused_at
                if was_paused:
                    claimed = await repo.mark_resuming(row.id)
                    if not claimed:
                        raise SandboxConflictError(
                            f"Sandbox {row.id} state changed concurrently; retry"
                        )
                await repo.update_activity(row.id)
                await repo.acquire_in_use(row.id, max(self._lease_seconds, 120))

            marked_running = False
            try:
                now = datetime.now(UTC)
                await self._request_managed_task_stop(
                    row,
                    sandbox_instance_id=sandbox_id,
                    now=now,
                )
                async with self._session_factory() as cmd_session:
                    from cubeplex.sandbox.command_coordinator import kill_sandbox_commands

                    async def _no_sandbox(_row: object) -> None:
                        return None

                    await kill_sandbox_commands(
                        cmd_session,
                        user_sandbox_id,
                        get_sandbox=_no_sandbox,
                        now=now,
                    )
                    await cmd_session.commit()
                await provider.reset_rootfs(sandbox_id)
                await self._finalize_managed_task_reset(
                    row,
                    sandbox_instance_id=sandbox_id,
                    now=datetime.now(UTC),
                )

                async with self._session_factory() as session:
                    repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
                    if was_paused:
                        run_ok = await repo.mark_running(
                            user_sandbox_id, last_resumed_at=datetime.now(UTC)
                        )
                        if not run_ok:
                            current_row = await repo.get(user_sandbox_id)
                            current_status = current_row.status if current_row is not None else None
                            if (
                                current_row is None
                                or current_row.deleted_at is not None
                                or current_status in ("terminated", "failed")
                            ):
                                raise SandboxNotFoundError(f"Sandbox {user_sandbox_id} not found")
                            if current_row.cleanup_action is not None or (
                                current_status == "paused" and current_row.paused_at != paused_at
                            ):
                                raise SandboxConflictError(
                                    f"Sandbox {user_sandbox_id} changed state "
                                    f"({current_status!r}) before running transition"
                                )
                            if current_status == "running":
                                run_ok = True
                            elif current_status == "paused":
                                await repo.mark_resuming(user_sandbox_id)
                                run_ok = await repo.mark_running(
                                    user_sandbox_id, last_resumed_at=datetime.now(UTC)
                                )
                            if not run_ok:
                                raise SandboxConflictError(
                                    f"Sandbox {user_sandbox_id} changed state "
                                    f"({current_status!r}) before running transition"
                                )
                    else:
                        current_row = await repo.get(user_sandbox_id)
                        if (
                            current_row is None
                            or current_row.deleted_at is not None
                            or current_row.status in ("terminated", "failed")
                        ):
                            raise SandboxNotFoundError(f"Sandbox {user_sandbox_id} not found")
                        if (
                            current_row.status != "running"
                            or current_row.cleanup_action is not None
                        ):
                            raise SandboxConflictError(
                                f"Sandbox {user_sandbox_id} changed state "
                                f"({current_row.status!r}) during reset_rootfs"
                            )
                    marked_running = True
                    await repo.update_activity(user_sandbox_id)

                self._touch_cache[user_sandbox_id] = datetime.now(UTC)
                workdir = self.resolve_scope_workdir(
                    provider=provider,
                    workspace_id=workspace_id,
                    scope_type=scope_type,
                    scope_id=scope_id,
                )
                backend = await provider.connect(
                    sandbox_id,
                    workdir=workdir,
                    user_sandbox_id=user_sandbox_id,
                    run_identity=self._run_identity(),
                )
                async with closing_sandbox(backend):
                    await backend.ensure_workspace_owner()
                    async with self._session_factory() as guest_session:
                        await self._apply_egress(
                            guest_session,
                            backend,
                            provider=provider,
                            org_id=org_id,
                            workspace_id=workspace_id,
                            user_id=user_id,
                            sandbox_id=sandbox_id,
                            scope_type=scope_type,
                        )
                        await guest_session.commit()
                    await backend.write_terminal_env()

                return SandboxResetRootfsResult(
                    user_sandbox_id=user_sandbox_id,
                    sandbox_id=sandbox_id,
                )
            except Exception:
                if was_paused and not marked_running:
                    with suppress(Exception):
                        state = await provider.inspect_state(sandbox_id)
                        if state == ProviderInstanceState.PAUSED:
                            async with self._session_factory() as revert_session:
                                revert_repo = UserSandboxRepository(
                                    revert_session, org_id=org_id, workspace_id=workspace_id
                                )
                                await revert_repo.mark_paused(user_sandbox_id, paused_at=paused_at)
                raise
            finally:
                with suppress(Exception):
                    async with self._session_factory() as cleanup_session:
                        cleanup_repo = UserSandboxRepository(
                            cleanup_session, org_id=org_id, workspace_id=workspace_id
                        )
                        await cleanup_repo.release_in_use(user_sandbox_id)

    @staticmethod
    def _cleanup_instance_id(sandbox_id: str | None) -> str | None:
        if not sandbox_id or sandbox_id.startswith("pending-"):
            return None
        return sandbox_id

    async def _finalize_cleanup_without_instance(
        self,
        repo: UserSandboxRepository,
        row: UserSandbox,
        *,
        action: str,
        now: datetime,
        prior_status: str | None = None,
        prior_cleanup_action: str | None = None,
        prior_cleanup_requested_at: datetime | None = None,
    ) -> bool:
        row_id = row.id
        status = prior_status if prior_status is not None else row.status
        cleanup_action = prior_cleanup_action if prior_status is not None else row.cleanup_action
        requested_at = (
            prior_cleanup_requested_at if prior_status is not None else row.cleanup_requested_at
        )
        safe_without_provider = status in ("terminated", "failed")
        if (
            status == "kill_pending"
            and (prior_status is None or cleanup_action == action)
            and requested_at is not None
        ):
            if requested_at.tzinfo is None:
                requested_at = requested_at.replace(tzinfo=UTC)
            safe_without_provider = (now - requested_at).total_seconds() >= (
                self._create_timeout + self._ready_timeout
            )
        if not safe_without_provider:
            return False
        if action == "delete":
            provider = self._provider_for_record(row)
            volume_key = self._build_user_volume_key(
                row.workspace_id,
                row.scope_type,
                row.scope_id,
            )
            with suppress(Exception):
                await provider.delete_volume(volume_key)
            if provider.name in ("opensandbox", "cubepod"):
                logger.warning(
                    "UserSandbox {} soft-deleted without live instance; volume {} may remain "
                    "for operator reclamation",
                    row_id,
                    volume_key,
                )
        await repo.mark_terminated(row_id, clear_sandbox_id=True)
        if action == "delete":
            await repo.soft_delete(row_id)
        return True

    async def _request_managed_task_stop(
        self,
        row: UserSandbox,
        *,
        sandbox_instance_id: str,
        now: datetime,
    ) -> None:
        async with self._session_factory() as session:
            await BackgroundTaskService(
                session,
                org_id=row.org_id,
                workspace_id=row.workspace_id,
            ).request_environment_stop(
                user_sandbox_id=row.id,
                sandbox_instance_id=sandbox_instance_id,
                reason=TaskStopReason.user_stop,
                now=now,
            )
            await session.commit()

    async def _finalize_managed_task_reset(
        self,
        row: UserSandbox,
        *,
        sandbox_instance_id: str,
        now: datetime,
    ) -> None:
        async with self._session_factory() as session:
            await BackgroundTaskService(
                session,
                org_id=row.org_id,
                workspace_id=row.workspace_id,
            ).finalize_environment_reset(
                user_sandbox_id=row.id,
                sandbox_instance_id=sandbox_instance_id,
                reason=TaskStopReason.user_stop,
                now=now,
            )
            await session.commit()

    async def cleanup_expired(self) -> None:
        """Find and terminate sandboxes that exceeded their TTL.

        This is meant to be called periodically by a background task.
        Runs in system scope (across all workspaces) via the unscoped
        `list_expired_system` classmethod, then re-instantiates a scoped
        repo per record to mark it terminated.
        """
        async with self._session_factory() as session:
            expired = await UserSandboxRepository.list_expired_system(session)

            if not expired:
                return

            logger.info("Found {} expired sandbox(es) to clean up", len(expired))

            # Snapshot PKs/scope before expire_all: AsyncSession cannot lazy-
            # load expired attributes synchronously (MissingGreenlet).
            to_reap = [(row.id, row.org_id, row.workspace_id) for row in expired]
            session.expire_all()

            # create POST + check_ready; last_activity_at is the attempt start.
            provision_budget = self._create_timeout + self._ready_timeout
            for record_id, org_id, workspace_id in to_reap:
                try:
                    async with self._get_lifecycle_lock(record_id):
                        scoped_repo = UserSandboxRepository(
                            session,
                            org_id=org_id,
                            workspace_id=workspace_id,
                        )
                        # Re-read after expire_all: a stuck row may have been
                        # claimed for a new revive between select and now.
                        current = await scoped_repo.get(record_id)
                        if current is None or isinstance(
                            getattr(current, "deleted_at", None), datetime
                        ):
                            continue
                        record = current
                        if (
                            record.cleanup_action in ("restart", "delete")
                            and self._cleanup_instance_id(record.sandbox_id) is None
                        ):
                            await self._finalize_cleanup_without_instance(
                                scoped_repo,
                                record,
                                action=record.cleanup_action,
                                now=datetime.now(UTC),
                            )
                            continue
                        # A live create (fresh reserve or revive) is `provisioning`
                        # through Sandbox.create + check_ready. If ttl is shorter
                        # than that budget, the TTL filter still matches mid-create;
                        # do not reap until the budget has also elapsed.
                        if record.status == "provisioning":
                            started = record.last_activity_at
                            if started is not None:
                                if started.tzinfo is None:
                                    started = started.replace(tzinfo=UTC)
                                age = (datetime.now(UTC) - started).total_seconds()
                                if age < provision_budget:
                                    logger.debug(
                                        "Skipping in-flight provisioning {} "
                                        "(age={:.0f}s < provision_budget={})",
                                        record.id,
                                        age,
                                        provision_budget,
                                    )
                                    continue
                        if not record.sandbox_id:
                            # Crashed provisioning row — no remote sandbox to kill.
                            await scoped_repo.mark_terminated(record.id)
                            logger.info(
                                "Reaped orphan provisioning record {} (no sandbox_id)",
                                record.id,
                            )
                            continue
                        if record.status == "running" and self._pause_on_idle:
                            if self._provider_for_record(record).capabilities.pause:
                                continue
                        if (
                            record.status == "kill_pending"
                            and record.cleanup_action == "restart"
                            and self._supports_pause_restart(self._provider_for_record(record))
                        ):
                            await self._pause_record_for_restart(session, scoped_repo, record)
                            continue
                        await self._kill_record(session, scoped_repo, record)
                except Exception:
                    logger.opt(exception=True).warning(
                        "Unexpected error cleaning up sandbox {}",
                        record_id,
                    )

    async def _resume_record(
        self,
        session: AsyncSession,
        repo: UserSandboxRepository,
        record: UserSandbox,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str | None,
    ) -> Sandbox | None:
        """Try to resume a paused row via atomic ``paused -> resuming`` claim."""
        assert record.sandbox_id, "paused row must have sandbox_id"
        if not await repo.mark_resuming(record.id):
            return await self._await_resumed_by_winner(
                record.id,
                org_id=org_id,
                workspace_id=workspace_id,
                user_id=user_id,
            )
        provider = self._provider_for_record(record)
        try:
            backend = await provider.resume(
                record.sandbox_id,
                workdir=self.resolve_scope_workdir(
                    provider=provider,
                    workspace_id=workspace_id,
                    scope_type=record.scope_type,
                    scope_id=record.scope_id,
                ),
                user_sandbox_id=record.id,
                run_identity=self._run_identity(),
            )
        except (SandboxInstanceGoneError, SandboxNotFoundError) as exc:
            logger.warning(
                "Paused sandbox {} gone during resume ({}); marking terminated for revive",
                record.sandbox_id,
                exc,
            )
            settled = await repo.mark_terminated_from_resuming(record.id)
            if settled and self._exchange_host:
                await self._revoke_egress(session, record.sandbox_id)
            return None
        except Exception as exc:
            logger.warning(
                "Resume failed for {}: {}; leaving row at ``resuming`` for "
                "the reconciler to settle from provider state",
                record.sandbox_id,
                exc,
            )
            return None
        MAX_RUN_ATTEMPTS = 3
        run_ok = await repo.mark_running(record.id, last_resumed_at=datetime.now(UTC))
        attempt = 1
        while not run_ok:
            async with self._session_factory() as probe_session:
                probe_repo = UserSandboxRepository(
                    probe_session, org_id=org_id, workspace_id=workspace_id
                )
                current = await probe_repo.get(record.id)
            current_status = current.status if current else None
            if current_status == "running":
                run_ok = True
                break
            provider_is_paused = False
            if current_status == "paused":
                with suppress(Exception):
                    pstate = await provider.inspect_state(record.sandbox_id)
                    provider_is_paused = pstate == ProviderInstanceState.PAUSED
            if (
                current is None
                or isinstance(getattr(current, "deleted_at", None), datetime)
                or getattr(current, "cleanup_action", None) in ("restart", "delete")
                or current_status != "paused"
                or provider_is_paused
            ):
                logger.warning(
                    "Resume of {} succeeded at provider but row changed concurrently "
                    "(status={}); treating as failure",
                    record.sandbox_id,
                    current_status,
                )
                with suppress(Exception):
                    await backend.close()
                return None
            if attempt >= MAX_RUN_ATTEMPTS:
                logger.warning(
                    "Resume of {} succeeded at provider but row could not be "
                    "marked running after {} recovery attempts (last status={}); "
                    "treating as failure",
                    record.sandbox_id,
                    attempt,
                    current_status,
                )
                with suppress(Exception):
                    await backend.close()
                return None
            await repo.mark_resuming(record.id)
            run_ok = await repo.mark_running(record.id, last_resumed_at=datetime.now(UTC))
            attempt += 1
        await repo.update_activity(record.id)
        try:
            await self._apply_egress(
                session,
                backend,
                provider=provider,
                org_id=org_id,
                workspace_id=workspace_id,
                user_id=user_id,
                sandbox_id=record.sandbox_id,
                scope_type=record.scope_type,
            )
        except Exception:
            logger.error(
                "Egress refresh failed for resumed sandbox {}; terminating row",
                record.sandbox_id,
            )
            with suppress(Exception):
                await backend.close()
            await repo.mark_terminated(record.id)
            if self._exchange_host:
                await self._revoke_egress(session, record.sandbox_id)
            raise
        try:
            await backend.renew(self._ttl)
        except Exception:
            logger.debug("Provider-side renew failed for {} (non-fatal)", record.sandbox_id)
        return backend

    async def _await_stable_status(
        self,
        record_id: str,
        *,
        org_id: str,
        workspace_id: str,
    ) -> "UserSandbox | None":
        """Poll the row (fresh session per iteration) until its status is
        stable: ``running``, ``paused``, ``failed``, or ``terminated``.

        Returns the row on a stable status, or ``None`` if the row was
        deleted while we were waiting. **Raises ``SandboxError`` on
        timeout** so the caller surfaces a retryable error instead of
        silently creating a duplicate sandbox while the original transition
        is still in flight (a slow provider pause/resume can exceed
        ``_resume_timeout``).

        A fresh session per poll is required because the caller's session
        uses ``expire_on_commit=False``; a same-session ``repo.get`` would
        return the identity-mapped stale-paused/resuming instance instead
        of the winner's committed transition.
        """
        deadline = datetime.now(UTC) + timedelta(seconds=self._resume_timeout)
        last_status: str | None = None
        while datetime.now(UTC) < deadline:
            async with self._session_factory() as poll_session:
                poll_repo = UserSandboxRepository(
                    poll_session, org_id=org_id, workspace_id=workspace_id
                )
                row = await poll_repo.get(record_id)
                if row is None:
                    return None
                if row.status in ("running", "paused", "failed", "terminated", "kill_pending"):
                    return row
                last_status = row.status
            await asyncio.sleep(0.5)
        raise SandboxError(
            f"sandbox lifecycle operation did not settle in {self._resume_timeout}s "
            f"(last observed status: {last_status!r}); retry shortly"
        )

    async def _await_resumed_by_winner(
        self,
        record_id: str,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str | None,
    ) -> Sandbox | None:
        """Race loser: wait for winner's resume transition to settle."""
        row = await self._await_stable_status(record_id, org_id=org_id, workspace_id=workspace_id)
        if row is None or row.status in ("failed", "terminated"):
            return None
        if row.status == "paused":
            async with self._session_factory() as session:
                repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
                return await self._resume_record(
                    session,
                    repo,
                    row,
                    org_id=org_id,
                    workspace_id=workspace_id,
                    user_id=user_id,
                )
        assert row.sandbox_id, "running row must have sandbox_id"
        sandbox_id = row.sandbox_id
        provider = self._provider_for_record(row)
        workdir = self.resolve_scope_workdir(
            provider=provider,
            workspace_id=workspace_id,
            scope_type=row.scope_type,
            scope_id=row.scope_id,
        )
        backend = await provider.connect(
            sandbox_id,
            workdir=workdir,
            user_sandbox_id=row.id,
            run_identity=self._run_identity(),
        )
        async with self._session_factory() as session:
            try:
                await self._apply_egress(
                    session,
                    backend,
                    provider=provider,
                    org_id=org_id,
                    workspace_id=workspace_id,
                    user_id=user_id,
                    sandbox_id=sandbox_id,
                    scope_type=row.scope_type,
                )
            except Exception:
                logger.error(
                    "Egress refresh failed for winner-resumed sandbox {}; terminating row",
                    sandbox_id,
                )
                with suppress(Exception):
                    await backend.close()
                repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
                await repo.mark_terminated(row.id)
                if self._exchange_host:
                    await self._revoke_egress(session, sandbox_id)
                raise
        return backend

    async def pause_idle(self) -> None:
        """Pause idle, unleased sandboxes (capable providers); kills otherwise."""
        if not self._pause_on_idle:
            await self.cleanup_expired()
            return
        async with self._session_factory() as session:
            candidates = await UserSandboxRepository.list_idle_to_pause_system(
                session, idle_ttl_seconds=self._idle_ttl_seconds
            )
            for record in candidates:
                scoped = UserSandboxRepository(
                    session,
                    org_id=record.org_id,
                    workspace_id=record.workspace_id,
                )
                if not await scoped.claim_pausing(
                    record.id, idle_ttl_seconds=self._idle_ttl_seconds
                ):
                    continue
                assert record.sandbox_id, "pausing row must have sandbox_id"
                provider = self._provider_for_record(record)
                if not provider.capabilities.pause:
                    await self._kill_record(session, scoped, record)
                    continue
                try:
                    await provider.pause(record.sandbox_id)
                    logger.info(
                        "Pause initiated for sandbox {}; reconciler will advance "
                        "to paused once provider confirms",
                        record.sandbox_id,
                    )
                except Exception as exc:
                    logger.warning(
                        "Pause failed for {}: {}; falling back to kill",
                        record.sandbox_id,
                        exc,
                    )
                    await self._kill_record(session, scoped, record)

    async def reap_paused(self) -> None:
        """Hard-kill paused rows past paused_ttl_seconds."""
        if self._paused_ttl_seconds <= 0:
            return
        async with self._session_factory() as session:
            expired = await UserSandboxRepository.list_paused_expired_system(
                session,
                paused_ttl_seconds=self._paused_ttl_seconds,
            )
            for record in expired:
                scoped = UserSandboxRepository(
                    session,
                    org_id=record.org_id,
                    workspace_id=record.workspace_id,
                )
                if not await scoped.claim_terminated_from_paused(
                    record.id, paused_ttl_seconds=self._paused_ttl_seconds
                ):
                    continue
                await self._kill_record(session, scoped, record)

    async def reconcile_transients(self, *, claim_timeout: int = 60) -> None:
        """Repair rows stuck in ``pausing``/``resuming`` by reading provider state."""
        async with self._session_factory() as session:
            rows = await UserSandboxRepository.list_transient_for_reconcile_system(
                session,
                claim_timeout=claim_timeout,
            )
            for record in rows:
                scoped = UserSandboxRepository(
                    session,
                    org_id=record.org_id,
                    workspace_id=record.workspace_id,
                )
                try:
                    if not record.sandbox_id:
                        logger.warning(
                            "Reconciler: transient row {} has no sandbox_id; skipping",
                            record.id,
                        )
                        await scoped.touch_provider_check(record.id)
                        continue
                    try:
                        provider = self._provider_for_record(record)
                        state = await provider.inspect_state(record.sandbox_id)
                    except Exception as exc:
                        logger.warning(
                            "Reconciler: inspect_state failed for {}: {}",
                            record.sandbox_id,
                            exc,
                        )
                        await scoped.touch_provider_check(record.id)
                        continue

                    if state is None:
                        logger.warning(
                            "Reconciler: provider reports {} gone (404 / NOT_FOUND); killing row",
                            record.sandbox_id,
                        )
                        await self._kill_record(session, scoped, record)
                        await scoped.touch_provider_check(record.id)
                        continue

                    if state == ProviderInstanceState.PAUSED:
                        await scoped.mark_paused(
                            record.id,
                            paused_at=datetime.now(UTC),
                            paused_ttl_seconds=self._paused_ttl_seconds,
                        )
                    elif state == ProviderInstanceState.RUNNING:
                        if (
                            record.status == "pausing"
                            and getattr(record, "cleanup_action", None) == "restart"
                        ):
                            req_at = getattr(record, "cleanup_requested_at", None)
                            if req_at is not None:
                                if req_at.tzinfo is None:
                                    req_at = req_at.replace(tzinfo=UTC)
                                req_age = (datetime.now(UTC) - req_at).total_seconds()
                            else:
                                req_age = 0.0
                            if req_age >= self._pause_attempt_grace_seconds:
                                await self._kill_record(session, scoped, record)
                        else:
                            last_active = (
                                record.last_activity_at.replace(tzinfo=UTC)
                                if record.last_activity_at.tzinfo is None
                                else record.last_activity_at
                            )
                            pause_idle_age = (datetime.now(UTC) - last_active).total_seconds()
                            if (
                                record.status == "pausing"
                                and pause_idle_age >= self._pause_attempt_grace_seconds
                            ):
                                logger.warning(
                                    "Reconciler: {} stuck pausing on no-op-pause backend "
                                    "(idle {}s >= grace {}s); killing instead of reverting",
                                    record.sandbox_id,
                                    int(pause_idle_age),
                                    self._pause_attempt_grace_seconds,
                                )
                                await self._kill_record(session, scoped, record)
                            else:
                                await scoped.mark_running(
                                    record.id,
                                    last_resumed_at=(
                                        datetime.now(UTC) if record.status == "resuming" else None
                                    ),
                                )
                    elif state == ProviderInstanceState.FAILED:
                        await scoped.mark_failed_from_transient(record.id)
                    elif state == ProviderInstanceState.TERMINATED:
                        await self._kill_record(session, scoped, record)
                    else:
                        logger.debug("Reconciler: {} still {}", record.sandbox_id, state.value)

                    await scoped.touch_provider_check(record.id)
                except Exception:
                    logger.opt(exception=True).warning(
                        "Reconciler: unexpected error reconciling {}",
                        record.id,
                    )

    @staticmethod
    async def _rollback_if_async(session: AsyncSession) -> None:
        rollback = getattr(session, "rollback", None)
        if inspect.iscoroutinefunction(rollback):
            with suppress(Exception):
                await rollback()

    async def _pause_record_for_restart(
        self,
        session: AsyncSession,
        scoped_repo: UserSandboxRepository,
        record: UserSandbox,
        *,
        prior_status: str | None = None,
        prior_paused_at: datetime | None = None,
    ) -> None:
        """Pause a sandbox for user restart so RootFS and /workspace are preserved."""
        record_id = record.id
        sandbox_id = record.sandbox_id
        assert sandbox_id, "restart pause target must have sandbox_id"
        provider = self._provider_for_record(record)
        now = datetime.now(UTC)
        effective_paused_at = (
            prior_paused_at if prior_status == "paused" and prior_paused_at is not None else now
        )

        async def _teardown_session_state() -> None:
            try:
                from cubeplex.sandbox.command_coordinator import kill_sandbox_commands

                async def _no_sandbox(_row: object) -> None:
                    return None

                await kill_sandbox_commands(session, record_id, get_sandbox=_no_sandbox)
            except Exception:
                logger.exception("failed to mark sandbox commands killed for {}", record_id)
                await self._rollback_if_async(session)
            with suppress(Exception):
                await self._finalize_managed_task_reset(
                    record,
                    sandbox_instance_id=sandbox_id,
                    now=datetime.now(UTC),
                )
            if self._exchange_host:
                await self._revoke_egress(session, sandbox_id)

        try:
            await provider.pause(sandbox_id)
        except (SandboxInstanceGoneError, SandboxNotFoundError):
            await _teardown_session_state()
            await scoped_repo.mark_terminated_from_restart(record_id)
            return
        except SandboxError as exc:
            try:
                conflict_state = await provider.inspect_state(sandbox_id)
            except Exception:
                logger.warning(
                    "Restart pause error for {} (will retry): {}",
                    sandbox_id,
                    exc,
                )
                await scoped_repo.mark_kill_pending(record_id)
                return
            if conflict_state is None or conflict_state in (
                ProviderInstanceState.FAILED,
                ProviderInstanceState.TERMINATED,
            ):
                await _teardown_session_state()
                await scoped_repo.mark_terminated_from_restart(record_id)
                return
            if conflict_state != ProviderInstanceState.PAUSED:
                await scoped_repo.mark_kill_pending(record_id)
                return
        except Exception as exc:
            logger.warning(
                "Failed to pause sandbox {} for restart (will retry on next loop): {}",
                sandbox_id,
                exc,
            )
            await scoped_repo.mark_kill_pending(record_id)
            return

        await _teardown_session_state()
        try:
            state = await provider.inspect_state(sandbox_id)
        except Exception:
            state = ProviderInstanceState.TRANSITIONAL

        if state is None or state in (
            ProviderInstanceState.FAILED,
            ProviderInstanceState.TERMINATED,
        ):
            await scoped_repo.mark_terminated_from_restart(record_id)
        elif state == ProviderInstanceState.PAUSED:
            await scoped_repo.mark_paused(
                record_id,
                paused_at=effective_paused_at,
                paused_ttl_seconds=self._paused_ttl_seconds,
            )
            logger.info("Paused sandbox {} for non-destructive restart", sandbox_id)
        else:
            await scoped_repo.mark_pausing_from_restart(record_id)
            logger.info(
                "Pause initiated for restart of {}; reconciler will advance to paused",
                sandbox_id,
            )

    async def _kill_record(
        self,
        session: AsyncSession,
        scoped_repo: UserSandboxRepository,
        record: UserSandbox,
        *,
        delete_on_success: bool = False,
    ) -> None:
        """Terminate remote instance, revoke egress, and mark DB row terminated."""
        record_id = record.id
        sandbox_id = record.sandbox_id
        should_delete = delete_on_success or record.cleanup_action == "delete"
        workspace_id = record.workspace_id
        scope_type = record.scope_type
        scope_id = record.scope_id
        assert sandbox_id, "kill target must have sandbox_id"
        provider = self._provider_for_record(record)
        killed = False
        try:
            await provider.terminate(sandbox_id, delete_volumes=should_delete)
            logger.info("Killed sandbox {} (delete_volumes={})", sandbox_id, should_delete)
            killed = True
        except Exception as exc:
            logger.warning(
                "Failed to kill sandbox {} (will retry on next loop): {}",
                sandbox_id,
                exc,
            )
        if killed:
            try:
                from cubeplex.sandbox.command_coordinator import kill_sandbox_commands

                async def _no_sandbox(_row: object) -> None:
                    return None

                await kill_sandbox_commands(session, record_id, get_sandbox=_no_sandbox)
            except Exception:
                logger.exception("failed to mark sandbox commands killed for {}", record_id)
                await self._rollback_if_async(session)
            await scoped_repo.mark_terminated(record_id, clear_sandbox_id=True)
            if should_delete:
                volume_key = build_sandbox_pvc_name(
                    self._volume_pvc_prefix,
                    workspace_id,
                    scope_type,
                    scope_id,
                )
                with suppress(Exception):
                    await provider.delete_volume(volume_key)
                await scoped_repo.soft_delete(record_id)
                if provider.name == "opensandbox":
                    logger.warning(
                        "UserSandbox {} soft-deleted after provider cleanup; volume {} is now "
                        "orphaned for operator reclamation",
                        record_id,
                        volume_key,
                    )
            if self._exchange_host and sandbox_id:
                await self._revoke_egress(session, sandbox_id)
        else:
            await scoped_repo.mark_kill_pending(record_id)


_sandbox_manager: SandboxManager | None = None


def init_sandbox_manager(
    session_factory: async_sessionmaker[AsyncSession],
    encryption_backend: EncryptionBackend,
    registry: ProviderRegistry | None = None,
) -> SandboxManager:
    """Initialize the global SandboxManager singleton."""
    global _sandbox_manager
    _sandbox_manager = SandboxManager(session_factory, encryption_backend, registry=registry)
    return _sandbox_manager


def get_sandbox_manager_or_none() -> SandboxManager | None:
    """Return the global SandboxManager singleton if initialized, else ``None``."""
    return _sandbox_manager


def get_sandbox_manager() -> SandboxManager:
    """Get the global SandboxManager instance.

    Returns:
        The SandboxManager singleton

    Raises:
        RuntimeError: If the manager hasn't been initialized
    """
    if _sandbox_manager is None:
        raise RuntimeError("SandboxManager not initialized. Call init_sandbox_manager() first.")
    return _sandbox_manager
