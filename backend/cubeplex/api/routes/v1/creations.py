"""Actor-scoped reads of durable creation receipts."""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query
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
    return {
        **({"progress": current_progress(row)} if "progress" in row.data else {}),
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
