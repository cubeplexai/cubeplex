"""Desktop device management REST API and Local Bridge WebSocket endpoint."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import (
    APIRouter,
    Body,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    status,
)
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.auth.dependencies import current_active_user, get_desktop_org_id
from cubeplex.db import get_session
from cubeplex.desktop.gateway import handle_desktop_bridge_ws
from cubeplex.desktop.registry import DesktopDeviceRouter
from cubeplex.models import OrganizationMembership, User
from cubeplex.models.desktop import DesktopDevice, DesktopSession
from cubeplex.utils.time import utc_isoformat

me_desktop_router = APIRouter(prefix="/me/desktop/devices", tags=["desktop-devices"])
bridge_ws_router = APIRouter(prefix="/desktop/bridge", tags=["desktop-bridge"])


class DesktopDeviceOut(BaseModel):
    id: str
    org_id: str
    name: str
    platform: str
    arch: str
    app_version: str
    status: str
    capabilities: dict[str, Any]
    authorized_roots: list[dict[str, Any]]
    last_seen_at: str | None


class RenameDesktopDeviceIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("Device name must not be blank")
        return stripped


def _get_router_from_request(request: Request) -> DesktopDeviceRouter | None:
    return getattr(request.app.state, "desktop_device_router", None)


async def _allowed_org_ids_for_user(
    user: User,
    session: AsyncSession,
    *,
    requested_org_id: str | None = None,
) -> list[str]:
    """Resolve allowed org IDs for `/me/desktop/devices`.

    Desktop Bearer sessions are strictly pinned to ``desktop_org_id``.
    Browser sessions may specify ``org_id`` (validated against membership) or
    omit it to manage devices across all organizations the user belongs to.
    """
    desktop_org_id = get_desktop_org_id()
    if desktop_org_id is not None:
        if requested_org_id is not None and requested_org_id != desktop_org_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Desktop session is scoped to a different organization",
            )
        return [desktop_org_id]

    member_orgs = list(
        (
            await session.execute(
                select(OrganizationMembership.org_id).where(  # type: ignore[call-overload]
                    OrganizationMembership.user_id == user.id
                )
            )
        )
        .scalars()
        .all()
    )
    if requested_org_id is not None:
        if requested_org_id not in member_orgs:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You are not a member of the requested organization",
            )
        return [requested_org_id]
    return member_orgs


async def _serialize_device(
    device: DesktopDevice,
    router: DesktopDeviceRouter | None,
) -> DesktopDeviceOut:
    effective_status = device.status
    if effective_status != "revoked" and router is not None:
        effective_status = "online" if await router.is_device_online(device.id) else "offline"
    return DesktopDeviceOut(
        id=device.id,
        org_id=device.org_id,
        name=device.name,
        platform=device.platform,
        arch=device.arch,
        app_version=device.app_version,
        status=effective_status,
        capabilities=dict(device.capabilities_json or {}),
        authorized_roots=list(device.authorized_roots_json or []),
        last_seen_at=utc_isoformat(device.last_seen_at) if device.last_seen_at else None,
    )


@me_desktop_router.get("", response_model=list[DesktopDeviceOut])
async def list_my_desktop_devices(
    request: Request,
    user: Annotated[User, Depends(current_active_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    org_id: Annotated[str | None, Query()] = None,
) -> list[DesktopDeviceOut]:
    allowed_orgs = await _allowed_org_ids_for_user(user, session, requested_org_id=org_id)
    if not allowed_orgs:
        return []
    stmt = (
        select(DesktopDevice)
        .where(
            DesktopDevice.user_id == user.id,  # type: ignore[arg-type]
            DesktopDevice.org_id.in_(allowed_orgs),  # type: ignore[attr-defined]
            DesktopDevice.status != "revoked",  # type: ignore[arg-type]
        )
        .order_by(DesktopDevice.created_at.desc())  # type: ignore[attr-defined]
    )
    devices = (await session.execute(stmt)).scalars().all()
    router = _get_router_from_request(request)
    return [await _serialize_device(d, router) for d in devices]


@me_desktop_router.patch("/{device_id}", response_model=DesktopDeviceOut)
async def rename_my_desktop_device(
    device_id: str,
    body: Annotated[RenameDesktopDeviceIn, Body()],
    request: Request,
    user: Annotated[User, Depends(current_active_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopDeviceOut:
    allowed_orgs = await _allowed_org_ids_for_user(user, session)
    if not allowed_orgs:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Desktop device not found"
        )
    device = (
        (
            await session.execute(
                select(DesktopDevice).where(
                    DesktopDevice.id == device_id,  # type: ignore[arg-type]
                    DesktopDevice.user_id == user.id,  # type: ignore[arg-type]
                    DesktopDevice.org_id.in_(allowed_orgs),  # type: ignore[attr-defined]
                    DesktopDevice.status != "revoked",  # type: ignore[arg-type]
                )
            )
        )
        .scalars()
        .first()
    )
    if device is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Desktop device not found"
        )
    device.name = body.name
    device.updated_at = datetime.now(UTC)
    await session.commit()
    await session.refresh(device)
    return await _serialize_device(device, _get_router_from_request(request))


@me_desktop_router.delete("/{device_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_my_desktop_device(
    device_id: str,
    request: Request,
    user: Annotated[User, Depends(current_active_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Response:
    allowed_orgs = await _allowed_org_ids_for_user(user, session)
    if not allowed_orgs:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Desktop device not found"
        )
    device = (
        (
            await session.execute(
                select(DesktopDevice).where(
                    DesktopDevice.id == device_id,  # type: ignore[arg-type]
                    DesktopDevice.user_id == user.id,  # type: ignore[arg-type]
                    DesktopDevice.org_id.in_(allowed_orgs),  # type: ignore[attr-defined]
                )
            )
        )
        .scalars()
        .first()
    )
    if device is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Desktop device not found"
        )

    now = datetime.now(UTC)
    device.status = "revoked"
    device.updated_at = now
    await session.execute(
        update(DesktopSession)
        .where(
            DesktopSession.device_id == device.id,  # type: ignore[arg-type]
            DesktopSession.revoked_at.is_(None),  # type: ignore[union-attr]
        )
        .values(revoked_at=now)
    )
    await session.commit()

    router = _get_router_from_request(request)
    if router is not None:
        await router.mark_offline(device.id)
        await router.disconnect_device(device.id, reason="revoked")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@bridge_ws_router.websocket("/ws")
async def desktop_bridge_ws(websocket: WebSocket) -> None:
    router: DesktopDeviceRouter | None = getattr(websocket.app.state, "desktop_device_router", None)
    if router is None:
        await websocket.close(code=1011, reason="Desktop bridge router unavailable")
        return
    run_manager = getattr(websocket.app.state, "run_manager", None)
    await handle_desktop_bridge_ws(websocket, router=router, run_manager=run_manager)
