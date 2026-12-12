"""Unit tests for Desktop Local Bridge protocol, router, and DesktopBridgeSandbox."""

from __future__ import annotations

import asyncio
import base64
from typing import Any

import pytest
from pydantic import ValidationError

from cubeplex.desktop.protocol import (
    CapabilitiesUpdateFrame,
    EmergencyStopFrame,
    HelloFrame,
    PingFrame,
    RpcChunkFrame,
    RpcErrorPayload,
    RpcResponseFrame,
    parse_client_frame,
)
from cubeplex.desktop.registry import DesktopBridgeError, DesktopDeviceRouter
from cubeplex.sandbox.base import (
    ProcessHandle,
    ProcessHandleNotFoundError,
    SandboxError,
    SandboxFileTooLargeError,
)
from cubeplex.sandbox.providers.desktop_bridge import DesktopBridgeSandbox


class _FakePubSub:
    def __init__(self, broker: _FakeRedis) -> None:
        self._broker = broker
        self._channels: set[str] = set()
        self._queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def subscribe(self, channel: str) -> None:
        self._channels.add(channel)
        self._broker.subscribers.setdefault(channel, []).append(self._queue)

    async def unsubscribe(self, channel: str) -> None:
        self._channels.discard(channel)
        subs = self._broker.subscribers.get(channel, [])
        if self._queue in subs:
            subs.remove(self._queue)

    async def aclose(self) -> None:
        for ch in list(self._channels):
            await self.unsubscribe(ch)

    async def get_message(
        self,
        *,
        ignore_subscribe_messages: bool = True,
        timeout: float = 1.0,
    ) -> dict[str, Any] | None:
        del ignore_subscribe_messages
        try:
            return await asyncio.wait_for(self._queue.get(), timeout=timeout)
        except TimeoutError:
            return None


class _FakeRedis:
    def __init__(self) -> None:
        self.kv: dict[str, str] = {}
        self.subscribers: dict[str, list[asyncio.Queue[dict[str, Any]]]] = {}

    async def set(self, key: str, value: str, ex: int | None = None) -> None:
        del ex
        self.kv[key] = value

    async def get(self, key: str) -> bytes | None:
        val = self.kv.get(key)
        return val.encode() if val is not None else None

    async def delete(self, key: str) -> int:
        return 1 if self.kv.pop(key, None) is not None else 0

    async def exists(self, key: str) -> int:
        return 1 if key in self.kv else 0

    def pubsub(self) -> _FakePubSub:
        return _FakePubSub(self)

    async def publish(self, channel: str, message: str) -> int:
        subs = list(self.subscribers.get(channel, []))
        for q in subs:
            await q.put({"type": "message", "channel": channel.encode(), "data": message.encode()})
        return len(subs)


class _StubRouter:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.next_result: dict[str, Any] = {}
        self.next_error: DesktopBridgeError | None = None
        self.next_chunks: list[tuple[str, str]] = []
        self.online = True

    async def is_device_online(self, device_id: str) -> bool:
        del device_id
        return self.online

    async def call_rpc(
        self,
        device_id: str,
        *,
        run_id: str,
        conversation_id: str,
        namespace: str,
        method: str,
        params: dict[str, Any],
        timeout_ms: int = 30_000,
        on_chunk: Any = None,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "device_id": device_id,
                "run_id": run_id,
                "conversation_id": conversation_id,
                "namespace": namespace,
                "method": method,
                "params": params,
                "timeout_ms": timeout_ms,
            }
        )
        if on_chunk is not None:
            for stream, data in self.next_chunks:
                await on_chunk(stream, data)
        if self.next_error is not None:
            raise self.next_error
        return self.next_result


def test_protocol_parses_all_client_frames_and_rejects_unknown() -> None:
    hello = parse_client_frame(
        {
            "type": "hello",
            "device_id": "ddev-12345678901234",
            "app_version": "0.1.0",
            "platform": "macos",
            "arch": "arm64",
            "capabilities": {"fs": True, "shell": True},
            "authorized_roots": [{"id": "root-1", "label": "workspace"}],
        }
    )
    assert isinstance(hello, HelloFrame)
    assert hello.capabilities.fs is True
    assert hello.authorized_roots[0].label == "workspace"

    assert isinstance(
        parse_client_frame({"type": "capabilities.update", "capabilities": {"browser": True}}),
        CapabilitiesUpdateFrame,
    )
    assert isinstance(
        parse_client_frame({"type": "rpc.chunk", "request_id": "r1", "data": "hi"}),
        RpcChunkFrame,
    )
    assert isinstance(
        parse_client_frame({"type": "rpc.response", "request_id": "r1", "ok": True}),
        RpcResponseFrame,
    )
    assert isinstance(
        parse_client_frame({"type": "emergency.stop", "run_ids": ["run-1"]}),
        EmergencyStopFrame,
    )
    assert isinstance(parse_client_frame({"type": "ping", "ts": 123}), PingFrame)

    with pytest.raises(ValidationError):
        parse_client_frame({"type": "unknown.frame"})


def test_desktop_bridge_sandbox_capabilities() -> None:
    router = _StubRouter()
    sb = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    assert sb.provider_name == "desktop_bridge"
    assert sb.id == "desktop:ddev-1"
    assert sb.capabilities.background is False
    assert sb.capabilities.persistent_volume is True
    assert sb.capabilities.pause is False
    assert sb.capabilities.terminal is False
    assert sb.capabilities.browser is False
    assert sb.capabilities.egress_proxy is False


@pytest.mark.asyncio
async def test_desktop_bridge_sandbox_execute_and_fs_roundtrip() -> None:
    router = _StubRouter()
    sb = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
        workdir="/Users/dev/project",
    )
    sb.set_run_env({"FOO": "bar"})
    router.next_chunks = [("stdout", "hello "), ("stdout", "world\n")]
    router.next_result = {"output": "hello world\n", "exit_code": 0}
    chunks: list[str] = []

    res = await sb.execute(
        "echo hello world", timeout=10, envs={"BAZ": "1"}, on_chunk=chunks.append
    )
    assert res.output == "hello world\n"
    assert res.exit_code == 0
    assert chunks == ["hello ", "world\n"]
    assert router.calls[-1]["namespace"] == "shell"
    assert router.calls[-1]["method"] == "execute"
    assert router.calls[-1]["params"]["envs"] == {"FOO": "bar", "BAZ": "1"}

    # Upload & download base64 roundtrip
    router.next_chunks = []
    router.next_result = {}
    await sb.upload([("/Users/dev/project/a.bin", b"\x00\x01\x02")])
    assert router.calls[-1]["namespace"] == "fs"
    assert router.calls[-1]["method"] == "write_bytes"
    assert base64.b64decode(router.calls[-1]["params"]["content_b64"]) == b"\x00\x01\x02"

    router.next_result = {"content_b64": base64.b64encode(b"payload").decode("ascii")}
    downloaded = await sb.download(["/Users/dev/project/a.bin"])
    assert downloaded == [("/Users/dev/project/a.bin", b"payload")]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "expected_exc"),
    [
        ("FILE_NOT_FOUND", FileNotFoundError),
        ("PATH_OUT_OF_SCOPE", PermissionError),
        ("SENSITIVE_PATH_DENIED", PermissionError),
        ("PERMISSION_DENIED", PermissionError),
        ("FILE_TOO_LARGE", SandboxFileTooLargeError),
        ("PROCESS_NOT_FOUND", ProcessHandleNotFoundError),
        ("DEVICE_OFFLINE", SandboxError),
    ],
)
async def test_desktop_bridge_sandbox_error_translation(
    code: str, expected_exc: type[Exception]
) -> None:
    router = _StubRouter()
    router.next_error = DesktopBridgeError(code, f"err:{code}")
    sb = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    with pytest.raises(expected_exc):
        await sb.poll(ProcessHandle(command_id="c1", provider_ref="p1"))


@pytest.mark.asyncio
async def test_desktop_device_router_rpc_streaming_and_offline_fast_fail() -> None:
    fake_redis = _FakeRedis()
    router = DesktopDeviceRouter(fake_redis, key_prefix="test")  # type: ignore[arg-type]

    # Offline device fails fast without waiting for timeout.
    with pytest.raises(DesktopBridgeError) as exc_info:
        await router.call_rpc(
            "ddev-offline",
            run_id="run-1",
            conversation_id="conv-1",
            namespace="fs",
            method="list_dir",
            params={"path": "."},
        )
    assert exc_info.value.code == "DEVICE_OFFLINE"

    # Online device streams chunks and returns final result across pub/sub.
    await router.mark_online("ddev-1", gateway_id="gw-1")
    received_chunks: list[tuple[str, str]] = []

    async def _on_chunk(stream: str, data: str) -> None:
        received_chunks.append((stream, data))

    async def _fake_gateway() -> None:
        async with router.subscribe_device_requests("ddev-1") as pubsub:
            msg = await pubsub.get_message(timeout=2.0)
            assert msg is not None
            import json

            req = json.loads(msg["data"].decode())
            req_id = req["request_id"]
            await router.publish_rpc_event(
                req_id, RpcChunkFrame(request_id=req_id, stream="stdout", data="line1\n")
            )
            await router.publish_rpc_event(
                req_id,
                RpcResponseFrame(
                    request_id=req_id,
                    ok=True,
                    result={"output": "line1\n", "exit_code": 0},
                ),
            )

    gw_task = asyncio.create_task(_fake_gateway())
    await asyncio.sleep(0.01)
    result = await router.call_rpc(
        "ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
        namespace="shell",
        method="execute",
        params={"command": "echo line1"},
        on_chunk=_on_chunk,
    )
    await gw_task
    assert result == {"output": "line1\n", "exit_code": 0}
    assert received_chunks == [("stdout", "line1\n")]

    # Disconnect mid-RPC fails pending request immediately with DEVICE_OFFLINE.
    async def _disconnecting_gateway() -> None:
        async with router.subscribe_device_requests("ddev-1") as pubsub:
            msg = await pubsub.get_message(timeout=2.0)
            assert msg is not None
            import json

            req = json.loads(msg["data"].decode())
            await router.fail_pending_request(req["request_id"], code="DEVICE_OFFLINE")

    gw_task2 = asyncio.create_task(_disconnecting_gateway())
    await asyncio.sleep(0.01)
    with pytest.raises(DesktopBridgeError) as exc2:
        await router.call_rpc(
            "ddev-1",
            run_id="run-1",
            conversation_id="conv-1",
            namespace="fs",
            method="read_text",
            params={"path": "README.md"},
        )
    await gw_task2
    assert exc2.value.code == "DEVICE_OFFLINE"

    # Gateway-scoped mark_offline and renew_online respect ownership.
    await router.mark_online("ddev-1", gateway_id="gw-2")
    assert await router.renew_online("ddev-1", gateway_id="gw-1") is False
    assert await router.renew_online("ddev-1", gateway_id="gw-2") is True
    assert await router.mark_offline("ddev-1", gateway_id="gw-1") is False
    assert await router.is_device_online("ddev-1") is True
    assert await router.mark_offline("ddev-1", gateway_id="gw-2") is True
    assert await router.is_device_online("ddev-1") is False

    # Error payload propagation.
    await router.mark_online("ddev-1", gateway_id="gw-3")

    async def _error_gateway() -> None:
        async with router.subscribe_device_requests("ddev-1") as pubsub:
            msg = await pubsub.get_message(timeout=2.0)
            assert msg is not None
            import json

            req = json.loads(msg["data"].decode())
            await router.publish_rpc_event(
                req["request_id"],
                RpcResponseFrame(
                    request_id=req["request_id"],
                    ok=False,
                    error=RpcErrorPayload(code="PATH_OUT_OF_SCOPE", message="blocked"),
                ),
            )

    gw_task3 = asyncio.create_task(_error_gateway())
    await asyncio.sleep(0.01)
    with pytest.raises(DesktopBridgeError) as exc3:
        await router.call_rpc(
            "ddev-1",
            run_id="run-1",
            conversation_id="conv-1",
            namespace="fs",
            method="read_text",
            params={"path": "/etc/passwd"},
        )
    await gw_task3
    assert exc3.value.code == "PATH_OUT_OF_SCOPE"
