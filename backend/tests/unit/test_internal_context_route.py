"""The internal context route: auth, tool assembly, and sandbox lifetime.

No live Redis, database, or sandbox. The registry, nonce store, and provider
are pinned so the tests exercise the route itself.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime
from types import SimpleNamespace
from typing import Any

import pytest
from pydantic import BaseModel

from cubeplex.api.routes.internal_context import (
    ContextDispatchRequest,
    _command_sandbox,
    _dispatch_tool,
    _llm,
    _mcp_tools,
    _native_tools,
    _note_step,
    _tools,
    _tools_for_command,
    context_dispatch,
)
from cubeplex.services.call_bridge import (
    BridgeDisabled,
    CallFailed,
    CallInvalidInput,
    CallRateLimited,
    FunctionNotFound,
)
from cubeplex.services.context_bridge import CommandNonce


class _ReadArgs(BaseModel):
    path: str


class _ReadTool:
    """A sandbox read tool whose handler needs the handle to stay open."""

    def __init__(self, sandbox: Any) -> None:
        self.name = "read"
        self.description = "read a file"
        self.parameters = _ReadArgs
        self.sandbox = sandbox
        self.saw_open = False

    async def handler(self, tool_call_id: str, args: _ReadArgs) -> str:
        del tool_call_id
        self.saw_open = self.sandbox.open
        return args.path


class _Sandbox:
    def __init__(self) -> None:
        self.id = "sbx_1"
        self.open = True
        self.closed = False

    async def close(self) -> None:
        self.open = False
        self.closed = True


class _Provider:
    def __init__(self, sandbox: _Sandbox) -> None:
        self.sandbox = sandbox
        self.capabilities = SimpleNamespace(reconnect=True)
        self.connected: list[str] = []

    async def connect(self, instance_id: str) -> _Sandbox:
        self.connected.append(instance_id)
        return self.sandbox


def _row_with_deadline(deadline: datetime | None) -> SimpleNamespace:
    return SimpleNamespace(monitor_deadline_at=deadline)


def _command(**overrides: Any) -> CommandNonce:
    return CommandNonce(
        nonce="nonce",
        command_id="cmd_1",
        sandbox_instance_id="sbx_1",
        conversation_id="conv_1",
        org_id="org_1",
        workspace_id="ws_1",
        user_id="usr_1",
        run_id="run_1",
        status="running",
        **overrides,
    )


def _request(registry: Any = None) -> SimpleNamespace:
    return SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(context_tool_registry=registry))
    )


@pytest.mark.asyncio
async def test_pinned_registry_skips_the_sandbox_reconnect() -> None:
    tool = SimpleNamespace(name="calculator", description="calc", parameters={"type": "object"})

    async def execute(**arguments: object) -> object:
        return {"arguments": arguments}

    tool.execute = execute
    body = ContextDispatchRequest(action="tool_list")
    response = await _tools(_request([tool]), _command(), body, redis=None)  # type: ignore[arg-type]
    assert response.result == [{"name": "calculator", "description": "calc"}]


@pytest.mark.asyncio
async def test_read_runs_while_the_reconnected_sandbox_is_open(monkeypatch) -> None:
    sandbox = _Sandbox()
    provider = _Provider(sandbox)
    built: list[_ReadTool] = []

    async def fake_command_sandbox(command: Any) -> Any:
        del command

        @asynccontextmanager
        async def _open() -> Any:
            yield sandbox

        return _open

    async def fake_tools(request: Any, command: Any, *, sandbox: Any | None = None) -> list[Any]:
        del request, command
        tool = _ReadTool(sandbox)
        built.append(tool)
        return [tool]

    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context._command_sandbox", fake_command_sandbox
    )
    monkeypatch.setattr("cubeplex.api.routes.internal_context._tools_for_command", fake_tools)
    body = ContextDispatchRequest(action="tool_call", tool_name="read", arguments={"path": "a.md"})
    response = await _tools(_request(), _command(), body, redis=_limited_redis())  # type: ignore[arg-type]

    assert response.result == "a.md"
    assert built[0].saw_open is True
    del provider


@pytest.mark.asyncio
async def test_command_sandbox_reconnects_with_the_recorded_provider(monkeypatch) -> None:
    sandbox = _Sandbox()
    provider = _Provider(sandbox)
    manager = SimpleNamespace(
        registry=SimpleNamespace(get=lambda name: provider if name == "local" else None)
    )

    class _Session:
        async def __aenter__(self) -> _Session:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, *_args: object) -> SimpleNamespace:
            return SimpleNamespace(provider="local")

    monkeypatch.setattr("cubeplex.sandbox.manager.get_sandbox_manager_or_none", lambda: manager)
    monkeypatch.setattr("cubeplex.db.async_session_maker", lambda: _Session(), raising=False)

    opener = await _command_sandbox(_command())
    assert opener is not None
    async with opener() as attached:
        assert attached is sandbox
        assert provider.connected == ["sbx_1"]
        assert sandbox.closed is False
    assert sandbox.closed is True


def test_native_tools_are_the_four_read_only_names(monkeypatch) -> None:
    class _Tool:
        def __init__(self, name: str) -> None:
            self.name = name

    monkeypatch.setattr(
        "cubeplex.tools.registry.list_builtin_tools",
        lambda: [_Tool("calculator"), _Tool("datetime"), _Tool("execute"), _Tool("write")],
    )
    monkeypatch.setattr(
        "cubeplex.tools.builtin.memory.create_memory_tools",
        lambda **_kwargs: [_Tool("memory_search"), _Tool("memory_save")],
    )
    monkeypatch.setattr(
        "cubeplex.middleware.sandbox._make_file_read_tool",
        lambda sandbox, conversation_id: _Tool("read"),
    )

    names = {tool.name for tool in _native_tools(_command(), sandbox=object())}
    assert names == {"calculator", "datetime", "memory_search", "read"}


@pytest.mark.asyncio
async def test_dispatch_rejects_a_nonce_that_does_not_match(monkeypatch) -> None:
    from fastapi import HTTPException

    command = _command()

    class _Authenticator:
        async def verify(self, request: Any) -> SimpleNamespace:
            del request
            return SimpleNamespace(sandbox_id=command.sandbox_instance_id)

    async def load(_redis: Any, command_id: str) -> CommandNonce:
        assert command_id == command.command_id
        return command

    monkeypatch.setattr("cubeplex.api.routes.internal_context.load_command_nonce", load)
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace()),
        headers={
            "x-codemode-command-id": command.command_id,
            "x-codemode-nonce": "wrong-nonce",
        },
    )
    body = ContextDispatchRequest(action="tool_list")
    with pytest.raises(HTTPException) as caught:
        await context_dispatch(
            body, request, session=None, redis=None, authenticator=_Authenticator()
        )  # type: ignore[arg-type]
    assert caught.value.status_code == 401


@pytest.mark.asyncio
async def test_llm_dispatch_uses_the_sandbox_surface(monkeypatch) -> None:
    seen: dict[str, Any] = {}

    async def fake_dispatch(
        context: Any, name: str, arguments: dict[str, Any], **kwargs: Any
    ) -> str:
        seen["surface"] = context.surface
        seen["name"] = name
        seen["quota_key"] = kwargs["policy"].quota_key
        return "classified"

    monkeypatch.setattr("cubeplex.api.routes.internal_context.dispatch", fake_dispatch)
    encryption = object()
    tracer = object()
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(encryption_backend=encryption, tracer=tracer))
    )
    body = ContextDispatchRequest(action="llm_classify", arguments={"text": "hi"})
    response = await _llm(request, session=None, redis=None, command=_command(), body=body)  # type: ignore[arg-type]
    assert response.result == "classified"
    assert seen == {"surface": "sandbox", "name": "llm.classify", "quota_key": "sandbox"}


@pytest.mark.asyncio
async def test_tool_call_records_start_and_end(monkeypatch) -> None:
    notes: list[dict[str, Any]] = []

    async def note(_redis: Any, command: Any, **kwargs: Any) -> str:
        notes.append({"command_id": command.command_id, **kwargs})
        return kwargs.get("step_id") or "step-1"

    async def execute(**_arguments: object) -> str:
        return "done"

    tool = SimpleNamespace(name="calculator", description="calc", parameters={"type": "object"})
    tool.execute = execute
    monkeypatch.setattr("cubeplex.api.routes.internal_context._note_step", note)
    body = ContextDispatchRequest(action="tool_call", tool_name="calculator", arguments={"a": 1})
    response = await _tools(_request([tool]), _command(), body, redis=_limited_redis())  # type: ignore[arg-type]

    assert response.result == "done"
    assert [note["phase"] for note in notes] == ["start", "end"]
    assert notes[0]["kind"] == "tool"
    assert notes[0]["name"] == "calculator"
    assert notes[1]["step_id"] == "step-1"
    assert notes[1]["summary"] == "done"


@pytest.mark.asyncio
async def test_llm_records_start_and_end(monkeypatch) -> None:
    notes: list[dict[str, Any]] = []

    async def note(_redis: Any, command: Any, **kwargs: Any) -> str:
        del command
        notes.append(kwargs)
        return kwargs.get("step_id") or "llm-1"

    async def fake_dispatch(*_args: Any, **_kwargs: Any) -> dict[str, str]:
        return {"text": "hello"}

    monkeypatch.setattr("cubeplex.api.routes.internal_context._note_step", note)
    monkeypatch.setattr("cubeplex.api.routes.internal_context.dispatch", fake_dispatch)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    body = ContextDispatchRequest(action="llm_generate", arguments={"prompt": "hi"})
    response = await _llm(request, session=None, redis=object(), command=_command(), body=body)  # type: ignore[arg-type]

    assert response.result == "hello"
    assert [note["phase"] for note in notes] == ["start", "end"]
    assert notes[0]["kind"] == "llm"
    assert notes[1]["summary"] == "hello"


@pytest.mark.asyncio
async def test_llm_classify_unwraps_the_label_and_a_denied_tool_is_noted(
    monkeypatch,
) -> None:
    notes: list[dict[str, Any]] = []

    async def note(_redis: Any, command: Any, **kwargs: Any) -> str:
        del command
        notes.append(kwargs)
        return kwargs.get("step_id") or "llm-1"

    async def fake_dispatch(*_args: Any, **_kwargs: Any) -> dict[str, str]:
        return {"label": "urgent"}

    monkeypatch.setattr("cubeplex.api.routes.internal_context._note_step", note)
    monkeypatch.setattr("cubeplex.api.routes.internal_context.dispatch", fake_dispatch)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    body = ContextDispatchRequest(
        action="llm_classify", arguments={"text": "now", "labels": ["urgent"]}
    )
    response = await _llm(request, session=None, redis=object(), command=_command(), body=body)  # type: ignore[arg-type]
    assert response.result == "urgent"
    assert notes[-1]["summary"] == "urgent"

    from fastapi import HTTPException

    tool = SimpleNamespace(name="write", description="write", parameters={"type": "object"})

    async def execute(**_arguments: object) -> str:
        return "nope"

    tool.execute = execute
    denied = ContextDispatchRequest(action="tool_call", tool_name="write", arguments={})
    with pytest.raises(HTTPException) as caught:
        await _dispatch_tool([tool], denied, _command(), redis=object())  # type: ignore[arg-type]
    assert caught.value.status_code == 403
    assert notes[-1]["phase"] == "error"
    assert notes[-1]["summary"] == "tool is not allowed"


@pytest.mark.asyncio
async def test_note_step_records_and_survives_a_recorder_failure(monkeypatch) -> None:
    seen: dict[str, Any] = {}

    async def fake_record(redis: Any, **kwargs: Any) -> None:
        del redis
        seen.update(kwargs)

    monkeypatch.setattr("cubeplex.api.routes.internal_context.record_nested_step", fake_record)
    command = _command()
    chosen = await _note_step(
        object(),  # type: ignore[arg-type]
        command,
        kind="tool",
        name="read",
        phase="end",
        step_id="step-9",
        summary=None,
    )
    assert chosen == "step-9"
    assert seen["summary"] == ""
    assert seen["parent_tool_call_id"] == command.tool_call_id

    async def boom(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("redis down")

    monkeypatch.setattr("cubeplex.api.routes.internal_context.record_nested_step", boom)
    generated = await _note_step(
        object(),  # type: ignore[arg-type]
        command,
        kind="llm",
        name="llm.generate",
        phase="start",
    )
    assert generated


@pytest.mark.asyncio
async def test_llm_forwards_encryption_and_tracer_and_maps_errors(monkeypatch) -> None:
    from fastapi import HTTPException

    seen: dict[str, Any] = {}
    encryption = object()
    tracer = object()

    async def capture(context: Any, name: str, arguments: dict[str, Any], **kwargs: Any) -> str:
        del name, arguments, kwargs
        seen["encryption"] = context.encryption_backend
        seen["tracer"] = context.tracer
        return "ok"

    monkeypatch.setattr("cubeplex.api.routes.internal_context.dispatch", capture)
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(encryption_backend=encryption, tracer=tracer))
    )
    body = ContextDispatchRequest(action="llm_generate", arguments={"prompt": "hi"})
    await _llm(request, session=None, redis=None, command=_command(), body=body)  # type: ignore[arg-type]
    assert seen == {"encryption": encryption, "tracer": tracer}

    for exc, code in (
        (FunctionNotFound("missing"), 404),
        (CallInvalidInput("bad"), 400),
        (CallRateLimited("slow"), 429),
        (BridgeDisabled(), 503),
        (CallFailed("boom"), 502),
    ):

        async def fail(*_args: Any, _exc: Exception = exc, **_kwargs: Any) -> Any:
            raise _exc

        monkeypatch.setattr("cubeplex.api.routes.internal_context.dispatch", fail)
        with pytest.raises(HTTPException) as caught:
            await _llm(request, session=None, redis=None, command=_command(), body=body)  # type: ignore[arg-type]
        assert caught.value.status_code == code


@pytest.mark.asyncio
async def test_tools_for_command_combines_native_and_mcp(monkeypatch) -> None:
    native = SimpleNamespace(name="calculator")
    mcp = SimpleNamespace(name="linear__list_issues")

    async def fake_mem_enabled(command: Any, *, session: Any = None) -> bool:
        del command, session
        return True

    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context._is_workspace_memory_enabled",
        fake_mem_enabled,
    )
    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context._native_tools",
        lambda command, sandbox=None, *, memory_enabled=True: [native],
    )

    async def fake_mcp(request: Any, command: Any) -> list[Any]:
        del request, command
        return [mcp]

    monkeypatch.setattr("cubeplex.api.routes.internal_context._mcp_tools", fake_mcp)
    combined = await _tools_for_command(_request(), _command(), sandbox=object())
    assert combined == [native, mcp]


@pytest.mark.asyncio
async def test_tools_for_command_propagates_memory_enabled_false(monkeypatch) -> None:
    seen: list[bool] = []

    async def fake_mem_enabled(command: Any, *, session: Any = None) -> bool:
        del command, session
        return False

    def fake_native(command: Any, sandbox: Any = None, *, memory_enabled: bool = True) -> list[Any]:
        del command, sandbox
        seen.append(memory_enabled)
        return []

    async def fake_mcp(request: Any, command: Any) -> list[Any]:
        del request, command
        return []

    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context._is_workspace_memory_enabled",
        fake_mem_enabled,
    )
    monkeypatch.setattr("cubeplex.api.routes.internal_context._native_tools", fake_native)
    monkeypatch.setattr("cubeplex.api.routes.internal_context._mcp_tools", fake_mcp)

    await _tools_for_command(_request(), _command(), sandbox=object())
    assert seen == [False]


@pytest.mark.asyncio
async def test_mcp_tools_builds_workspace_loader_and_survives_errors(monkeypatch) -> None:
    loaded_tool = SimpleNamespace(name="linear__list_issues")

    class _Session:
        async def __aenter__(self) -> _Session:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

    async def fake_loader(**kwargs: Any) -> tuple[list[Any], list[Any]]:
        assert kwargs["workspace_id"] == "ws_1"
        assert kwargs["user_id"] == "usr_1"
        return [loaded_tool], []

    monkeypatch.setattr("cubeplex.db.async_session_maker", lambda: _Session(), raising=False)
    monkeypatch.setattr(
        "cubeplex.credentials.dependencies.build_credential_service", lambda *a, **k: object()
    )
    monkeypatch.setattr(
        "cubeplex.mcp.cubeloop_runtime.load_workspace_mcp_tools_for_cubeloop", fake_loader
    )
    request = SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(
                encryption_backend=object(),
                mcp_user_token_signer=object(),
                redis=object(),
            )
        )
    )
    assert await _mcp_tools(request, _command()) == [loaded_tool]  # type: ignore[arg-type]

    async def broken_loader(**_kwargs: Any) -> Any:
        raise RuntimeError("boom")

    monkeypatch.setattr(
        "cubeplex.mcp.cubeloop_runtime.load_workspace_mcp_tools_for_cubeloop", broken_loader
    )
    assert await _mcp_tools(request, _command()) == []  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_context_dispatch_checks_live_row_and_dispatches(monkeypatch) -> None:
    from fastapi import HTTPException

    command = _command()

    class _Authenticator:
        async def verify(self, request: Any) -> SimpleNamespace:
            del request
            return SimpleNamespace(sandbox_id=command.sandbox_instance_id)

    async def load(_redis: Any, command_id: str) -> CommandNonce:
        assert command_id == command.command_id
        return command

    class _Session:
        def __init__(self, status: str) -> None:
            self._status = status

        async def get(self, *_args: object) -> SimpleNamespace:
            return SimpleNamespace(
                org_id=command.org_id,
                workspace_id=command.workspace_id,
                status=self._status,
            )

    monkeypatch.setattr("cubeplex.api.routes.internal_context.load_command_nonce", load)
    tool = SimpleNamespace(name="datetime", description="now", parameters={"type": "object"})
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(context_tool_registry=[tool])),
        headers={
            "x-codemode-command-id": command.command_id,
            "x-codemode-nonce": command.nonce,
        },
    )
    body = ContextDispatchRequest(action="tool_list")
    response = await context_dispatch(
        body,
        request,  # type: ignore[arg-type]
        session=_Session("running"),  # type: ignore[arg-type]
        redis=None,  # type: ignore[arg-type]
        authenticator=_Authenticator(),  # type: ignore[arg-type]
    )
    assert response.result == [{"name": "datetime", "description": "now"}]

    with pytest.raises(HTTPException) as dead:
        await context_dispatch(
            body,
            request,  # type: ignore[arg-type]
            session=_Session("exited"),  # type: ignore[arg-type]
            redis=None,  # type: ignore[arg-type]
            authenticator=_Authenticator(),  # type: ignore[arg-type]
        )
    assert dead.value.status_code == 403


class _CountingRedis:
    def __init__(self) -> None:
        self.counters: dict[str, int] = {}

    async def set(self, key: str, value: int, ex: int | None = None, nx: bool = False) -> bool:
        del ex
        if nx and key in self.counters:
            return False
        self.counters[key] = int(value)
        return True

    async def incr(self, key: str) -> int:
        self.counters[key] = self.counters.get(key, 0) + 1
        return self.counters[key]


def _limited_redis(limit: int = 1) -> SimpleNamespace:
    return SimpleNamespace(client=_CountingRedis(), key_prefix="unit")


@pytest.mark.asyncio
async def test_tool_call_is_rate_limited_per_command(monkeypatch) -> None:
    from fastapi import HTTPException

    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context.config.get",
        lambda key, default=None: 1 if key == "codemode.rate_limit_per_minute" else default,
    )
    notes: list[str] = []

    async def note(_redis: Any, command: Any, **kwargs: Any) -> str:
        del command
        notes.append(kwargs["phase"])
        return kwargs.get("step_id") or "step-1"

    async def execute(**_arguments: object) -> str:
        return "done"

    tool = SimpleNamespace(name="calculator", description="calc", parameters={"type": "object"})
    tool.execute = execute
    other = SimpleNamespace(name="datetime", description="now", parameters={"type": "object"})
    other.execute = execute
    monkeypatch.setattr("cubeplex.api.routes.internal_context._note_step", note)
    body = ContextDispatchRequest(action="tool_call", tool_name="calculator", arguments={})
    redis = _limited_redis()
    first = await _dispatch_tool([tool, other], body, _command(), redis)  # type: ignore[arg-type]
    assert first.result == "done"
    # A different tool name shares the command's one bucket.
    rotated = ContextDispatchRequest(action="tool_call", tool_name="datetime", arguments={})
    with pytest.raises(HTTPException) as caught:
        await _dispatch_tool([tool, other], rotated, _command(), redis)  # type: ignore[arg-type]
    assert caught.value.status_code == 429
    assert caught.value.headers is not None
    assert caught.value.headers["Retry-After"] == "60"
    assert notes[-1] == "error"


@pytest.mark.asyncio
async def test_tool_list_does_not_consume_the_call_budget(monkeypatch) -> None:
    counted = {"calls": 0}

    async def count(*_args: Any, **_kwargs: Any) -> None:
        counted["calls"] += 1

    monkeypatch.setattr("cubeplex.api.routes.internal_context.enforce_rate_limit", count)
    tool = SimpleNamespace(name="calculator", description="calc", parameters={"type": "object"})
    body = ContextDispatchRequest(action="tool_list")
    response = await _dispatch_tool([tool], body, _command(), redis=object())  # type: ignore[arg-type]
    assert response.result == [{"name": "calculator", "description": "calc"}]
    assert counted["calls"] == 0


@pytest.mark.asyncio
async def test_hung_tool_call_times_out(monkeypatch) -> None:
    from fastapi import HTTPException

    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context._tool_timeout_seconds",
        lambda _command, _row=None: 0.01,
    )

    async def execute(**_arguments: object) -> str:
        await asyncio.sleep(5)
        return "late"

    tool = SimpleNamespace(name="calculator", description="calc", parameters={"type": "object"})
    tool.execute = execute
    body = ContextDispatchRequest(action="tool_call", tool_name="calculator", arguments={})
    with pytest.raises(HTTPException) as caught:
        await _dispatch_tool([tool], body, _command(), _limited_redis())  # type: ignore[arg-type]
    assert caught.value.status_code == 502
    assert caught.value.detail == "timed out"


def test_tool_timeout_is_the_shorter_of_the_cap_and_the_deadline(monkeypatch) -> None:
    from datetime import UTC, datetime, timedelta

    from cubeplex.api.routes.internal_context import _tool_timeout_seconds

    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context.config.get",
        lambda key, default=None: 30 if key == "codemode.tool_timeout_seconds" else default,
    )
    command = _command()
    soon = _row_with_deadline(datetime.now(UTC) + timedelta(seconds=5))
    assert 0 < _tool_timeout_seconds(command, soon) <= 5
    later = _row_with_deadline(datetime.now(UTC) + timedelta(seconds=120))
    assert _tool_timeout_seconds(command, later) == 30
    past = _row_with_deadline(datetime.now(UTC) - timedelta(seconds=1))
    assert _tool_timeout_seconds(command, past) == 0
    # The nonce itself has no deadline. Without the command row, the cap applies.
    assert _tool_timeout_seconds(command) == 30
    assert _tool_timeout_seconds(command, _row_with_deadline(None)) == 30


def test_execute_nonce_deadline_bounds_both_tool_and_llm_timeouts(monkeypatch) -> None:
    from datetime import UTC, datetime, timedelta

    from cubeplex.api.routes.internal_context import _llm_timeout_seconds, _tool_timeout_seconds

    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context.config.get",
        lambda key, default=None: (
            30
            if key in {"codemode.tool_timeout_seconds", "codemode.llm_timeout_seconds"}
            else default
        ),
    )
    soon = (datetime.now(UTC) + timedelta(seconds=6)).isoformat()
    command = _command(deadline_at=soon)
    execute_row = _row_with_deadline(None)
    assert 0 < _tool_timeout_seconds(command, execute_row) <= 6
    assert 0 < _llm_timeout_seconds(command, execute_row) <= 6


@pytest.mark.asyncio
async def test_llm_dispatch_clamps_timeout_to_command_deadline(monkeypatch) -> None:
    from datetime import UTC, datetime, timedelta
    from types import SimpleNamespace

    from cubeplex.api.routes.internal_context import ContextDispatchRequest, _llm
    from cubeplex.cache import RedisHandle

    seen: list[float] = []

    async def fake_dispatch(context, name, args, *, redis, policy):
        del context, name, args, redis
        seen.append(policy.timeout_seconds)
        return {"text": "ok"}

    async def _noop(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr("cubeplex.api.routes.internal_context.dispatch", fake_dispatch)
    monkeypatch.setattr("cubeplex.api.routes.internal_context.record_nested_step", _noop)
    soon = (datetime.now(UTC) + timedelta(seconds=4)).isoformat()
    command = _command(deadline_at=soon)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    body = ContextDispatchRequest(action="llm_generate", arguments={"prompt": "hi"})
    await _llm(request, object(), RedisHandle(client=object(), key_prefix="p"), command, body, None)
    assert len(seen) == 1
    assert 0 < seen[0] <= 4


@pytest.mark.asyncio
async def test_tool_call_invalid_input_and_execution_errors_return_400_and_502(monkeypatch) -> None:
    from fastapi import HTTPException

    from cubeplex.api.routes.internal_context import ContextDispatchRequest, _dispatch_tool
    from cubeplex.cache import RedisHandle
    from cubeplex.services.call_bridge import CallFailed, CallInvalidInput

    steps: list[tuple[str, str]] = []

    async def fake_note(_redis, _cmd, *, kind, name, phase, step_id="", summary=""):
        del kind, name
        steps.append((phase, str(summary)))
        return step_id or "step_1"

    async def noop_limit(*_args, **_kwargs) -> None:
        return None

    monkeypatch.setattr("cubeplex.api.routes.internal_context._note_step", fake_note)
    monkeypatch.setattr("cubeplex.api.routes.internal_context.enforce_rate_limit", noop_limit)
    monkeypatch.setattr("cubeplex.api.routes.internal_context._tool_is_allowed", lambda _n: True)

    async def raise_invalid(*_args, **_kwargs):
        raise CallInvalidInput("missing path")

    monkeypatch.setattr("cubeplex.api.routes.internal_context.tool_call", raise_invalid)
    with pytest.raises(HTTPException) as bad:
        await _dispatch_tool(
            SimpleNamespace(flat_tools=[]),
            ContextDispatchRequest(action="tool_call", tool_name="read", arguments={}),
            _command(),
            RedisHandle(client=object(), key_prefix="p"),
        )
    assert bad.value.status_code == 400
    assert "missing path" in str(bad.value.detail)
    assert steps[-1] == ("error", "missing path")

    async def raise_failed(*_args, **_kwargs):
        raise CallFailed("file not found")

    monkeypatch.setattr("cubeplex.api.routes.internal_context.tool_call", raise_failed)
    with pytest.raises(HTTPException) as err:
        await _dispatch_tool(
            SimpleNamespace(flat_tools=[]),
            ContextDispatchRequest(
                action="tool_call", tool_name="read", arguments={"path": "/missing"}
            ),
            _command(),
            RedisHandle(client=object(), key_prefix="p"),
        )
    assert err.value.status_code == 502
    assert "file not found" in str(err.value.detail)
    assert steps[-1] == ("error", "file not found")
