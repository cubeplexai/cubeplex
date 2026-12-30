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


def _unstarted_video(row: Creation, now: float) -> bool:
    d = row.data
    lease = d.get("preparing") or {}
    until = lease.get("until")
    return (
        row.state == "allocated"
        and not row.root_run_id
        and not row.generation
        and (d.get("intent") or {}).get("skill") == "finance-report-video"
        and isinstance(lease.get("token"), str)
        and bool(lease["token"])
        and lease["token"] == d.get("mount_nonce")
        and lease.get("guarded") is True
        and lease.get("provisioning") is True
        and lease.get("reserved") is True
        and not lease.get("instance_seen")
        and isinstance(until, (int, float))
        and not isinstance(until, bool)
        and 0 < until < now
        and not any(
            d.get(k)
            for k in (
                "project",
                "skill",
                "active_runs",
                "usage",
                "dispatch_count",
                "failure",
                "cancel",
                "delivery",
                "manual_hold",
                "cleanup_pending",
                "mount_recovery",
                "pending_hitl",
                "pending_notices",
                "pending_background",
            )
        )
    )


async def close_expired_start(session: AsyncSession, snapshot: Creation) -> bool:
    """End an unadmitted attempt, never retry a provider create of uncertain outcome.

    Keep the nonce for independent resource reconciliation. A late CubePod response
    cannot enter the project: verify_reservation checks state under this same lock.
    Billing still requires the normal independent refresh_usage coverage checks.
    """
    from sqlmodel import col

    from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Run
    from cubeplex.services.creation_project import project_scope

    now = datetime.now(UTC).timestamp()
    if not _unstarted_video(snapshot, now):
        return False
    # populate_existing may replace the snapshot in place.
    identity = snapshot.id, snapshot.revision, snapshot.data["mount_nonce"]
    if not await claim_mount(session, identity[2]):
        return False
    row = await by_conversation(session, snapshot.conversation_id, lock=True)
    if (
        not row
        or not _unstarted_video(row, now)
        or (row.id, row.revision, row.data["mount_nonce"]) != identity
    ):
        return False
    if (
        await session.scalar(
            select(col(Run.id)).where(col(Run.conversation_id) == row.conversation_id).limit(1)
        )
        is not None
    ):
        return False
    active = await UserSandboxRepository(
        session, org_id=row.org_id, workspace_id=row.workspace_id
    ).get_active_by_scope(scope_type="conversation", scope_id=project_scope(row))
    if active is not None:
        return False
    row.state = "failed"
    patch(
        row,
        preparing=None,
        mount_recovery={"reason": "unadmitted_start_expired", "at": datetime.now(UTC).isoformat()},
        failure={
            "code": "project_unavailable",
            "retryable": False,
            "attempt_id": identity[2],
            "attribution": "platform",
        },
    )
    return True
