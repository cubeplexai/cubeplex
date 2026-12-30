"""One-shot CubePod release for sealed Studio generations. No automatic retries."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import String, cast, or_, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col

from cubeplex.models import Conversation, Creation
from cubeplex.models.background_task import BackgroundTask, BackgroundTaskEvent
from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Run
from cubeplex.models.sandbox_command import SandboxCommand
from cubeplex.models.steering_message import SteeringMessage
from cubeplex.models.user_sandbox import UserSandbox
from cubeplex.sandbox.base import SandboxError
from cubeplex.sandbox.provider import ProviderInstanceState, SandboxProvider
from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_project as project
from cubeplex.services import creation_resume as resume
from cubeplex.services.creation_rebuild import reconstruct
from cubeplex.services.creation_retention import Receipt, Registration, digest, identity, plan
from cubeplex.services.creation_store import patch
from cubeplex.services.creation_volumes import Inventory, require

FENCE = "retention_pending"


@dataclass(frozen=True)
class Times:
    terminal: datetime
    settled: datetime
    verified: datetime
    diagnostic: str | None = None


def due(row: Creation, t: Times, now: datetime) -> datetime:
    """Use independent terminal, settlement, and durable proof timestamps."""
    for value in (t.terminal, t.settled, t.verified):
        require(isinstance(value, datetime) and value.tzinfo and value <= now)
    start = max(t.terminal, t.settled, t.verified)
    if row.state == "delivered":
        return start + timedelta(minutes=5)
    if row.state == "cancelled":
        stop = datetime.fromisoformat(row.data["cancel"]["stopped_at"])
        require(stop <= now)
        return max(start, stop)
    require(row.state == "failed" and t.diagnostic and re.fullmatch("[0-9a-f]{64}", t.diagnostic))
    retry = row.data["failure"]["retryable"]
    require(type(retry) is bool)
    return start + (timedelta(hours=24) if retry else timedelta(minutes=30))


async def verify_archive(row: Creation) -> None:
    """Read all persisted chunks and reconstruct each file digest without a working PVC."""
    require(await resume.edit_status(row) == "editable")
    version = row.data["delivery"]["snapshot_id"]
    raw = await project._read(project._prefix(row), version.removeprefix("snap-"))
    doc = json.loads(raw)
    require(doc["source_id"] == row.id and doc["conversation_id"] == row.conversation_id)
    require(doc["project_pin"] == row.data["delivery"]["project_pin"])
    require(doc["files"].keys() == doc["parts"].keys())
    prefix = project._prefix(row) + doc["archive"] + "/"
    for name, (size, expected, _) in doc["files"].items():
        proof = hashlib.sha256()
        count = 0
        for key in doc["parts"][name]:
            chunk = await project._read(prefix, key)
            count += len(chunk)
            require(count <= size)
            proof.update(chunk)
        require(count == size and proof.hexdigest() == expected)


async def verify_delivery(db: AsyncSession, c: Creation) -> None:
    request = delivery.candidate_request(c.data["delivery"], c.data["intent"]["required_roles"])
    paths = await delivery._version_paths(db, c, request)
    require(await delivery._inspect_files(request, paths) == c.data["delivery"]["files"])
    await verify_archive(c)


@dataclass(frozen=True)
class Target:
    conversation: str
    creation: str
    sandbox: str
    registration: Registration


@dataclass(frozen=True)
class Evidence:
    receipt: Receipt
    times: Times


async def references(db: AsyncSession, c: Creation, b: UserSandbox, reg: Registration) -> None:
    # Deliberately check for references outside the owner's tenant too. Do not
    # project content, tools, or actor information from other conversations.
    cid = c.conversation_id
    root = await db.scalar(
        select(col(Run.id)).where(
            col(Run.conversation_id) == cid,
            col(Run.org_id) == c.org_id,
            col(Run.workspace_id) == c.workspace_id,
            col(Run.actor_user_id) == c.user_id,
            col(Run.run_id) == c.root_run_id,
            col(Run.execution_generation) == c.generation,
            col(Run.source_kind) == "user_message",
            col(Run.run_finished_at).is_not(None),
            col(Run.run_terminal_at).is_not(None),
        )
    )
    require(root)
    command = SandboxCommand
    checks = [
        select(col(UserSandbox.id)).where(
            col(UserSandbox.id) != b.id,
            col(UserSandbox.deleted_at).is_(None),
            or_(
                col(UserSandbox.scope_id) == b.scope_id,
                col(UserSandbox.sandbox_id) == b.sandbox_id,
                cast(col(UserSandbox.volumes_config), String).contains(
                    reg.work.name, autoescape=True
                ),
                cast(col(UserSandbox.volumes_config), String).contains(
                    reg.system.name, autoescape=True
                ),
            ),
        ),
        select(col(Creation.id)).where(
            col(Creation.id) != c.id,
            col(Creation.data)["project"]["scope_id"].as_string() == b.scope_id,
        ),
        select(col(Run.id)).where(
            col(Run.conversation_id) == cid,
            or_(col(Run.run_finished_at).is_(None), col(Run.execution_generation) != c.generation),
        ),
        select(col(BackgroundTask.id)).where(
            col(BackgroundTask.conversation_id) == cid,
            or_(
                col(BackgroundTask.finished_at).is_(None),
                col(BackgroundTask.execution_generation) != c.generation,
                col(BackgroundTask.state).not_in(["succeeded", "failed", "cancelled"]),
                col(BackgroundTask.result_readiness) == "pending",
            ),
        ),
        select(col(BackgroundTaskEvent.id)).where(
            col(BackgroundTaskEvent.conversation_id) == cid,
            col(BackgroundTaskEvent.state).not_in(["delivered", "discarded"]),
        ),
        select(col(SteeringMessage.id)).where(
            col(SteeringMessage.conversation_id) == cid,
            col(SteeringMessage.state).in_(["queued", "dispatched", "cancel_requested"]),
        ),
        select(col(command.id)).where(
            or_(
                col(command.conversation_id) == cid,
                col(command.user_sandbox_id) == b.id,
                col(command.sandbox_instance_id) == b.sandbox_id,
            ),
            or_(
                col(command.conversation_id) != cid,
                col(command.user_sandbox_id) != b.id,
                col(command.sandbox_instance_id).is_distinct_from(b.sandbox_id),
                col(command.started_by_user_id) != c.user_id,
                col(command.workspace_id) != c.workspace_id,
                col(command.org_id) != c.org_id,
                col(command.finished_at).is_(None),
                col(command.status).not_in(["exited", "killed", "not_started"]),
                col(command.log_state).in_(["pending", "retrying"]),
            ),
        ),
    ]
    for query in checks:
        if await db.scalar(query.limit(1)) is not None:
            raise ValueError("storage_reference_or_active_work")


async def locked(
    db: AsyncSession, t: Target, *, wait: bool = False
) -> tuple[Conversation, Creation, UserSandbox]:
    # Match creation finalization order. Never wait on a stale observation.
    v = await db.get(Conversation, t.conversation, with_for_update={"nowait": not wait})
    c = await db.get(Creation, t.creation, with_for_update={"nowait": not wait})
    box = await db.get(UserSandbox, t.sandbox, with_for_update={"nowait": not wait})
    if (
        not v
        or not c
        or not box
        or c.conversation_id != v.id
        or identity(c, box) != t.registration.identity
    ):
        raise ValueError("wrong_storage_owner")
    require(
        (box.user_id, box.workspace_id, box.org_id, box.scope_type, box.scope_id, box.provider)
        == (
            c.user_id,
            c.workspace_id,
            c.org_id,
            "conversation",
            project.project_scope(c),
            "cubepod",
        )
    )
    require((v.creator_user_id, v.workspace_id, v.org_id) == (c.user_id, c.workspace_id, c.org_id))
    return v, c, box


def utc() -> datetime:
    return datetime.now(UTC)


@dataclass(frozen=True)
class Controller:
    sessions: async_sessionmaker[AsyncSession]
    provider: SandboxProvider
    namespace: str
    cluster_uid: str
    prefix: str
    inventory: Callable[[], Awaitable[Inventory]]
    evidence: Callable[[Creation, UserSandbox, Registration], Awaitable[Evidence]]
    clock: Callable[[], datetime] = utc

    async def _review(
        self, db: AsyncSession, t: Target, v: Conversation, c: Creation, b: UserSandbox
    ) -> dict[str, Any]:
        reg = t.registration
        require(self.provider.name == "cubepod" and b.sandbox_id == reg.work.box)
        require(c.state in ("delivered", "cancelled", "failed") and not c.data.get("manual_hold"))
        require(not c.data.get("retry_open") and not c.data.get("retention_hold"))
        await references(db, c, b, reg)
        if c.state == "delivered":
            await verify_delivery(db, c)
        require(c.data.get("pending_hitl", []) == [])
        start = self.clock()
        report = await self.evidence(c.model_copy(deep=True), b.model_copy(deep=True), reg)
        r = report.receipt
        proof = None
        if (
            c.state == "delivered"
            and r.restored_box is None
            and r.restored_pvc_uid is None
            and r.restarted is False
        ):
            proof = await reconstruct(c, reg.identity)
        require(await self.provider.inspect_state(reg.work.box) == ProviderInstanceState.PAUSED)
        before = (await self.inventory()).verify(reg)
        await references(db, c, b, reg)
        now = self.clock()
        require(start <= r.observed_at <= now and now - start <= timedelta(seconds=30))
        deadline = due(c, report.times, now)
        require(now >= deadline and report.times.verified <= r.observed_at)
        require(report.times.settled <= r.observed_at and report.times.terminal <= r.observed_at)
        review = plan(
            c,
            v,
            b,
            reg,
            reg,
            r,
            namespace=self.namespace,
            cluster_uid=self.cluster_uid,
            pvc_prefix=self.prefix,
            now=now,
            max_age_seconds=30,
            expired_retry_at=deadline,
            rebuild=proof,
        )
        if review.blockers:
            raise ValueError(",".join(review.blockers))
        return {
            "binding": digest(asdict(reg)),
            "registration": asdict(reg),
            "before": before,
            "due": deadline.isoformat(),
            "usage": [r.usage_revision, r.usage_count, r.settlement],
            "diagnostic": report.times.diagnostic,
            "delivery": r.delivery_digest,
            "generation": c.generation,
            "state": c.state,
            "snapshot": r.archive,
            "rebuild": asdict(proof) if proof else None,
            "restored_box": r.restored_box,
            "restored_pvc": r.restored_pvc_uid,
            "times": [
                x.isoformat()
                for x in (report.times.terminal, report.times.settled, report.times.verified)
            ],
            "paused": b.paused_at.isoformat() if b.paused_at else None,
            "activity": b.last_activity_at.isoformat(),
        }

    async def release(self, t: Target) -> str:
        """Reserve durably before dispatch. Any later caller only observes convergence."""
        async with self.sessions.begin() as db:
            v, c, b = await locked(db, t)
            journal = c.data.get("storage_release")
            if journal is None:
                require(b.status == "paused")
                review = await self._review(db, t, v, c, b)
                journal = {
                    "review": review,
                    "phase": "pending",
                    "checked": self.clock().isoformat(),
                    "revision": c.revision + 1,
                }
                b.status = FENCE
                patch(c, storage_release=journal)
                owner = True
            else:
                owner = False
        if owner:
            async with self.sessions.begin() as db:
                v, c, b = await locked(db, t, wait=True)
                require(
                    c.data["storage_release"] == journal
                    and c.revision == journal["revision"]
                    and b.status == FENCE
                )
                # The durable local fence replaces paused. Provider pause is
                # independently confirmed again after the fresh receipt.
                paused = b.model_copy(update={"status": "paused"})
                try:
                    require(await self._review(db, t, v, c, paused) == journal["review"])
                except ValueError:
                    # This invocation owns the durable reservation and has not
                    # dispatched. Restore paused only on a known preflight veto.
                    b.status = "paused"
                    patch(c, storage_release=None, storage_veto=self.clock().isoformat())
                    return "hold"
                try:
                    async with asyncio.timeout(30):
                        await self.provider.terminate(t.registration.work.box, delete_volumes=True)
                except (TimeoutError, OSError, SandboxError):
                    return "pending"
        return await self.confirm(t)

    async def confirm(self, t: Target) -> str:
        """No provider mutation, including after a lost response or process restart."""
        async with self.sessions.begin() as db:
            v, c, b = await locked(db, t)
            journal = c.data["storage_release"]
            reg = t.registration
            require(
                self.provider.name == "cubepod"
                and (self.cluster_uid, self.namespace) == (reg.cluster_uid, reg.namespace)
            )
            require(journal["review"]["binding"] == digest(asdict(reg)))
            if journal["phase"] == "released":
                require(b.deleted_at and b.status == "terminated")
                return "released"
            require(journal["phase"] == "pending" and b.status == FENCE and b.deleted_at is None)
            require(v.execution_generation == c.generation == journal["review"]["generation"])
            require(b.cleanup_action is None and b.cleanup_requested_at is None)
            require(
                c.state == journal["review"]["state"]
                and not any(
                    c.data.get(k)
                    for k in (
                        "manual_hold",
                        "retention_hold",
                        "retry_open",
                        "cleanup_pending",
                        "preparing",
                        "snapshot_lease",
                        "pending_hitl",
                    )
                )
            )
            require(b.paused_at and b.paused_at.isoformat() == journal["review"]["paused"])
            require(b.last_activity_at.isoformat() == journal["review"]["activity"])
            require(not b.in_use_until or b.in_use_until <= self.clock())
            await references(db, c, b, reg)
            if await self.provider.inspect_state(reg.work.box) is not None:
                return "pending"
            inventory = await self.inventory()
            if not inventory.absent(reg, journal["review"]["before"]):
                return "pending"
            now = self.clock()
            b.status = "terminated"
            b.deleted_at = now
            patch(
                c,
                storage_release={
                    **journal,
                    "phase": "released",
                    "confirmed": now.isoformat(),
                    "proof": {
                        key: doc["metadata"]["resourceVersion"]
                        for key, doc in inventory.resources.items()
                    },
                },
            )
            return "released"
