"""Unit tests for Desktop Local Bridge protocol, router, and DesktopBridgeSandbox."""

from __future__ import annotations

import asyncio
import base64
from typing import Any
from unittest.mock import AsyncMock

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


class _FakeWebSocket:
    def __init__(self, headers: dict[str, str] | None = None) -> None:
        self.headers = headers or {}
        self.accepted = False
        self.closed_code: int | None = None
        self.closed_reason: str | None = None
        self.inbound: asyncio.Queue[str | None] = asyncio.Queue()
        self.outbound: list[str] = []

    async def accept(self) -> None:
        self.accepted = True

    async def send_text(self, text: str) -> None:
        self.outbound.append(text)

    async def receive_text(self) -> str:
        item = await self.inbound.get()
        if item is None:
            from fastapi import WebSocketDisconnect

            raise WebSocketDisconnect(code=1000)
        return item

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed_code = code
        self.closed_reason = reason
        await self.inbound.put(None)


@pytest.mark.asyncio
async def test_gateway_ws_rpc_emergency_stop_and_disconnect_drain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    from datetime import UTC, datetime, timedelta

    from cubeplex.desktop import gateway as gw_mod

    fake_redis = _FakeRedis()
    router = DesktopDeviceRouter(fake_redis, key_prefix="test")  # type: ignore[arg-type]
    status_updates: list[str] = []
    stopped_runs: list[str] = []

    class _FakeRunManager:
        async def notify_run_stop(self, run_id: str) -> None:
            stopped_runs.append(run_id)

    async def _fake_auth(_ws: Any) -> tuple[str, str, str, str, datetime]:
        return ("ddev-gw1", "usr-1", "org-1", "dsess-1", datetime.now(UTC) + timedelta(minutes=15))

    async def _fake_valid(**_kwargs: Any) -> bool:
        return True

    async def _fake_update(_dev_id: str, **kwargs: Any) -> None:
        if "status" in kwargs and kwargs["status"]:
            status_updates.append(str(kwargs["status"]))

    monkeypatch.setattr(gw_mod, "_authenticate_ws", _fake_auth)
    monkeypatch.setattr(gw_mod, "_validate_active_access", _fake_valid)
    monkeypatch.setattr(gw_mod, "_update_device_record", _fake_update)

    ws = _FakeWebSocket(headers={"authorization": "Bearer fake"})
    gw_task = asyncio.create_task(
        gw_mod.handle_desktop_bridge_ws(ws, router=router, run_manager=_FakeRunManager())  # type: ignore[arg-type]
    )
    await asyncio.sleep(0.02)
    assert ws.accepted is True
    assert await router.is_device_online("ddev-gw1") is True

    # 1) Live RPC roundtrip with chunk streaming.
    chunks: list[tuple[str, str]] = []

    async def _on_chunk(stream: str, data: str) -> None:
        chunks.append((stream, data))

    rpc_task = asyncio.create_task(
        router.call_rpc(
            "ddev-gw1",
            run_id="run-live",
            conversation_id="conv-1",
            namespace="shell",
            method="execute",
            params={"command": "echo hi"},
            on_chunk=_on_chunk,
        )
    )
    await asyncio.sleep(0.02)
    assert len(ws.outbound) == 1
    req_frame = json.loads(ws.outbound[0])
    req_id = req_frame["request_id"]
    await ws.inbound.put(
        json.dumps({"type": "rpc.chunk", "request_id": req_id, "stream": "stdout", "data": "hi\n"})
    )
    await ws.inbound.put(
        json.dumps(
            {
                "type": "rpc.response",
                "request_id": req_id,
                "ok": True,
                "result": {"output": "hi\n", "exit_code": 0},
            }
        )
    )
    res = await rpc_task
    assert res == {"output": "hi\n", "exit_code": 0}
    assert chunks == [("stdout", "hi\n")]

    # 2) Emergency stop fails in-flight RPC with USER_ABORTED and triggers notify_run_stop.
    rpc_task2 = asyncio.create_task(
        router.call_rpc(
            "ddev-gw1",
            run_id="run-kill",
            conversation_id="conv-1",
            namespace="shell",
            method="execute",
            params={"command": "sleep 30"},
        )
    )
    await asyncio.sleep(0.02)
    await ws.inbound.put(json.dumps({"type": "emergency.stop", "run_ids": ["run-kill", "forged"]}))
    with pytest.raises(DesktopBridgeError) as exc_abort:
        await rpc_task2
    assert exc_abort.value.code == "USER_ABORTED"
    await asyncio.sleep(0.02)
    assert stopped_runs == ["run-kill"]

    # 3) Sudden disconnect immediately drains in-flight RPC with DEVICE_OFFLINE and marks offline.
    rpc_task3 = asyncio.create_task(
        router.call_rpc(
            "ddev-gw1",
            run_id="run-drop",
            conversation_id="conv-1",
            namespace="fs",
            method="read_text",
            params={"path": "a.txt"},
        )
    )
    await asyncio.sleep(0.02)
    await ws.inbound.put(None)  # simulate WebSocketDisconnect
    with pytest.raises(DesktopBridgeError) as exc_drop:
        await rpc_task3
    assert exc_drop.value.code == "DEVICE_OFFLINE"
    await gw_task
    assert await router.is_device_online("ddev-gw1") is False
    assert status_updates[-1] == "offline"


@pytest.mark.asyncio
async def test_run_manager_build_run_sandbox_selects_desktop_bridge() -> None:
    from types import SimpleNamespace

    from cubeplex.streams.run_manager import RunContext, RunManager

    fake_redis = _FakeRedis()
    router = DesktopDeviceRouter(fake_redis, key_prefix="test")  # type: ignore[arg-type]
    fake_app = SimpleNamespace(state=SimpleNamespace(desktop_device_router=router))
    rm = object.__new__(RunManager)
    rm._app = fake_app

    ctx = RunContext(
        user_id="usr-1",
        org_id="org-1",
        workspace_id="ws-1",
        conversation_id="conv-1",
        execution_target_type="desktop_device",
        execution_device_id="ddev-abc12345678901",
    )
    sb = await rm._build_run_sandbox(ctx, run_id="run-99", skill_catalog=None)
    assert isinstance(sb, DesktopBridgeSandbox)
    assert sb.id == "desktop:ddev-abc12345678901"


@pytest.mark.asyncio
async def test_desktop_bridge_sandbox_full_surface() -> None:
    import base64
    from datetime import UTC, datetime

    from cubeplex.sandbox.providers.desktop_bridge import _parse_iso_dt

    assert _parse_iso_dt(None).tzinfo == UTC
    assert _parse_iso_dt("not-a-date").tzinfo == UTC
    parsed_dt = _parse_iso_dt("2026-12-11T12:00:00Z")
    assert parsed_dt == datetime(2026, 12, 11, 12, 0, 0, tzinfo=UTC)

    router = _StubRouter()
    sb = DesktopBridgeSandbox(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-full",
        run_id="run-full",
        conversation_id="conv-full",
    )

    started_refs: list[str] = []

    async def _on_started(ref: str) -> None:
        started_refs.append(ref)

    router.next_result = {
        "provider_ref": "proc-1",
        "command_id": "cmd-1",
        "log_cursor": "0",
    }
    handle = await sb.start("echo hi", timeout=10, envs={"FOO": "bar"}, on_started=_on_started)
    assert handle.provider_ref == "proc-1"
    assert handle.command_id == "cmd-1"
    assert started_refs == ["proc-1"]

    router.next_result = {"status": "running", "exit_code": None}
    obs = await sb.observe(handle)
    assert obs.status == "running"
    assert obs.exit_code is None

    router.next_result = {
        "status": "exited",
        "exit_code": 0,
        "new_output": "hi\n",
        "log_cursor": "3",
    }
    polled = await sb.poll(handle)
    assert polled.status == "exited"
    assert polled.exit_code == 0
    assert polled.new_output == "hi\n"

    router.next_result = {"ok": True}
    await sb.kill(handle)

    router.next_result = {
        "entries": [
            {
                "path": "/ws/a.txt",
                "name": "a.txt",
                "is_dir": False,
                "size": 12,
                "modified_at": "2026-12-11T12:00:00Z",
            }
        ]
    }
    entries = await sb.list_dir("/ws")
    assert len(entries) == 1
    assert entries[0].name == "a.txt"

    router.next_result = {
        "path": "/ws/a.txt",
        "name": "a.txt",
        "is_dir": False,
        "size": 12,
        "modified_at": "2026-12-11T12:00:00Z",
    }
    stat = await sb.stat_file("/ws/a.txt")
    assert stat.size == 12

    router.next_result = {"content": "hello world"}
    txt = await sb.read_text("/ws/a.txt", max_bytes=1024)
    assert txt == "hello world"

    router.next_result = {"content_b64": base64.b64encode(b"stream-bytes").decode("ascii")}
    chunks: list[bytes] = []
    async with sb.stream_file("/ws/a.txt") as stream:
        async for chunk in stream:
            chunks.append(chunk)
    assert b"".join(chunks) == b"stream-bytes"

    router.is_device_online = AsyncMock(return_value=True)  # type: ignore[attr-defined]
    assert await sb.is_healthy() is True
    await sb.close()


@pytest.mark.asyncio
async def test_gateway_ws_auth_keepalive_capabilities_and_eviction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    from datetime import UTC, datetime, timedelta

    from cubeplex.desktop import gateway as gw_mod

    # _extract_bearer_token branches
    assert gw_mod._extract_bearer_token(_FakeWebSocket({})) is None  # type: ignore[arg-type]
    assert (
        gw_mod._extract_bearer_token(_FakeWebSocket({"Authorization": "Basic abc"}))  # type: ignore[arg-type]
        is None
    )
    assert (
        gw_mod._extract_bearer_token(_FakeWebSocket({"Authorization": "Bearer   "}))  # type: ignore[arg-type]
        is None
    )
    assert (
        gw_mod._extract_bearer_token(_FakeWebSocket({"Authorization": "Bearer tok-123"}))  # type: ignore[arg-type]
        == "tok-123"
    )

    # Unauthenticated WS closes with 4401 immediately.
    fake_redis = _FakeRedis()
    router = DesktopDeviceRouter(fake_redis, key_prefix="test")  # type: ignore[arg-type]
    monkeypatch.setattr(gw_mod, "_authenticate_ws", AsyncMock(return_value=None))
    ws_unauth = _FakeWebSocket()
    await gw_mod.handle_desktop_bridge_ws(ws_unauth, router=router)  # type: ignore[arg-type]
    assert ws_unauth.closed_code == 4401

    # Authenticated session: ping/pong, capabilities.update, bad JSON, rpc.chunk, disconnect eviction.
    auth_tuple = (
        "ddev-gw2",
        "usr-1",
        "org-1",
        "dsess-2",
        datetime.now(UTC) + timedelta(minutes=5),
    )
    monkeypatch.setattr(gw_mod, "_authenticate_ws", AsyncMock(return_value=auth_tuple))
    monkeypatch.setattr(gw_mod, "_validate_active_access", AsyncMock(return_value=True))
    cap_updates: list[dict[str, Any]] = []

    async def _fake_update_device(device_id: str, **kwargs: Any) -> None:
        del device_id
        cap_updates.append(kwargs)

    monkeypatch.setattr(gw_mod, "_update_device_record", _fake_update_device)

    ws = _FakeWebSocket()
    gw_task = asyncio.create_task(
        gw_mod.handle_desktop_bridge_ws(ws, router=router)  # type: ignore[arg-type]
    )
    await asyncio.sleep(0.02)
    await ws.inbound.put("not-json")
    await ws.inbound.put(json.dumps({"type": "ping", "ts": 123}))
    await ws.inbound.put(json.dumps({"type": "pong", "ts": 123}))
    await ws.inbound.put(
        json.dumps(
            {
                "type": "capabilities.update",
                "capabilities": {"fs": True, "shell": True, "browser": True, "gui": False},
                "authorized_roots": [{"id": "r1", "label": "Proj"}],
            }
        )
    )
    await asyncio.sleep(0.03)
    assert any('"type":"pong"' in out or '"type": "pong"' in out for out in ws.outbound)
    assert any(u.get("capabilities_json") is not None for u in cap_updates)

    # Evict device via router.disconnect_device -> closes WS with 4001.
    await router.disconnect_device("ddev-gw2", reason="revoked")
    await asyncio.wait_for(gw_task, timeout=2.0)
    assert ws.closed_code == 4001

    # Device ID mismatch in hello frame -> closes WS with 4403.
    ws_mismatch = _FakeWebSocket()
    gw_task2 = asyncio.create_task(
        gw_mod.handle_desktop_bridge_ws(ws_mismatch, router=router)  # type: ignore[arg-type]
    )
    await asyncio.sleep(0.02)
    await ws_mismatch.inbound.put(
        json.dumps(
            {
                "type": "hello",
                "device_id": "ddev-wrong",
                "app_version": "0.11.0",
                "platform": "macos",
                "arch": "arm64",
            }
        )
    )
    await asyncio.wait_for(gw_task2, timeout=2.0)
    assert ws_mismatch.closed_code == 4403


@pytest.mark.asyncio
async def test_gateway_ws_keepalive_and_authenticate_branches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from datetime import UTC, datetime, timedelta
    from types import SimpleNamespace

    from cubeplex.desktop import gateway as gw_mod

    # _authenticate_ws branches: missing token, bad token, revoked session, valid session.
    assert await gw_mod._authenticate_ws(_FakeWebSocket({})) is None  # type: ignore[arg-type]
    monkeypatch.setattr(gw_mod, "decode_desktop_access_token", lambda _t: None)
    assert (
        await gw_mod._authenticate_ws(_FakeWebSocket({"Authorization": "Bearer bad"}))  # type: ignore[arg-type]
        is None
    )
    fake_claims = SimpleNamespace(
        device_id="ddev-auth",
        user_id="usr-1",
        org_id="org-1",
        session_id="dsess-1",
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
    )
    monkeypatch.setattr(gw_mod, "decode_desktop_access_token", lambda _t: fake_claims)
    monkeypatch.setattr(gw_mod, "_validate_active_access", AsyncMock(return_value=False))
    assert (
        await gw_mod._authenticate_ws(_FakeWebSocket({"Authorization": "Bearer rev"}))  # type: ignore[arg-type]
        is None
    )
    monkeypatch.setattr(gw_mod, "_validate_active_access", AsyncMock(return_value=True))
    authed = await gw_mod._authenticate_ws(_FakeWebSocket({"Authorization": "Bearer ok"}))  # type: ignore[arg-type]
    assert authed is not None and authed[0] == "ddev-auth"

    # Keepalive loop branches with fast 10ms interval.
    fake_redis = _FakeRedis()
    router = DesktopDeviceRouter(fake_redis, key_prefix="test")  # type: ignore[arg-type]
    monkeypatch.setattr(gw_mod, "KEEPALIVE_INTERVAL_SECONDS", 0.01)
    monkeypatch.setattr(gw_mod, "_update_device_record", AsyncMock())

    # 1. Expired token closes with 4401.
    expired_auth = (
        "ddev-exp",
        "usr-1",
        "org-1",
        "dsess-exp",
        datetime.now(UTC) - timedelta(seconds=1),
    )
    monkeypatch.setattr(gw_mod, "_authenticate_ws", AsyncMock(return_value=expired_auth))
    ws_exp = _FakeWebSocket()
    await asyncio.wait_for(
        gw_mod.handle_desktop_bridge_ws(ws_exp, router=router),  # type: ignore[arg-type]
        timeout=2.0,
    )
    assert ws_exp.closed_code == 4401

    # 2. Heartbeat timeout (missed_pongs >= 2) closes with 4000.
    live_auth = (
        "ddev-hb",
        "usr-1",
        "org-1",
        "dsess-hb",
        datetime.now(UTC) + timedelta(minutes=5),
    )
    monkeypatch.setattr(gw_mod, "_authenticate_ws", AsyncMock(return_value=live_auth))
    monkeypatch.setattr(gw_mod, "_validate_active_access", AsyncMock(return_value=True))
    ws_hb = _FakeWebSocket()
    await asyncio.wait_for(
        gw_mod.handle_desktop_bridge_ws(ws_hb, router=router),  # type: ignore[arg-type]
        timeout=2.0,
    )
    assert ws_hb.closed_code == 4000
    assert any('"ping"' in out for out in ws_hb.outbound)

    # 3. Revoked mid-connection closes with 4001.
    monkeypatch.setattr(gw_mod, "_validate_active_access", AsyncMock(return_value=False))
    ws_rev = _FakeWebSocket()
    await asyncio.wait_for(
        gw_mod.handle_desktop_bridge_ws(ws_rev, router=router),  # type: ignore[arg-type]
        timeout=2.0,
    )
    assert ws_rev.closed_code == 4001


@pytest.mark.asyncio
async def test_gateway_reconnect_overlap_does_not_duplicate_or_abort_new_rpc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When gw2 connects before gw1 unsubscribes, RPCs route only to gw2 and gw1 exit cannot abort gw2."""
    import json
    from datetime import UTC, datetime, timedelta

    from cubeplex.desktop import gateway as gw_mod

    fake_redis = _FakeRedis()
    router = DesktopDeviceRouter(fake_redis, key_prefix="test")  # type: ignore[arg-type]
    auth_tuple = (
        "ddev-overlap",
        "usr-1",
        "org-1",
        "dsess-ov",
        datetime.now(UTC) + timedelta(minutes=5),
    )
    monkeypatch.setattr(gw_mod, "_authenticate_ws", AsyncMock(return_value=auth_tuple))
    monkeypatch.setattr(gw_mod, "_validate_active_access", AsyncMock(return_value=True))
    monkeypatch.setattr(gw_mod, "_update_device_record", AsyncMock())

    ws1 = _FakeWebSocket()
    ws2 = _FakeWebSocket()
    gw1_task = asyncio.create_task(
        gw_mod.handle_desktop_bridge_ws(ws1, router=router)  # type: ignore[arg-type]
    )
    await asyncio.sleep(0.02)

    # Start gw2 while gw1 is still subscribed.
    gw2_task = asyncio.create_task(
        gw_mod.handle_desktop_bridge_ws(ws2, router=router)  # type: ignore[arg-type]
    )
    await asyncio.sleep(0.02)

    # Dispatch an RPC: must land ONLY on ws2, never on ws1.
    rpc_task = asyncio.create_task(
        router.call_rpc(
            "ddev-overlap",
            run_id="run-ov",
            conversation_id="conv-ov",
            namespace="fs",
            method="read_text",
            params={"path": "notes.txt"},
        )
    )
    await asyncio.sleep(0.03)
    ws1_rpcs = [m for m in ws1.outbound if '"rpc.request"' in m]
    ws2_rpcs = [m for m in ws2.outbound if '"rpc.request"' in m]
    assert ws1_rpcs == []
    assert len(ws2_rpcs) == 1

    # gw1 finishes exiting; rpc_task on gw2 must stay alive and succeed when ws2 responds.
    await asyncio.wait_for(gw1_task, timeout=2.0)
    req_id = json.loads(ws2_rpcs[0])["request_id"]
    await ws2.inbound.put(
        json.dumps(
            {
                "type": "rpc.response",
                "request_id": req_id,
                "ok": True,
                "result": {"content": "from-gw2"},
            }
        )
    )
    assert await asyncio.wait_for(rpc_task, timeout=2.0) == {"content": "from-gw2"}

    await ws2.inbound.put(None)
    await asyncio.wait_for(gw2_task, timeout=2.0)


@pytest.mark.asyncio
async def test_validate_desktop_device_access_rejects_revoked_and_wrong_owner(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from fastapi import HTTPException

    from cubeplex.api.routes.v1 import conversations as conv_mod

    def _mock_session_returning(device: Any) -> Any:
        class _Result:
            def scalars(self) -> _Result:
                return self

            def first(self) -> Any:
                return device

        class _Sess:
            async def execute(self, _stmt: Any) -> _Result:
                return _Result()

        @asynccontextmanager
        async def _cm() -> Any:
            yield _Sess()

        return _cm

    # Missing device -> 404
    monkeypatch.setattr(conv_mod, "async_session_maker", _mock_session_returning(None))
    with pytest.raises(HTTPException) as exc404:
        await conv_mod._validate_desktop_device_access(
            device_id="ddev-missing", org_id="org-1", user_id="usr-1"
        )
    assert exc404.value.status_code == 404

    # Wrong owner -> 403
    monkeypatch.setattr(
        conv_mod,
        "async_session_maker",
        _mock_session_returning(SimpleNamespace(user_id="usr-other", status="online")),
    )
    with pytest.raises(HTTPException) as exc403:
        await conv_mod._validate_desktop_device_access(
            device_id="ddev-other", org_id="org-1", user_id="usr-1"
        )
    assert exc403.value.status_code == 403

    # Revoked device -> 400
    monkeypatch.setattr(
        conv_mod,
        "async_session_maker",
        _mock_session_returning(SimpleNamespace(user_id="usr-1", status="revoked")),
    )
    with pytest.raises(HTTPException) as exc400:
        await conv_mod._validate_desktop_device_access(
            device_id="ddev-revoked", org_id="org-1", user_id="usr-1"
        )
    assert exc400.value.status_code == 400

    # Active owned device -> passes
    monkeypatch.setattr(
        conv_mod,
        "async_session_maker",
        _mock_session_returning(SimpleNamespace(user_id="usr-1", status="online")),
    )
    await conv_mod._validate_desktop_device_access(
        device_id="ddev-ok", org_id="org-1", user_id="usr-1"
    )


@pytest.mark.asyncio
async def test_write_file_tool_uses_stat_file_not_execute_on_desktop_bridge() -> None:
    from cubeplex.middleware.sandbox import _make_write_file_tool

    class _RecordingRouter:
        def __init__(self) -> None:
            self.calls: list[dict[str, Any]] = []
            self.exists = False

        async def call_rpc(self, device_id: str, **kwargs: Any) -> dict[str, Any]:
            self.calls.append({"device_id": device_id, **kwargs})
            if kwargs["namespace"] == "fs" and kwargs["method"] == "stat_file":
                if not self.exists:
                    raise DesktopBridgeError("FILE_NOT_FOUND", "missing")
                return {
                    "path": "/work/existing.txt",
                    "name": "existing.txt",
                    "is_dir": False,
                    "size": 5,
                }
            return {"ok": True}

    router = _RecordingRouter()
    sandbox = DesktopBridgeSandbox(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
    )
    tool = _make_write_file_tool(sandbox)

    # New file: fs.stat_file returns FILE_NOT_FOUND -> uploads without ever calling shell.execute.
    res = await tool.execute("tc-1", tool.parameters(file_path="/work/new.txt", content="hi"))
    assert not res.is_error
    assert [f"{c['namespace']}.{c['method']}" for c in router.calls] == [
        "fs.stat_file",
        "fs.write_bytes",
    ]

    # Existing file: fs.stat_file returns is_dir=False -> refuses overwrite without calling execute.
    router.calls.clear()
    router.exists = True
    res2 = await tool.execute(
        "tc-2", tool.parameters(file_path="/work/existing.txt", content="overwrite")
    )
    assert res2.is_error is True
    assert [f"{c['namespace']}.{c['method']}" for c in router.calls] == ["fs.stat_file"]


def test_protocol_frame_size_caps() -> None:
    from pydantic import ValidationError

    # > 128 authorized_roots rejected.
    with pytest.raises(ValidationError):
        parse_client_frame(
            {
                "type": "capabilities.update",
                "authorized_roots": [{"id": f"r{i}", "label": f"Root {i}"} for i in range(129)],
            }
        )

    # > 262_144 chars in rpc.chunk rejected.
    with pytest.raises(ValidationError):
        parse_client_frame(
            {
                "type": "rpc.chunk",
                "request_id": "req-1",
                "stream": "stdout",
                "data": "x" * 262_145,
            }
        )


def test_protocol_accepts_skills_rpc_namespace() -> None:
    from cubeplex.desktop.protocol import RpcRequestFrame

    frame = RpcRequestFrame(
        request_id="req-skill-1",
        run_id="run-1",
        conversation_id="conv-1",
        namespace="skills",
        method="check",
        params={"workspace_id": "ws-1", "safe_name": "writing", "version": "1.0.0"},
    )
    assert frame.namespace == "skills"


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_cache_hit_skips_file_load() -> None:
    router = _StubRouter()
    cached_dir = "/Users/me/Library/Application Support/cubeplex-desktop/skills-cache/ws-1/w/1.0.0"
    router.next_result = {
        "cached": True,
        "local_path": cached_dir,
    }
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    load_files = AsyncMock(return_value=[("SKILL.md", b"# Writing")])

    local_path = await sandbox.sync_skill(
        workspace_id="ws-1",
        safe_name="writing",
        version="1.0.0",
        content_hash="hash-1",
        load_files=load_files,
    )

    assert local_path == cached_dir
    load_files.assert_not_awaited()
    assert len(router.calls) == 1
    assert router.calls[0]["namespace"] == "skills"
    assert router.calls[0]["method"] == "check"


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_empty_hash_computes_fallback_digest() -> None:
    router = _StubRouter()
    router.next_result = {"local_path": "/tmp/skills-cache/default/ws-1/legacy/1.0.0"}
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    load_files = AsyncMock(return_value=[("SKILL.md", b"# Legacy")])

    local_path = await sandbox.sync_skill(
        workspace_id="ws-1",
        safe_name="legacy",
        version="1.0.0",
        content_hash="",
        load_files=load_files,
    )

    assert local_path == "/tmp/skills-cache/default/ws-1/legacy/1.0.0"
    assert [f"{c['namespace']}.{c['method']}" for c in router.calls] == ["skills.sync"]
    assert router.calls[0]["params"]["content_hash"].startswith("sha256:")
    assert len(router.calls[0]["params"]["content_hash"]) == 71


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_empty_files_returns_empty_without_sync() -> None:
    class _MissRouter(_StubRouter):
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
            await super().call_rpc(
                device_id,
                run_id=run_id,
                conversation_id=conversation_id,
                namespace=namespace,
                method=method,
                params=params,
                timeout_ms=timeout_ms,
                on_chunk=on_chunk,
            )
            return {"cached": False, "local_path": None}

    router = _MissRouter()
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    local_path = await sandbox.sync_skill(
        workspace_id="ws-1",
        safe_name="empty-skill",
        version="1.0.0",
        content_hash="hash-empty",
        load_files=AsyncMock(return_value=[]),
    )
    assert local_path == ""
    assert [f"{c['namespace']}.{c['method']}" for c in router.calls] == ["skills.check"]


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_large_bundle_uses_chunked_protocol() -> None:
    class _ChunkedRouter(_StubRouter):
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
            await super().call_rpc(
                device_id,
                run_id=run_id,
                conversation_id=conversation_id,
                namespace=namespace,
                method=method,
                params=params,
                timeout_ms=timeout_ms,
                on_chunk=on_chunk,
            )
            if method == "check":
                return {"cached": False, "local_path": None}
            if method == "sync_begin":
                return {"sync_id": "sync-42"}
            if method == "sync_chunk":
                return {"ok": True}
            if method == "sync_commit":
                return {"local_path": "/tmp/skills-cache/default/ws-1/big/1.0.0"}
            return {}

    router = _ChunkedRouter()
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    # > 2 MiB triggers chunked sync (3 chunks of 1 MiB / 1 MiB / 0.5 MiB).
    big_blob = b"A" * (2 * 1024 * 1024 + 512 * 1024)
    local_path = await sandbox.sync_skill(
        workspace_id="ws-1",
        safe_name="big",
        version="1.0.0",
        content_hash="hash-big",
        load_files=AsyncMock(return_value=[("blob.bin", big_blob)]),
    )
    assert local_path == "/tmp/skills-cache/default/ws-1/big/1.0.0"
    methods = [f"{c['namespace']}.{c['method']}" for c in router.calls]
    assert methods == [
        "skills.check",
        "skills.sync_begin",
        "skills.sync_chunk",
        "skills.sync_chunk",
        "skills.sync_chunk",
        "skills.sync_commit",
    ]
    assert router.calls[2]["params"]["append"] is False
    assert router.calls[3]["params"]["append"] is True
    assert router.calls[4]["params"]["append"] is True


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_chunked_abort_on_cancel() -> None:
    class _CancelChunkRouter(_StubRouter):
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
            await super().call_rpc(
                device_id,
                run_id=run_id,
                conversation_id=conversation_id,
                namespace=namespace,
                method=method,
                params=params,
                timeout_ms=timeout_ms,
                on_chunk=on_chunk,
            )
            if method == "check":
                return {"cached": False, "local_path": None}
            if method == "sync_begin":
                return {"sync_id": "sync-cancel"}
            if method == "sync_chunk":
                raise asyncio.CancelledError()
            return {"aborted": True}

    router = _CancelChunkRouter()
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    big_blob = b"B" * (2 * 1024 * 1024 + 10)
    with pytest.raises(asyncio.CancelledError):
        await sandbox.sync_skill(
            workspace_id="ws-1",
            safe_name="big",
            version="1.0.0",
            content_hash="hash-big",
            load_files=AsyncMock(return_value=[("blob.bin", big_blob)]),
        )
    assert [f"{c['namespace']}.{c['method']}" for c in router.calls] == [
        "skills.check",
        "skills.sync_begin",
        "skills.sync_chunk",
        "skills.sync_abort",
    ]
    assert router.calls[-1]["timeout_ms"] == 5_000


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_missing_local_path_raises() -> None:
    router = _StubRouter()
    router.next_result = {"cached": False}
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    with pytest.raises(SandboxError, match="local_path"):
        await sandbox.sync_skill(
            workspace_id="ws-1",
            safe_name="broken",
            version="1.0.0",
            content_hash="hash-broken",
            load_files=AsyncMock(return_value=[("SKILL.md", b"# Hi")]),
        )


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_cache_miss_transfers_files() -> None:
    class _TwoStepRouter(_StubRouter):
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
            await super().call_rpc(
                device_id,
                run_id=run_id,
                conversation_id=conversation_id,
                namespace=namespace,
                method=method,
                params=params,
                timeout_ms=timeout_ms,
                on_chunk=on_chunk,
            )
            if method == "check":
                return {"cached": False, "local_path": None}
            return {"local_path": "/tmp/skills-cache/ws-1/acme__tool/2.0.0"}

    router = _TwoStepRouter()
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )
    load_files = AsyncMock(
        return_value=[
            ("SKILL.md", b"# Tool"),
            ("scripts/run.py", b"print('hi')\n"),
        ]
    )

    local_path = await sandbox.sync_skill(
        workspace_id="ws-1",
        safe_name="acme__tool",
        version="2.0.0",
        content_hash="hash-2",
        load_files=load_files,
    )

    assert local_path == "/tmp/skills-cache/ws-1/acme__tool/2.0.0"
    load_files.assert_awaited_once()
    assert [f"{c['namespace']}.{c['method']}" for c in router.calls] == [
        "skills.check",
        "skills.sync",
    ]
    sync_files = router.calls[1]["params"]["files"]
    assert sync_files[0]["path"] == "SKILL.md"
    assert base64.b64decode(sync_files[1]["content_b64"]) == b"print('hi')\n"


@pytest.mark.asyncio
async def test_desktop_bridge_sync_skill_propagates_translated_error() -> None:
    router = _StubRouter()
    router.next_error = DesktopBridgeError("USER_ABORTED", "Kill switch active")
    sandbox = DesktopBridgeSandbox(
        device_id="ddev-1",
        router=router,  # type: ignore[arg-type]
        run_id="run-1",
        conversation_id="conv-1",
    )

    with pytest.raises(SandboxError, match="USER_ABORTED"):
        await sandbox.sync_skill(
            workspace_id="ws-1",
            safe_name="writing",
            version="1.0.0",
            content_hash="hash-1",
            load_files=AsyncMock(return_value=[]),
        )
