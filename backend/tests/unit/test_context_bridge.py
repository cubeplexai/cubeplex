"""Default-deny adapter, the command-nonce store, and its lifecycle. No live Redis."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from pydantic import BaseModel

from cubeplex.sandbox_env.context_bridge import ToolNotAllowed, tool_call, tool_describe, tool_list
from cubeplex.services.context_bridge import CommandNonce, nonce_key
from cubeplex.services.context_bridge.nonce_store import (
    delete_command_nonce,
    load_command_nonce,
    mark_command_nonce_running,
    store_command_nonce,
)


class _Tool:
    def __init__(self, name: str, result: object = "ok") -> None:
        self.name = name
        self.description = f"{name} tool"
        self.parameters = {"type": "object"}
        self.result = result

    async def execute(self, **arguments: object) -> object:
        return {"name": self.name, "arguments": arguments, "result": self.result}


def _registry() -> SimpleNamespace:
    return SimpleNamespace(
        flat_tools=[
            _Tool("read"),
            _Tool("calculator"),
            _Tool("datetime"),
            _Tool("memory_search"),
            _Tool("linear__list_issues"),
            _Tool("write"),
            _Tool("execute"),
            _Tool("ask_user"),
        ]
    )


def test_tool_list_hides_everything_outside_the_whitelist() -> None:
    names = [item["name"] for item in tool_list(_registry())]
    assert names == ["read", "calculator", "datetime", "memory_search", "linear__list_issues"]


@pytest.mark.asyncio
async def test_whitelisted_tool_runs_and_forbidden_tool_does_not() -> None:
    registry = _registry()
    described = tool_describe(registry, "linear__list_issues")
    assert described["parameters"] == {"type": "object"}
    result = await tool_call(registry, "read", {"path": "/workspace/notes.md"})
    assert result["arguments"] == {"path": "/workspace/notes.md"}
    for name in ("write", "execute", "ask_user", "not_a_tool", "mcp.read"):
        with pytest.raises(ToolNotAllowed):
            await tool_call(registry, name, {})


class _SearchArgs(BaseModel):
    query: str


class _AgentTool:
    """Same shape as cubeloop's AgentTool: a model class, not a schema dict."""

    def __init__(self) -> None:
        self.name = "Web_Tools__search-docs"
        self.description = "search"
        self.parameters = _SearchArgs
        self.seen: tuple[object, ...] | None = None

    async def handler(self, tool_call_id: str, args: _SearchArgs) -> str:
        self.seen = (tool_call_id, args.query)
        return "docs"


def test_mcp_names_keep_a_single_underscore_in_the_slug_and_hyphens() -> None:
    registry = SimpleNamespace(
        flat_tools=[
            _Tool("Web_Tools__search-docs"),
            _Tool("bad__slug__tool"),
            _Tool("linear__list_issues"),
        ]
    )
    names = [item["name"] for item in tool_list(registry)]
    assert names == ["Web_Tools__search-docs", "linear__list_issues"]


def test_tool_describe_serializes_a_pydantic_parameter_class() -> None:
    tool = _AgentTool()
    described = tool_describe(SimpleNamespace(flat_tools=[tool]), tool.name)
    assert described["parameters"]["properties"]["query"]["type"] == "string"
    assert described["parameters"]["title"] == "_SearchArgs"


@pytest.mark.asyncio
async def test_agent_tool_is_called_with_validated_args() -> None:
    tool = _AgentTool()
    result = await tool_call(SimpleNamespace(flat_tools=[tool]), tool.name, {"query": "pool"})
    assert result == "docs"
    assert tool.seen == ("codemode", "pool")


@pytest.mark.asyncio
async def test_invalid_args_and_tool_errors_preserve_cause() -> None:
    from cubeplex.services.call_bridge.types import CallFailed, CallInvalidInput

    tool = _AgentTool()
    with pytest.raises(CallInvalidInput):
        await tool_call(SimpleNamespace(flat_tools=[tool]), tool.name, {})

    async def _err_execute(_tc_id: str, _args: object) -> SimpleNamespace:
        return SimpleNamespace(content=[SimpleNamespace(text="file not found")], is_error=True)

    failing = SimpleNamespace(
        name="read",
        description="Read.",
        parameters=_SearchArgs,
        execute=_err_execute,
    )
    with pytest.raises(CallFailed, match="file not found"):
        await tool_call(SimpleNamespace(flat_tools=[failing]), "read", {"query": "missing.txt"})


class _Redis:
    def __init__(self) -> None:
        self.values: dict[str, str] = {}
        self.expires: dict[str, int] = {}

    async def set(self, key: str, value: str, ex: int | None = None, nx: bool = False) -> bool:
        if nx and key in self.values:
            return False
        self.values[key] = value
        if ex is not None:
            self.expires[key] = ex
        return True

    async def get(self, key: str) -> str | None:
        return self.values.get(key)

    async def ttl(self, key: str) -> int:
        return self.expires.get(key, -2)

    async def delete(self, key: str) -> int:
        self.expires.pop(key, None)
        return 1 if self.values.pop(key, None) is not None else 0


def _handle() -> SimpleNamespace:
    return SimpleNamespace(client=_Redis(), key_prefix="test")


def _command() -> CommandNonce:
    return CommandNonce(
        nonce="nonce",
        command_id="cmd_1",
        sandbox_instance_id="sbx_1",
        conversation_id="conv_1",
        org_id="org_1",
        workspace_id="ws_1",
        user_id="usr_1",
        run_id="run_1",
        status="starting",
    )


@pytest.mark.asyncio
async def test_nonce_round_trip_keeps_the_original_ttl() -> None:
    redis = _handle()
    await store_command_nonce(redis, _command(), ttl_seconds=90)
    key = nonce_key("test", "cmd_1")
    assert json.loads(redis.client.values[key])["status"] == "starting"

    loaded = await load_command_nonce(redis, "cmd_1")
    assert loaded is not None and loaded.sandbox_instance_id == "sbx_1"

    await mark_command_nonce_running(redis, "cmd_1", "proc_1")
    running = await load_command_nonce(redis, "cmd_1")
    assert running is not None
    assert running.status == "running"
    assert running.provider_ref == "proc_1"
    assert redis.client.expires[key] == 90

    await delete_command_nonce(redis, "cmd_1")
    assert await load_command_nonce(redis, "cmd_1") is None


@pytest.mark.asyncio
async def test_managed_command_nonce_follows_reserve_running_and_terminal() -> None:
    """Reserve writes it, running keeps the ttl, a cursor does not delete it."""
    from datetime import UTC, datetime, timedelta
    from unittest.mock import AsyncMock, MagicMock

    from cubeplex.middleware.sandbox import SandboxMiddleware

    redis = _handle()
    sandbox = MagicMock()
    sandbox.user_sandbox_id = "usb_1"
    sandbox.ensure_created = AsyncMock()
    middleware = SandboxMiddleware(
        sandbox=sandbox,
        conversation_id="conv_1",
        workspace_id="ws_1",
        org_id="org_1",
        user_id="usr_1",
        run_id="run_1",
        admission_id="adm_1",
        owner_token="own_1",
        redis=redis,
    )
    reservation = MagicMock()
    reservation.created = True
    reservation.command.id = "cmd_1"
    reservation.command.sandbox_instance_id = "sbx_1"
    reservation.command.log_path = "/tmp/cmd.log"
    reservation.task.id = "task_1"
    reservation.task.deadline_at = None

    class _Service:
        def __init__(self, *_args: object, **_kwargs: object) -> None:
            return None

        async def reserve_task(self, **_kwargs: object) -> MagicMock:
            return reservation

        async def begin_start(self, **_kwargs: object) -> bool:
            return True

    class _Session:
        async def __aenter__(self) -> _Session:
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def get(self, *_args: object) -> MagicMock:
            return MagicMock(sandbox_id="sbx_1", provider="local")

        async def commit(self) -> None:
            return None

    middleware._session_factory = lambda: _Session()
    import cubeplex.services.background_tasks as background_tasks

    original = background_tasks.BackgroundTaskService
    background_tasks.BackgroundTaskService = _Service  # type: ignore[misc]
    try:
        reserved = await middleware._persist_reserve(
            command_id="ignored",
            tool_call_id="call_1",
            command="python script.py",
            description="run",
            notify_on_complete=False,
            log_path="/tmp/cmd.log",
            timeout_seconds=90,
        )
    finally:
        background_tasks.BackgroundTaskService = original  # type: ignore[misc]

    assert reserved is not False
    stored = await load_command_nonce(redis, "cmd_1")
    assert stored is not None and stored.status == "starting"
    assert stored.deadline_at is not None
    env = middleware.command_env("cmd_1")
    assert env is not None
    assert env["CUBEPLEX_COMMAND_ID"] == "cmd_1"
    assert env["CUBEPLEX_COMMAND_NONCE"] == stored.nonce
    assert env["CUBEPLEX_BRIDGE_URL"] == "http://127.0.0.1:8319"

    await middleware._mark_command_nonce_running("cmd_1", "proc_1")
    running = await load_command_nonce(redis, "cmd_1")
    assert running is not None and running.status == "running"
    assert running.provider_ref == "proc_1"
    assert redis.client.expires[nonce_key("test", "cmd_1")] == 90

    # A running observation must not touch the nonce. The real writer needs a
    # database session, so the failure here is the point: the key survives it.
    with pytest.raises(AttributeError):
        await middleware._persist_cursor("cmd_1", "cursor")
    assert await load_command_nonce(redis, "cmd_1") is not None

    middleware._persisted_command_status = AsyncMock(return_value="exited")
    await middleware._clear_nonce_if_terminal("cmd_1")
    assert await load_command_nonce(redis, "cmd_1") is None
    assert middleware.command_env("cmd_1") is None

    deadline = datetime.now(UTC) + timedelta(seconds=30)
    assert (
        middleware._nonce_ttl(
            timeout_seconds=None, monitor_deadline_at=deadline, now=datetime.now(UTC)
        )
        >= 25
    )
    assert (
        middleware._nonce_ttl(timeout_seconds=None, monitor_deadline_at=None, now=datetime.now(UTC))
        == 3600
    )
