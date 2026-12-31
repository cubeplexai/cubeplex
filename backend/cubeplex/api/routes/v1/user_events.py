"""User-scoped async event channel — SSE stream + mark-read."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.auth.dependencies import current_active_user, get_desktop_org_id
from cubeplex.db import get_session
from cubeplex.db.engine import async_session_maker
from cubeplex.models import User, Workspace
from cubeplex.repositories.user_event import UserEventRepository
from cubeplex.services.user_event_bus import UserEventBus
from cubeplex.utils.time import utc_isoformat

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/user", tags=["user-events"])

HEARTBEAT_INTERVAL_SEC = 30.0


def get_user_event_bus(request: Request) -> UserEventBus:
    bus: UserEventBus | None = getattr(request.app.state, "user_event_bus", None)
    if bus is None:
        raise HTTPException(status_code=503, detail="user event bus not initialized")
    return bus


@router.get("/events")
async def stream_user_events(
    user: Annotated[User, Depends(current_active_user)],
    bus: Annotated[UserEventBus, Depends(get_user_event_bus)],
    since: Annotated[str | None, Query()] = None,
) -> StreamingResponse:
    # Note: this endpoint deliberately does NOT take an `AsyncSession` via
    # Depends. SSE streams are long-lived (often idle), and pinning a session
    # for the connection lifetime would exhaust the SQLAlchemy pool under
    # concurrent clients. The replay block opens a short-lived session only
    # when needed and releases it before entering the live-stream loop.
    user_id = user.id
    desktop_org_id = get_desktop_org_id()

    async def _workspace_in_desktop_org(ws_id: str, cache: dict[str, bool]) -> bool:
        if desktop_org_id is None:
            return True
        cached = cache.get(ws_id)
        if cached is not None:
            return cached
        async with async_session_maker() as session:
            ws_org_id = (
                await session.execute(select(Workspace.org_id).where(Workspace.id == ws_id))  # type: ignore[call-overload]
            ).scalar_one_or_none()
        allowed = ws_org_id == desktop_org_id
        cache[ws_id] = allowed
        return allowed

    async def gen() -> AsyncIterator[bytes]:
        # Subscribe BEFORE the replay query so any event committed in the gap
        # between query-end and live-stream-start is captured by the bus queue
        # and deduped against the replay set by id. Without this, an event
        # committed in that micro-window is silently lost across reconnects.
        q, unsubscribe = bus.subscribe(user_id)
        ws_org_cache: dict[str, bool] = {}
        try:
            replay_ids: set[str] = set()
            # Drain the entire replay backlog page by page — a single 200-row
            # page would silently drop events past the limit. The cursor moves
            # forward each page; the loop ends when the DB returns < page_size
            # or 0 rows (no more matches).
            page_size = 200
            cursor_id: str | None = since
            while True:
                async with async_session_maker() as session:
                    # Short-lived session per page: never pin a pool slot
                    # while the SSE connection is idle in the live-stream loop.
                    repo = UserEventRepository(session)
                    if since is not None:
                        # Resume mode: events newer than client's last-seen id.
                        page = await repo.list_for_user(
                            user_id, since_id=cursor_id, limit=page_size, org_id=desktop_org_id
                        )
                    else:
                        # Fresh-connection mode: paginated unread events.
                        # Cursor advances by id within the unread set.
                        page = await repo.list_unread_for_user(
                            user_id, after_id=cursor_id, limit=page_size, org_id=desktop_org_id
                        )
                if not page:
                    break
                for row in page:
                    replay_ids.add(row.id)
                    yield _sse_format(
                        row.type.value,
                        {
                            "id": row.id,
                            "type": row.type.value,
                            "workspace_id": row.workspace_id,
                            "payload": row.payload,
                            "created_at": utc_isoformat(row.created_at),
                        },
                    )
                if len(page) < page_size:
                    break
                cursor_id = page[-1].id
            # Queue.get() is a plain coroutine that works safely with asyncio.wait_for.
            # CancelledError propagating through wait_for on client disconnect triggers
            # the finally block below, so no explicit is_disconnected() check is needed.
            while True:
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=HEARTBEAT_INTERVAL_SEC)
                except TimeoutError:
                    yield b": ping\n\n"
                    continue
                if ev.id in replay_ids:
                    continue  # already delivered via replay
                if ev.workspace_id is not None and not await _workspace_in_desktop_org(
                    ev.workspace_id, ws_org_cache
                ):
                    continue
                ev_type = ev.type_value
                yield _sse_format(
                    ev_type,
                    {
                        "id": ev.id,
                        "type": ev_type,
                        "workspace_id": ev.workspace_id,
                        "payload": ev.payload,
                        "created_at": ev.created_at_iso,
                    },
                )
        finally:
            unsubscribe()

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/events/{event_id}/read", status_code=204)
async def mark_event_read(
    event_id: str,
    user: Annotated[User, Depends(current_active_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Response:
    repo = UserEventRepository(session)
    try:
        row = await repo.mark_read(event_id, user.id, org_id=get_desktop_org_id())
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from exc
    if row is None:
        raise HTTPException(404, "event not found")
    await session.commit()
    return Response(status_code=204)


def _sse_format(event_type: str, data: dict) -> bytes:  # type: ignore[type-arg]
    return f"event: {event_type}\ndata: {json.dumps(data)}\n\n".encode()
