"""Fence an abandoned project preparation without touching a live sandbox."""

import hashlib
from datetime import UTC, datetime

from anyio import CapacityLimiter
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from cubeplex.db.engine import engine
from cubeplex.models import Creation
from cubeplex.repositories.user_sandbox import UserSandboxRepository
from cubeplex.services.creation_store import by_conversation, patch

# A long-running mount must never exhaust the API pool. Hold only a
# transaction-scoped liveness lock on this separate, bounded channel.
mount_slots = CapacityLimiter(2)
mount_holder = async_sessionmaker(
    create_async_engine(engine.url, poolclass=NullPool, connect_args={"connect_timeout": 10})
)


async def claim_mount(session: AsyncSession, token: str) -> bool:
    """A process exit releases this transaction lock. Never wait for another worker."""
    key = int.from_bytes(
        hashlib.sha256(("creation-mount:" + token).encode()).digest()[:8], "big", signed=True
    )
    return bool(await session.scalar(select(func.pg_try_advisory_xact_lock(key))))


async def verify_reservation(
    session: AsyncSession, cid: str, token: str, *, attached: bool = False
) -> Creation:
    """Fence dispatch in the reserve transaction, then record successful attachment."""
    from cubeplex.services.creation_project import ProjectError

    row = await by_conversation(session, cid, lock=True)
    lease = (row.data.get("preparing") or {}) if row else {}
    if (
        not row
        or row.state != "allocated"
        or row.data.get("mount_nonce") != token
        or not lease.get("guarded")
        or type(lease.get("reserved")) is not bool
        or lease.get("token") != token
        or not lease.get("provisioning")
        or lease.get("until", 0) <= datetime.now(UTC).timestamp()
    ):
        raise ProjectError("project_reservation_fenced")
    if attached:
        if not lease.get("reserved"):
            raise ProjectError("project_not_reserved")
        if not lease.get("instance_seen"):
            patch(row, preparing={**lease, "instance_seen": True})
    else:
        if lease.get("reserved"):
            raise ProjectError("project_duplicate_reservation")
        # Persist with the manager's scope placeholder, not after provider I/O.
        patch(row, preparing={**lease, "reserved": True})
    return row


async def recover_mount(session: AsyncSession, snapshot: Creation) -> bool:
    """Caller owns the short transaction. An expired timer alone proves nothing."""
    from cubeplex.services.creation_project import project_scope

    lease = snapshot.data.get("preparing") or {}
    token = lease.get("token")
    if (
        snapshot.state not in ("allocated", "stopping")
        or snapshot.root_run_id
        or not token
        or snapshot.data.get("mount_nonce") != token
        or type(lease.get("reserved")) is not bool
        or not lease.get("guarded")
        or not lease.get("provisioning")
        or lease.get("until", 0) > datetime.now(UTC).timestamp()
        or not await claim_mount(session, token)
    ):
        return False
    row = await by_conversation(session, snapshot.conversation_id, lock=True)
    if (
        not row
        or row.state not in ("allocated", "stopping")
        or row.root_run_id
        or row.id != snapshot.id
        or row.data.get("mount_nonce") != token
        or row.data.get("project")
        or row.data.get("dispatch_count")
        or row.data.get("usage")
        or row.data.get("preparing") != lease
    ):
        return False
    # Same row lock as verify_reservation. Even a disconnected holder that
    # wakes up later cannot create a sandbox after this check and commit.
    active = await UserSandboxRepository(
        session, org_id=row.org_id, workspace_id=row.workspace_id
    ).get_active_by_scope(scope_type="conversation", scope_id=project_scope(row))
    if lease.get("reserved") and not lease.get("instance_seen"):
        # A placeholder can be reaped before a remote create returns. Observe
        # a real instance before trusting its later removal.
        if (
            active
            and active.status in ("running", "paused")
            and active.sandbox_id
            and not active.sandbox_id.startswith("pending-")
        ):
            patch(row, preparing={**lease, "instance_seen": True})
        return False
    if active is not None and (
        active.status != "terminated"
        or active.cleanup_action is not None
        or active.sandbox_id is not None
    ):
        return False
    patch(
        row,
        preparing=None,
        mount_recovery={"at": datetime.now(UTC).isoformat(), "reason": "owner_gone_scope_inactive"},
    )
    return True
