"""Transaction boundaries for exclusive workspace creations."""

import hashlib
import json
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import HTTPException
from pydantic import StringConstraints
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from cubeplex.auth.context import RequestContext
from cubeplex.models import Conversation, Creation
from cubeplex.repositories import ConversationParticipantRepository, ConversationRepository

CreationKey = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")]
TERMINAL = frozenset({"failed", "cancelled", "delivered"})


def patch(row: Creation, **fields: Any) -> None:
    row.data = {**row.data, **fields}
    row.revision += 1
    row.updated_at = datetime.now(UTC)


async def by_conversation(
    session: AsyncSession, conversation_id: str, *, lock: bool = False
) -> Creation | None:
    query = select(Creation).where(col(Creation.conversation_id) == conversation_id)
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    row: Creation | None = await session.scalar(query)
    return row


def owner(row: Creation, ctx: RequestContext) -> None:
    if (row.workspace_id, row.org_id, row.user_id) != (ctx.workspace_id, ctx.org_id, ctx.user.id):
        raise HTTPException(404, "Creation not found")


def conversations(session: AsyncSession, ctx: RequestContext) -> ConversationRepository:
    return ConversationRepository(
        session, org_id=ctx.org_id, workspace_id=ctx.workspace_id, user_id=ctx.user.id
    )


async def _find(
    session: AsyncSession, ctx: RequestContext, key: str, *, lock: bool = False
) -> Creation | None:
    query = (
        select(Creation)
        .where(
            col(Creation.org_id) == ctx.org_id,
            col(Creation.workspace_id) == ctx.workspace_id,
            col(Creation.user_id) == ctx.user.id,
            col(Creation.key) == key,
        )
        .execution_options(populate_existing=True)
    )

    if lock:
        query = query.with_for_update()
    row: Creation | None = await session.scalar(query)
    return row


async def lookup(
    session: AsyncSession, ctx: RequestContext, key: str, *, lock: bool = False
) -> Creation:
    row = await _find(session, ctx, key, lock=lock)
    if row is None or not await conversations(session, ctx).get_by_id(row.conversation_id):
        raise HTTPException(404, "Creation not found")
    return row


async def allocate(
    session: AsyncSession,
    ctx: RequestContext,
    key: str,
    *,
    topic_id: str | None = None,
    title: str = "",
    draft: bool = False,
) -> Conversation:
    # Serialize only competing allocations, including before the first row exists.
    namespace = json.dumps(["creation", ctx.workspace_id, ctx.user.id, key])
    lock_id = int.from_bytes(hashlib.sha256(namespace.encode()).digest()[:8], "big", signed=True)
    await session.execute(select(func.pg_advisory_xact_lock(lock_id)))
    repo = conversations(session, ctx)
    inputs = {"title": title, "draft": draft, "topic_id": topic_id}
    existing = await _find(session, ctx, key)
    if existing:
        conv = await repo.get_by_id(existing.conversation_id)
        if not conv:
            raise HTTPException(404, "Creation unavailable")
        if existing.data.get("allocation") != inputs:
            raise HTTPException(409, "Creation key already bound to another intent")
        return conv

    conversation = await repo.create(title, draft=True, topic_id=topic_id, commit=False)
    if topic_id:
        participants = ConversationParticipantRepository(
            session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
        )
        await participants.ensure_participant(conversation.id, ctx.user.id)
    session.add(
        Creation(
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
            user_id=ctx.user.id,
            key=key,
            conversation_id=conversation.id,
            data={"allocation": inputs},
        )
    )
    await session.commit()
    await session.refresh(conversation)
    return conversation


async def record_stop(
    session: AsyncSession,
    ctx: RequestContext,
    conversation_id: str,
    *,
    key: str | None,
    generation: int,
    pending: bool,
    now: datetime,
) -> bool:
    """Check the binding inside the transaction that locked and closed the conversation."""
    row = await by_conversation(session, conversation_id, lock=True)
    if row is None:
        if key is not None:
            raise HTTPException(409, "Not an exclusive creation")
        return pending
    owner(row, ctx)
    if key != row.key or generation != (row.generation or 0):
        raise HTTPException(409, "Creation or generation changed")
    if row.state == "cancelled":
        return pending
    if row.state in TERMINAL:
        raise HTTPException(409, "Creation already finalized")
    lease = row.data.get("preparing") or {}
    pending = pending or bool(lease.get("provisioning")) or lease.get("until", 0) > now.timestamp()
    if row.state == "stopping" and pending:
        return pending
    stamp = now.isoformat()
    cancel = dict(row.data.get("cancel") or {"accepted_at": stamp, "effective_at": stamp})
    cancel.setdefault("usage_sequence", row.data.get("dispatch_count", 0))
    if not pending:
        cancel["stopped_at"] = stamp
    row.generation = generation
    row.state = "stopping" if pending else "cancelled"
    patch(row, cancel=cancel, pending_hitl=[], cleanup_pending=pending)
    return pending


async def reject_unbound_control(
    session: AsyncSession, ctx: RequestContext, conversation_id: str
) -> None:
    row = await by_conversation(session, conversation_id)
    if row is not None:
        owner(row, ctx)
        raise HTTPException(409, "Use the creation's bound stop-all control")
