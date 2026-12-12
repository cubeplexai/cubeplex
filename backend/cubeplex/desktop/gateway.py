"""WebSocket gateway for outbound Desktop Local Bridge connections."""

from __future__ import annotations

import asyncio
import json
import uuid
from contextlib import suppress
from datetime import UTC, datetime
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from loguru import logger
from pydantic import ValidationError
from sqlalchemy import update

from cubeplex.auth.desktop import decode_desktop_access_token
from cubeplex.db.engine import async_session_maker
from cubeplex.desktop.protocol import (
    CapabilitiesUpdateFrame,
    EmergencyStopFrame,
    HelloFrame,
    PingFrame,
    PongFrame,
    RpcChunkFrame,
    RpcResponseFrame,
    parse_client_frame,
)
from cubeplex.desktop.registry import DEFAULT_ONLINE_TTL_SECONDS, DesktopDeviceRouter
from cubeplex.models.desktop import DesktopDevice
from cubeplex.repositories.desktop import DesktopAuthRepository


def _extract_bearer_token(websocket: WebSocket) -> str | None:
    auth_header = websocket.headers.get("authorization") or websocket.headers.get("Authorization")
    if not auth_header:
        return None
    parts = auth_header.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


async def _authenticate_ws(websocket: WebSocket) -> tuple[str, str, str] | None:
    """Validate Bearer desktop JWT and active DB session/device.

    Returns ``(device_id, user_id, org_id)`` on success, or ``None`` if invalid.
    """
    token = _extract_bearer_token(websocket)
    if not token:
        return None
    claims = decode_desktop_access_token(token)
    if claims is None:
        return None
    async with async_session_maker() as session:
        repo = DesktopAuthRepository(session)
        pair = await repo.get_active_session_and_device(
            session_id=claims.session_id,
            user_id=claims.user_id,
            org_id=claims.org_id,
            device_id=claims.device_id,
        )
        if pair is None:
            return None
        _, device = pair
        if device.id != claims.device_id or device.status == "revoked":
            return None
        return device.id, device.user_id, device.org_id


async def _update_device_record(
    device_id: str,
    *,
    status: str | None = None,
    app_version: str | None = None,
    platform: str | None = None,
    arch: str | None = None,
    capabilities_json: dict[str, Any] | None = None,
    authorized_roots_json: list[dict[str, Any]] | None = None,
) -> None:
    values: dict[str, Any] = {
        "last_seen_at": datetime.now(UTC),
        "updated_at": datetime.now(UTC),
    }
    if status is not None:
        values["status"] = status
    if app_version is not None:
        values["app_version"] = app_version
    if platform is not None:
        values["platform"] = platform
    if arch is not None:
        values["arch"] = arch
    if capabilities_json is not None:
        values["capabilities_json"] = capabilities_json
    if authorized_roots_json is not None:
        values["authorized_roots_json"] = authorized_roots_json

    async with async_session_maker() as session:
        stmt = (
            update(DesktopDevice)
            .where(
                DesktopDevice.id == device_id,  # type: ignore[arg-type]
                DesktopDevice.status != "revoked",  # type: ignore[arg-type]
            )
            .values(**values)
        )
        await session.execute(stmt)
        await session.commit()


async def handle_desktop_bridge_ws(
    websocket: WebSocket,
    *,
    router: DesktopDeviceRouter,
    run_manager: Any | None = None,
) -> None:
    """Serve a single authenticated Desktop Local Bridge WebSocket connection."""
    auth_info = await _authenticate_ws(websocket)
    if auth_info is None:
        await websocket.close(code=4401, reason="Unauthorized desktop session")
        return

    device_id, user_id, org_id = auth_info
    gateway_id = f"gw-{uuid.uuid4().hex[:12]}"
    await websocket.accept()

    in_flight_requests: dict[str, str] = {}  # request_id -> run_id
    known_run_ids: set[str] = set()
    stop_event = asyncio.Event()

    await router.mark_online(
        device_id, gateway_id=gateway_id, ttl_seconds=DEFAULT_ONLINE_TTL_SECONDS
    )
    await _update_device_record(device_id, status="online")
    logger.info(
        "[desktop-bridge] connected device={} user={} org={} gw={}",
        device_id,
        user_id,
        org_id,
        gateway_id,
    )

    async def _redis_to_ws() -> None:
        async with router.subscribe_device_requests(device_id) as pubsub:
            while not stop_event.is_set():
                msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
                if msg is None:
                    continue
                raw_data = msg.get("data")
                if raw_data is None:
                    continue
                payload_str = raw_data.decode() if isinstance(raw_data, bytes) else str(raw_data)
                try:
                    payload = json.loads(payload_str)
                except json.JSONDecodeError:
                    continue

                frame_type = payload.get("type")
                if frame_type == "disconnect":
                    reason = str(payload.get("reason") or "revoked")
                    with suppress(Exception):
                        await websocket.close(code=4001, reason=reason)
                    stop_event.set()
                    return
                if frame_type == "rpc.request":
                    req_id = payload.get("request_id")
                    run_id = payload.get("run_id")
                    if isinstance(req_id, str) and isinstance(run_id, str):
                        in_flight_requests[req_id] = run_id
                        known_run_ids.add(run_id)
                await websocket.send_text(payload_str)

    async def _ws_to_redis() -> None:
        try:
            while not stop_event.is_set():
                raw_text = await websocket.receive_text()
                try:
                    raw_obj = json.loads(raw_text)
                    if not isinstance(raw_obj, dict):
                        continue
                    frame = parse_client_frame(raw_obj)
                except (json.JSONDecodeError, ValidationError):
                    logger.warning("[desktop-bridge] ignoring malformed frame from {}", device_id)
                    continue

                await router.mark_online(
                    device_id,
                    gateway_id=gateway_id,
                    ttl_seconds=DEFAULT_ONLINE_TTL_SECONDS,
                )

                if isinstance(frame, HelloFrame):
                    if frame.device_id != device_id:
                        await websocket.close(code=4403, reason="Device ID mismatch")
                        stop_event.set()
                        return
                    await _update_device_record(
                        device_id,
                        status="online",
                        app_version=frame.app_version,
                        platform=frame.platform,
                        arch=frame.arch,
                        capabilities_json=frame.capabilities.model_dump(),
                        authorized_roots_json=[r.model_dump() for r in frame.authorized_roots],
                    )
                elif isinstance(frame, CapabilitiesUpdateFrame):
                    await _update_device_record(
                        device_id,
                        capabilities_json=frame.capabilities.model_dump(),
                        authorized_roots_json=[r.model_dump() for r in frame.authorized_roots],
                    )
                elif isinstance(frame, PingFrame):
                    await websocket.send_text(PongFrame(ts=frame.ts).model_dump_json())
                elif isinstance(frame, RpcChunkFrame):
                    if frame.request_id in in_flight_requests:
                        await router.publish_rpc_event(frame.request_id, frame)
                elif isinstance(frame, RpcResponseFrame):
                    if frame.request_id in in_flight_requests:
                        in_flight_requests.pop(frame.request_id, None)
                        await router.publish_rpc_event(frame.request_id, frame)
                elif isinstance(frame, EmergencyStopFrame):
                    # Fail all currently in-flight RPCs on this device immediately.
                    for req_id in list(in_flight_requests.keys()):
                        in_flight_requests.pop(req_id, None)
                        await router.fail_pending_request(
                            req_id,
                            code="USER_ABORTED",
                            message="Aborted by user kill switch",
                        )
                    # Cancel only runs that were actually dispatched to this device.
                    target_runs = (
                        [rid for rid in frame.run_ids if rid in known_run_ids]
                        if frame.run_ids
                        else list(known_run_ids)
                    )
                    if run_manager is not None:
                        cancel_fn = getattr(run_manager, "cancel_run", None)
                        if callable(cancel_fn):
                            for rid in target_runs:
                                with suppress(Exception):
                                    await cancel_fn(rid)
        except WebSocketDisconnect:
            stop_event.set()
        except Exception:  # noqa: BLE001
            logger.opt(exception=True).warning("[desktop-bridge] reader error on {}", device_id)
            stop_event.set()

    reader_task = asyncio.create_task(_ws_to_redis())
    writer_task = asyncio.create_task(_redis_to_ws())
    try:
        _, pending = await asyncio.wait(
            {reader_task, writer_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        stop_event.set()
        for task in pending:
            task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await task
    finally:
        for req_id in list(in_flight_requests.keys()):
            in_flight_requests.pop(req_id, None)
            with suppress(Exception):
                await router.fail_pending_request(
                    req_id,
                    code="DEVICE_OFFLINE",
                    message="Desktop device disconnected",
                )
        with suppress(Exception):
            await router.mark_offline(device_id, gateway_id=gateway_id)
        with suppress(Exception):
            if not await router.is_device_online(device_id):
                await _update_device_record(device_id, status="offline")
        logger.info("[desktop-bridge] disconnected device={} gw={}", device_id, gateway_id)
