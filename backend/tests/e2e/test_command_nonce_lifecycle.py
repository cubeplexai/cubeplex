"""E2E lifecycle tests for managed command nonces against real Postgres and Redis."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio
from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from cubeplex.cache import RedisHandle
from cubeplex.config import config as _cubeplex_config
from cubeplex.middleware import sandbox as sandbox_module
from cubeplex.middleware.sandbox import SandboxMiddleware, _ExecuteArgs, _ReservedCommand
from cubeplex.models import BackgroundTask, SandboxCommand
from cubeplex.models.conversation_execution import ConversationExecutionAdmission
from cubeplex.sandbox.base import ProcessHandle, ProcessSnapshot, Sandbox
from cubeplex.services.context_bridge import load_command_nonce, nonce_key
from tests.e2e import test_background_task_reservation as reservation_fixtures
from tests.e2e.conftest import DEFAULT_ORG_ID, DEFAULT_WS_ID
from tests.e2e.test_background_task_reservation import ReservationContext

reservation_context = reservation_fixtures.reservation_context


def _redis_prefix() -> str:
    base = str(_cubeplex_config.get("redis.key_prefix", "cubeplex"))
    env_name = os.getenv("ENV_FOR_DYNACONF", "test")
    return f"{base}:{env_name}"


@pytest_asyncio.fixture
async def redis_handle(redis_client: Redis) -> RedisHandle:
    return RedisHandle(client=redis_client, key_prefix=_redis_prefix())


def _sandbox(context: ReservationContext) -> MagicMock:
    sandbox = MagicMock(spec=Sandbox)
    sandbox.id = context.details.sandbox_instance_id
    sandbox.user_sandbox_id = context.details.user_sandbox_id
    sandbox.workdir = "/workspace"
    sandbox.supports_background.return_value = True
    sandbox.ensure_created = AsyncMock()
    sandbox.upload = AsyncMock()

    async def _start(
        _command: str,
        *,
        timeout: int | None = None,
        envs: dict[str, str] | None = None,
        on_started: Any = None,
    ) -> ProcessHandle:
        del timeout, envs
        if on_started is not None:
            await on_started("provider-process")
        return ProcessHandle(command_id="", provider_ref="provider-process")

    sandbox.start = AsyncMock(side_effect=_start)
    return sandbox


async def test_nonce_created_on_reserve_survives_cursor_and_deletes_on_exit(
    db_session: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession],
    reservation_context: ReservationContext,
    redis_handle: RedisHandle,
) -> None:
    admission = await db_session.get(
        ConversationExecutionAdmission,
        reservation_context.admission_id,
    )
    assert admission is not None and admission.run_id is not None
    middleware = SandboxMiddleware(
        sandbox=_sandbox(reservation_context),
        conversation_id=reservation_context.conversation_id,
        workspace_id=DEFAULT_WS_ID,
        org_id=DEFAULT_ORG_ID,
        user_id=admission.actor_user_id,
        run_id=admission.run_id,
        admission_id=admission.id,
        owner_token="foreground-owner",
        session_factory=session_factory,
        redis=redis_handle,
    )
    reserved = await middleware._persist_reserve(
        command_id="unused-proposed-id",
        tool_call_id="tool-nonce-roundtrip",
        command="python script.py",
        description="Run script",
        notify_on_complete=True,
        log_path="/workspace/.cubeplex/nonce.log",
        timeout_seconds=120,
    )
    assert isinstance(reserved, _ReservedCommand)

    starting = await load_command_nonce(redis_handle, reserved.command_id)
    assert starting is not None
    assert starting.status == "starting"
    assert starting.sandbox_instance_id == reservation_context.details.sandbox_instance_id
    env = middleware.command_env(reserved.command_id)
    assert env is not None
    assert env["CUBEPLEX_COMMAND_ID"] == reserved.command_id
    assert env["CUBEPLEX_COMMAND_NONCE"] == starting.nonce
    assert env["CUBEPLEX_BRIDGE_URL"] == "http://127.0.0.1:8319"

    key = nonce_key(redis_handle.key_prefix, reserved.command_id)
    ttl_before = await redis_handle.client.ttl(key)
    assert 60 <= ttl_before <= 120

    await middleware._persist_running(reserved.command_id, "proc-42")
    running = await load_command_nonce(redis_handle, reserved.command_id)
    assert running is not None
    assert running.status == "running"
    assert running.provider_ref == "proc-42"
    ttl_after = await redis_handle.client.ttl(key)
    assert 1 <= ttl_after <= ttl_before

    await middleware._persist_cursor(reserved.command_id, "cursor-1")
    assert await load_command_nonce(redis_handle, reserved.command_id) is not None

    await middleware._persist_exited(reserved.command_id, exit_code=0, notify=True)
    assert await load_command_nonce(redis_handle, reserved.command_id) is None
    assert middleware.command_env(reserved.command_id) is None


async def test_provider_start_failure_deletes_nonce_immediately(
    db_session: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession],
    reservation_context: ReservationContext,
    redis_handle: RedisHandle,
) -> None:
    admission = await db_session.get(
        ConversationExecutionAdmission,
        reservation_context.admission_id,
    )
    assert admission is not None and admission.run_id is not None
    sandbox = _sandbox(reservation_context)
    sandbox.start = AsyncMock(side_effect=RuntimeError("provider unavailable"))
    middleware = SandboxMiddleware(
        sandbox=sandbox,
        conversation_id=reservation_context.conversation_id,
        workspace_id=DEFAULT_WS_ID,
        org_id=DEFAULT_ORG_ID,
        user_id=admission.actor_user_id,
        run_id=admission.run_id,
        admission_id=admission.id,
        owner_token="foreground-owner",
        session_factory=session_factory,
        redis=redis_handle,
    )
    execute = next(tool for tool in middleware.tools if tool.name == "execute")

    with pytest.raises(RuntimeError, match="provider unavailable"):
        await execute.execute(
            "tool-nonce-start-failure",
            _ExecuteArgs(
                command="python script.py",
                description="Run script",
                background=True,
            ),
        )

    raw_keys = [
        k
        async for k in redis_handle.client.scan_iter(
            match=f"{redis_handle.key_prefix}:codemode:nonce:*"
        )
    ]
    assert raw_keys == []


async def test_background_handoff_keeps_nonce_live_until_terminal(
    db_session: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession],
    reservation_context: ReservationContext,
    redis_handle: RedisHandle,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sandbox_module, "AUTO_BACKGROUND_SECONDS", 0)
    admission = await db_session.get(
        ConversationExecutionAdmission,
        reservation_context.admission_id,
    )
    assert admission is not None and admission.run_id is not None
    sandbox = _sandbox(reservation_context)
    sandbox.poll = AsyncMock(return_value=ProcessSnapshot(status="running", log_cursor="cursor-9"))
    middleware = SandboxMiddleware(
        sandbox=sandbox,
        conversation_id=reservation_context.conversation_id,
        workspace_id=DEFAULT_WS_ID,
        org_id=DEFAULT_ORG_ID,
        user_id=admission.actor_user_id,
        run_id=admission.run_id,
        admission_id=admission.id,
        owner_token="foreground-owner",
        session_factory=session_factory,
        redis=redis_handle,
    )
    execute = next(tool for tool in middleware.tools if tool.name == "execute")

    result = await execute.execute(
        "tool-nonce-handoff",
        _ExecuteArgs(command="python long_job.py", description="Long job"),
    )
    assert isinstance(result.details, dict)
    command_id = str(result.details["command_id"])
    task_id = str(result.details["task_id"])

    live = await load_command_nonce(redis_handle, command_id)
    assert live is not None and live.status == "running"
    assert live.provider_ref == "provider-process"
    task = await db_session.get(BackgroundTask, task_id)
    command = await db_session.get(SandboxCommand, command_id)
    assert task is not None and command is not None
    assert task.backgrounded_at is not None
    assert command.status == "starting"
    assert datetime.now(UTC) > task.created_at


async def test_killed_command_deletes_nonce(
    db_session: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession],
    reservation_context: ReservationContext,
    redis_handle: RedisHandle,
) -> None:
    admission = await db_session.get(
        ConversationExecutionAdmission,
        reservation_context.admission_id,
    )
    assert admission is not None and admission.run_id is not None
    middleware = SandboxMiddleware(
        sandbox=_sandbox(reservation_context),
        conversation_id=reservation_context.conversation_id,
        workspace_id=DEFAULT_WS_ID,
        org_id=DEFAULT_ORG_ID,
        user_id=admission.actor_user_id,
        run_id=admission.run_id,
        admission_id=admission.id,
        owner_token="foreground-owner",
        session_factory=session_factory,
        redis=redis_handle,
    )
    reserved = await middleware._persist_reserve(
        command_id="unused-proposed-id",
        tool_call_id="tool-nonce-kill",
        command="python script.py",
        description="Kill script",
        notify_on_complete=False,
        log_path="/workspace/.cubeplex/kill.log",
        timeout_seconds=120,
    )
    assert isinstance(reserved, _ReservedCommand)
    assert await load_command_nonce(redis_handle, reserved.command_id) is not None

    await middleware._persist_killed(reserved.command_id)
    assert await load_command_nonce(redis_handle, reserved.command_id) is None
    assert middleware.command_env(reserved.command_id) is None
