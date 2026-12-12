"""Redis-backed cross-replica router for Desktop Local Bridge RPCs."""

from __future__ import annotations

import asyncio
import json
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

from redis.asyncio import Redis

from cubeplex.desktop.protocol import (
    DisconnectFrame,
    RpcCancelFrame,
    RpcChunkFrame,
    RpcErrorPayload,
    RpcNamespace,
    RpcRequestFrame,
    RpcResponseFrame,
)

DEFAULT_ONLINE_TTL_SECONDS = 60


class DesktopBridgeError(Exception):
    """Structured error surfaced by the Local Bridge router or desktop client."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}


class DesktopDeviceRouter:
    """Routes RPC requests across backend replicas via Redis Pub/Sub."""

    def __init__(self, redis: Redis, *, key_prefix: str = "cubeplex") -> None:
        self._redis = redis
        self._prefix = key_prefix.rstrip(":")

    def _online_key(self, device_id: str) -> str:
        return f"{self._prefix}:desktop:device:{device_id}:online"

    def _device_req_channel(self, device_id: str) -> str:
        return f"{self._prefix}:desktop:device:{device_id}:req"

    def _rpc_resp_channel(self, request_id: str) -> str:
        return f"{self._prefix}:desktop:rpc:{request_id}:resp"

    async def mark_online(
        self,
        device_id: str,
        *,
        gateway_id: str,
        ttl_seconds: int = DEFAULT_ONLINE_TTL_SECONDS,
    ) -> None:
        await self._redis.set(self._online_key(device_id), gateway_id, ex=ttl_seconds)

    async def mark_offline(self, device_id: str, *, gateway_id: str | None = None) -> None:
        key = self._online_key(device_id)
        if gateway_id is None:
            await self._redis.delete(key)
            return
        # Only clear the key if it still belongs to this gateway connection so a
        # quick reconnect on another replica is not clobbered by the old close handler.
        current = await self._redis.get(key)
        if current is None:
            return
        current_str = current.decode() if isinstance(current, bytes) else str(current)
        if current_str == gateway_id:
            await self._redis.delete(key)

    async def is_device_online(self, device_id: str) -> bool:
        val = await self._redis.exists(self._online_key(device_id))
        return bool(val)

    async def publish_rpc_event(
        self,
        request_id: str,
        frame: RpcChunkFrame | RpcResponseFrame,
    ) -> None:
        await self._redis.publish(
            self._rpc_resp_channel(request_id),
            frame.model_dump_json(),
        )

    async def fail_pending_request(
        self,
        request_id: str,
        *,
        code: str = "DEVICE_OFFLINE",
        message: str = "Desktop device disconnected",
    ) -> None:
        frame = RpcResponseFrame(
            request_id=request_id,
            ok=False,
            error=RpcErrorPayload(code=code, message=message),
        )
        await self.publish_rpc_event(request_id, frame)

    async def disconnect_device(self, device_id: str, *, reason: str = "revoked") -> None:
        frame = DisconnectFrame(reason=reason)
        await self._redis.publish(self._device_req_channel(device_id), frame.model_dump_json())

    @asynccontextmanager
    async def subscribe_device_requests(self, device_id: str) -> AsyncIterator[Any]:
        pubsub = self._redis.pubsub()
        channel = self._device_req_channel(device_id)
        await pubsub.subscribe(channel)
        try:
            yield pubsub
        finally:
            await pubsub.unsubscribe(channel)
            await pubsub.aclose()  # type: ignore[no-untyped-call]

    async def cancel_rpc(
        self,
        device_id: str,
        request_id: str,
        reason: str = "cancelled",
    ) -> None:
        frame = RpcCancelFrame(request_id=request_id, reason=reason)
        await self._redis.publish(self._device_req_channel(device_id), frame.model_dump_json())

    async def call_rpc(
        self,
        device_id: str,
        *,
        run_id: str,
        conversation_id: str,
        namespace: RpcNamespace,
        method: str,
        params: dict[str, Any],
        timeout_ms: int = 30_000,
        on_chunk: Callable[[str, str], Awaitable[None]] | None = None,
    ) -> dict[str, Any]:
        if not await self.is_device_online(device_id):
            raise DesktopBridgeError("DEVICE_OFFLINE", f"Desktop device {device_id} is offline")

        request_id = f"drpc-{uuid.uuid4().hex[:16]}"
        req_frame = RpcRequestFrame(
            request_id=request_id,
            run_id=run_id,
            conversation_id=conversation_id,
            namespace=namespace,
            method=method,
            params=params,
            timeout_ms=timeout_ms,
        )

        resp_channel = self._rpc_resp_channel(request_id)
        pubsub = self._redis.pubsub()
        await pubsub.subscribe(resp_channel)
        try:
            subscribers = await self._redis.publish(
                self._device_req_channel(device_id),
                req_frame.model_dump_json(),
            )
            if not subscribers:
                raise DesktopBridgeError(
                    "DEVICE_OFFLINE",
                    f"Desktop device {device_id} has no active gateway subscriber",
                )

            deadline = asyncio.get_running_loop().time() + (timeout_ms / 1000.0)
            while True:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    await self.cancel_rpc(device_id, request_id, reason="timeout")
                    raise DesktopBridgeError(
                        "RPC_TIMEOUT",
                        f"Desktop RPC {namespace}.{method} timed out after {timeout_ms}ms",
                    )

                msg = await pubsub.get_message(
                    ignore_subscribe_messages=True,
                    timeout=min(remaining, 1.0),
                )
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
                if frame_type == "rpc.chunk":
                    chunk = RpcChunkFrame.model_validate(payload)
                    if on_chunk is not None:
                        try:
                            await on_chunk(chunk.stream, chunk.data)
                        except Exception:  # noqa: BLE001 — callback errors must not abort RPC
                            pass
                    continue

                if frame_type == "rpc.response":
                    resp = RpcResponseFrame.model_validate(payload)
                    if resp.ok:
                        return resp.result or {}
                    err = resp.error or RpcErrorPayload(code="INTERNAL_ERROR", message="RPC failed")
                    raise DesktopBridgeError(
                        err.code,
                        err.message or err.code,
                        details=err.details,
                    )
        except asyncio.CancelledError:
            await self.cancel_rpc(device_id, request_id, reason="caller_cancelled")
            raise
        finally:
            await pubsub.unsubscribe(resp_channel)
            await pubsub.aclose()  # type: ignore[no-untyped-call]
