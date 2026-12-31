"""Actor-scoped reads of durable creation receipts."""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.auth.context import RequestContext
from cubeplex.auth.dependencies import require_member
from cubeplex.db import get_session
from cubeplex.models import Creation
from cubeplex.services.creation_controls import (
    pause_storyboard_review,
    refresh_activity,
    refresh_controls,
    refresh_usage,
)
from cubeplex.services.creation_store import TERMINAL, lookup
from cubeplex.services.creation_usage import usage_page, usage_summary
from cubeplex.services.storyboard_progress import current_progress
from cubeplex.services.storyboard_runtime import Answer, decide, read_script

router = APIRouter(prefix="/ws/{workspace_id}/creations", tags=["creations"])


@router.get("/{key}")
async def creation_status(
    key: str,
    session: Annotated[AsyncSession, Depends(get_session)],
    ctx: Annotated[RequestContext, Depends(require_member)],
    include_edit_status: bool = False,
) -> dict[str, Any]:
    if include_edit_status:
        from cubeplex.services.creation_resume import edit_binding, edit_status

        with session.no_autoflush:
            row = await lookup(session, ctx, key)
            before = edit_binding(row)
            result = await edit_status(row) if before else "unavailable"
            # lookup refreshes even when SQLAlchemy returns the same identity.
            row = await lookup(session, ctx, key)
            if before != edit_binding(row):
                result = "unavailable"
            return {**_status(row), "edit_status": result}

    row = await lookup(session, ctx, key)
    if row.state == "allocated" and row.data.get("preparing"):
        from cubeplex.services.creation_recovery import close_expired_start

        if await close_expired_start(session, row):
            await session.commit()
        return _status(await refresh_usage(session, ctx, key))
    if row.state in ("running", "waiting_input", "stopping"):
        from cubeplex.services.creation_delivery import reconcile_creation

        cid = row.conversation_id
        await refresh_controls(session, ctx, cid)
        await refresh_activity(session, ctx, cid)
        await session.commit()
        await reconcile_creation(cid)
    row = await refresh_usage(session, ctx, key)
    return _status(row)


def _status(row: Creation) -> dict[str, Any]:
    terminal = row.state in TERMINAL
    progress = current_progress(row) if "progress" in row.data else None
    return {
        **({"progress": progress, "stage_key": progress["stage_key"]} if progress else {}),
        "usage": usage_summary(row),
        "active_runs": [] if terminal else row.data.get("active_runs", []),
        "pending_background": 0 if terminal else row.data.get("pending_background", 0),
        "pending_notices": 0 if terminal else row.data.get("pending_notices", 0),
        "answers": {
            q: {"run_id": a["run_id"], "answered_at": a["answered_at"]}
            for q, a in row.data.get("answers", {}).items()
        },
        "key": row.key,
        "revision": row.revision,
        "conversation_id": row.conversation_id,
        "exclusive": True,
        "assets": row.data.get("assets", {}),
        "generation": row.generation,
        "root_run_id": row.root_run_id,
        "state": row.state,
        "cleanup_pending": row.data.get("cleanup_pending", False),
        "pending_hitl": row.data.get("pending_hitl", []),
        "failure": row.data.get("failure"),
        "cancel": row.data.get("cancel"),
        "skill": row.data.get("skill"),
        "delivery": row.data.get("delivery"),
    }


@router.post("/{key}/pause-review")
async def creation_pause_review(
    key: str,
    session: Annotated[AsyncSession, Depends(get_session)],
    ctx: Annotated[RequestContext, Depends(require_member)],
    question_id: Annotated[str, Query(min_length=1, max_length=160)],
    run_id: Annotated[str, Query(min_length=1, max_length=160)],
) -> dict[str, Any]:
    return await pause_storyboard_review(session, ctx, key, question_id=question_id, run_id=run_id)


@router.get("/{key}/usage")
async def creation_usage(
    key: str,
    session: Annotated[AsyncSession, Depends(get_session)],
    ctx: Annotated[RequestContext, Depends(require_member)],
    revision: Annotated[int | None, Query(ge=0)] = None,
    cursor: Annotated[str | None, Query(max_length=160)] = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
) -> dict[str, Any]:
    row = await refresh_usage(session, ctx, key)
    try:
        return usage_page(row, revision=revision, cursor=cursor, limit=limit)
    except ValueError as exc:
        raise HTTPException(409, "Invalid creation usage revision or cursor") from exc


@router.post("/{key}/answer-review")
async def creation_answer_review(
    key: str,
    answer: Answer,
    request: Request,
    session: Annotated[AsyncSession, Depends(get_session)],
    ctx: Annotated[RequestContext, Depends(require_member)],
) -> dict[str, Any]:
    from datetime import UTC, datetime

    from cubeplex.services.conversation_execution import (
        ConversationExecutionService,
        ExecutionConflictError,
    )
    from cubeplex.services.creation_store import record_stop
    from cubeplex.services.execution_signals import signal_stopped_runs

    stopped = None
    if answer.decision == "deny":
        # Take conversation/admission locks before the creation lock, just
        # like stop-all. A stale card rolls back the entire close transaction.
        snapshot = await lookup(session, ctx, key)
        if answer.question_id in snapshot.data.get("answers", {}):
            return decide(snapshot, answer)
        generation = snapshot.generation or 0
        now = datetime.now(UTC)
        try:
            stopped = await ConversationExecutionService(
                session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
            ).close_generation(
                conversation_id=snapshot.conversation_id,
                actor_user_id=ctx.user.id,
                execution_generation=generation,
                now=now,
            )
        except (LookupError, ExecutionConflictError) as exc:
            raise HTTPException(409, "Review changed") from exc
    row = await lookup(session, ctx, key, lock=True)
    receipt = decide(row, answer)
    if stopped:
        await session.flush()
        await record_stop(
            session,
            ctx,
            row.conversation_id,
            key=key,
            generation=generation,
            pending=stopped.cleanup_pending,
            now=now,
        )
    await session.commit()
    if stopped:
        await signal_stopped_runs(
            request.app.state.run_manager,
            conversation_id=row.conversation_id,
            run_ids=stopped.run_ids,
            user_id=ctx.user.id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
        )
    return receipt


@router.get("/{key}/script")
async def creation_script(
    key: str,
    snapshot_id: Annotated[str, Query(min_length=1, max_length=160)],
    session: Annotated[AsyncSession, Depends(get_session)],
    ctx: Annotated[RequestContext, Depends(require_member)],
) -> Response:
    row = await lookup(session, ctx, key)
    delivery = row.data.get("delivery") or {}
    pin = delivery.get("script_data") or {}
    if (
        row.state != "delivered"
        or delivery.get("snapshot_id") != snapshot_id
        or pin.get("snapshot_id") != snapshot_id
        or pin.get("delivery_id") != delivery.get("id")
        or pin.get("sha256") != (row.data.get("approved_script") or {}).get("sha256")
    ):
        raise HTTPException(404, "Script not found")
    data = await read_script(row)
    return Response(
        content=data,
        media_type="application/json",
        headers={
            "Cache-Control": "private, no-store",
            "Content-Disposition": 'attachment; filename="script_data.json"',
        },
    )
