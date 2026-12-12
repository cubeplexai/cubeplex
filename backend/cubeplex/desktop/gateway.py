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
from sqlalchemy import select, update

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
from cubeplex.models import User
from cubeplex.models.desktop import DesktopDevice
from cubeplex.repositories.desktop import DesktopAuthRepository

KEEPALIVE_INTERVAL_SECONDS = 20.0
MAX_TRACKED_RUN_IDS = 128


def _extract_bearer_token(websocket: WebSocket) -> str | None:
    auth_header = websocket.headers.get("authorization") or websocket.headers.get("Authorization")
    if not auth_header:
        return None
    parts = auth_header.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


async def _validate_active_access(
    *,
    session_id: str,
    user_id: str,
    org_id: str,
    device_id: str,
) -> bool:
    async with async_session_maker() as session:
        is_active = (
            await session.execute(
                select(User.is_active).where(User.id == user_id)  # type: ignore[call-overload]
            )
        ).scalar_one_or_none()
        if not is_active:
            return False
        repo = DesktopAuthRepository(session)
        pair = await repo.get_active_session_and_device(
            session_id=session_id,
            user_id=user_id,
            org_id=org_id,
            device_id=device_id,
        )
        if pair is None:
            return False
        _, device = pair
        return device.id == device_id and device.status != "revoked"


async def _authenticate_ws(websocket: WebSocket) -> tuple[str, str, str, str, datetime] | None:
    """Validate Bearer desktop JWT, active User, and active DB session/device.

    Returns ``(device_id, user_id, org_id, session_id, expires_at)`` on success.
    """
    token = _extract_bearer_token(websocket)
    if not token:
        return None
    claims = decode_desktop_access_token(token)
    if claims is None:
        return None
    ok = await _validate_active_access(
        session_id=claims.session_id,
        user_id=claims.user_id,
        org_id=claims.org_id,
        device_id=claims.device_id,
    )
    if not ok:
        return None
    return claims.device_id, claims.user_id, claims.org_id, claims.session_id, claims.expires_at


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

    device_id, user_id, org_id, session_id, expires_at = auth_info
    gateway_id = f"gw-{uuid.uuid4().hex[:12]}"
    await websocket.accept()

    ws_send_lock = asyncio.Lock()
    in_flight_requests: dict[str, str] = {}  # request_id -> run_id
    known_run_ids: list[str] = []
    stop_event = asyncio.Event()
    missed_pongs = 0
    background_tasks: set[asyncio.Task[Any]] = set()

    async def _send_text(text: str) -> None:
        async with ws_send_lock:
            await websocket.send_text(text)

    async def _close_ws(code: int, reason: str) -> None:
        async with ws_send_lock:
            with suppress(Exception):
                await websocket.close(code=code, reason=reason)

    def _track_run(run_id: str) -> None:
        if run_id in known_run_ids:
            known_run_ids.remove(run_id)
        known_run_ids.append(run_id)
        if len(known_run_ids) > MAX_TRACKED_RUN_IDS:
            del known_run_ids[:-MAX_TRACKED_RUN_IDS]

    async def _trigger_run_stop(target_runs: list[str]) -> None:
        if run_manager is None:
            return
        notify_fn = getattr(run_manager, "notify_run_stop", None)
        cancel_fn = getattr(run_manager, "cancel_run", None)
        for rid in target_runs:
            with suppress(Exception):
                if callable(notify_fn):
                    await notify_fn(rid)
                elif callable(cancel_fn):
                    await cancel_fn(rid)

    async def _keepalive_loop() -> None:
        nonlocal missed_pongs
        while not stop_event.is_set():
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=KEEPALIVE_INTERVAL_SECONDS)
                return
            except TimeoutError:
                pass

            if datetime.now(UTC) >= expires_at:
                await _close_ws(4401, "Desktop access token expired")
                stop_event.set()
                return

            if missed_pongs >= 2:
                await _close_ws(4000, "Heartbeat timeout")
                stop_event.set()
                return

            still_valid = await _validate_active_access(
                session_id=session_id,
                user_id=user_id,
                org_id=org_id,
                device_id=device_id,
            )
            if not still_valid:
                await _close_ws(4001, "Desktop session revoked")
                stop_event.set()
                return

            still_owner = await router.renew_online(
                device_id,
                gateway_id=gateway_id,
                ttl_seconds=DEFAULT_ONLINE_TTL_SECONDS,
            )
            if not still_owner:
                await _close_ws(4002, "Superseded by newer connection")
                stop_event.set()
                return

            missed_pongs += 1
            try:
                await _send_text(PingFrame(ts=int(datetime.now(UTC).timestamp())).model_dump_json())
            except Exception:  # noqa: BLE001
                stop_event.set()
                return

    async def _redis_to_ws(pubsub: Any) -> None:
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
                except_gw = payload.get("except_gateway_id")
                if except_gw == gateway_id:
                    continue
                reason = str(payload.get("reason") or "revoked")
                await _close_ws(4001, reason)
                stop_event.set()
                return
            if frame_type == "rpc.request":
                target_gw = payload.get("target_gateway_id")
                if isinstance(target_gw, str) and target_gw != gateway_id:
                    continue
                req_id = payload.get("request_id")
                run_id = payload.get("run_id")
                if isinstance(req_id, str) and isinstance(run_id, str):
                    in_flight_requests[req_id] = run_id
                    _track_run(run_id)
                payload.pop("target_gateway_id", None)
                await _send_text(json.dumps(payload))
                continue
            if frame_type == "rpc.cancel":
                target_gw = payload.get("target_gateway_id")
                if isinstance(target_gw, str) and target_gw != gateway_id:
                    continue
                req_id = payload.get("request_id")
                if isinstance(req_id, str):
                    in_flight_requests.pop(req_id, None)
                payload.pop("target_gateway_id", None)
                await _send_text(json.dumps(payload))
                continue
            await _send_text(payload_str)

    async def _ws_to_redis() -> None:
        nonlocal missed_pongs
        max_ws_frame_chars = 24 * 1024 * 1024
        last_caps_snapshot: tuple[dict[str, Any], list[dict[str, Any]]] | None = None
        try:
            while not stop_event.is_set():
                raw_text = await websocket.receive_text()
                if len(raw_text) > max_ws_frame_chars:
                    await _close_ws(1009, "Frame exceeds maximum allowed size")
                    stop_event.set()
                    return
                try:
                    raw_obj = json.loads(raw_text)
                    if not isinstance(raw_obj, dict):
                        continue
                    frame = parse_client_frame(raw_obj)
                except (json.JSONDecodeError, ValidationError):
                    logger.warning("[desktop-bridge] ignoring malformed frame from {}", device_id)
                    continue

                missed_pongs = 0
                still_owner = await router.renew_online(
                    device_id,
                    gateway_id=gateway_id,
                    ttl_seconds=DEFAULT_ONLINE_TTL_SECONDS,
                )
                if not still_owner:
                    await _close_ws(4002, "Superseded by newer connection")
                    stop_event.set()
                    return

                if isinstance(frame, HelloFrame):
                    if frame.device_id != device_id:
                        await _close_ws(4403, "Device ID mismatch")
                        stop_event.set()
                        return
                    caps_dump = frame.capabilities.model_dump()
                    roots_dump = [r.model_dump() for r in frame.authorized_roots]
                    last_caps_snapshot = (caps_dump, roots_dump)
                    await _update_device_record(
                        device_id,
                        status="online",
                        app_version=frame.app_version,
                        platform=frame.platform,
                        arch=frame.arch,
                        capabilities_json=caps_dump,
                        authorized_roots_json=roots_dump,
                    )
                elif isinstance(frame, CapabilitiesUpdateFrame):
                    caps_dump = frame.capabilities.model_dump()
                    roots_dump = [r.model_dump() for r in frame.authorized_roots]
                    snapshot = (caps_dump, roots_dump)
                    if snapshot != last_caps_snapshot:
                        last_caps_snapshot = snapshot
                        await _update_device_record(
                            device_id,
                            capabilities_json=caps_dump,
                            authorized_roots_json=roots_dump,
                        )
                elif isinstance(frame, PingFrame):
                    await _send_text(PongFrame(ts=frame.ts).model_dump_json())
                elif isinstance(frame, PongFrame):
                    continue
                elif isinstance(frame, RpcChunkFrame):
                    if frame.request_id in in_flight_requests:
                        await router.publish_rpc_event(frame.request_id, frame)
                elif isinstance(frame, RpcResponseFrame):
                    if frame.request_id in in_flight_requests:
                        in_flight_requests.pop(frame.request_id, None)
                        await router.publish_rpc_event(frame.request_id, frame)
                elif isinstance(frame, EmergencyStopFrame):
                    active_runs = set(in_flight_requests.values())
                    for req_id in list(in_flight_requests.keys()):
                        in_flight_requests.pop(req_id, None)
                        await router.fail_pending_request(
                            req_id,
                            code="USER_ABORTED",
                            message="Aborted by user kill switch",
                        )
                    allowed_runs = set(known_run_ids)
                    target_runs = (
                        [rid for rid in frame.run_ids if rid in allowed_runs]
                        if frame.run_ids
                        else list(active_runs or allowed_runs)
                    )
                    if target_runs:
                        task = asyncio.create_task(_trigger_run_stop(target_runs))
                        background_tasks.add(task)
                        task.add_done_callback(background_tasks.discard)
        except WebSocketDisconnect:
            stop_event.set()
        except Exception:  # noqa: BLE001
            logger.opt(exception=True).warning("[desktop-bridge] reader error on {}", device_id)
            stop_event.set()

    # Subscribe BEFORE marking online so no RPC hits an unsubscribed gateway.
    async with router.subscribe_device_requests(device_id) as pubsub:
        await router.mark_online(
            device_id, gateway_id=gateway_id, ttl_seconds=DEFAULT_ONLINE_TTL_SECONDS
        )
        # Re-check revocation after mark_online to close any race with concurrent
        # logout/revoke that ran between _authenticate_ws and mark_online.
        if not await _validate_active_access(
            session_id=session_id,
            user_id=user_id,
            org_id=org_id,
            device_id=device_id,
        ):
            await router.mark_offline(device_id, gateway_id=gateway_id)
            await _close_ws(4001, "Desktop session revoked")
            return

        await router.disconnect_device(device_id, reason="superseded", except_gateway_id=gateway_id)
        await _update_device_record(device_id, status="online")
        logger.info(
            "[desktop-bridge] connected device={} user={} org={} gw={}",
            device_id,
            user_id,
            org_id,
            gateway_id,
        )

        reader_task = asyncio.create_task(_ws_to_redis())
        writer_task = asyncio.create_task(_redis_to_ws(pubsub))
        keepalive_task = asyncio.create_task(_keepalive_loop())
        try:
            _, pending = await asyncio.wait(
                {reader_task, writer_task, keepalive_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            stop_event.set()
            for task in pending:
                task.cancel()
                with suppress(asyncio.CancelledError, Exception):
                    await task
        finally:
            for task in list(background_tasks):
                with suppress(Exception):
                    await task
            # Always fail RPCs that were dispatched to this closing gateway socket
            # so callers fail fast instead of hanging until timeout_ms.
            for req_id in list(in_flight_requests.keys()):
                in_flight_requests.pop(req_id, None)
                with suppress(Exception):
                    await router.fail_pending_request(
                        req_id,
                        code="DEVICE_OFFLINE",
                        message="Desktop device disconnected",
                    )
            released = False
            with suppress(Exception):
                released = await router.mark_offline(device_id, gateway_id=gateway_id)
            with suppress(Exception):
                if released or not await router.is_device_online(device_id):
                    await _update_device_record(device_id, status="offline")
            logger.info(
                "[desktop-bridge] disconnected device={} gw={} released={}",
                device_id,
                gateway_id,
                released,
            )
