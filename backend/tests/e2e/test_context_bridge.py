"""E2E tests for POST /api/v1/internal/context/dispatch with real Postgres and Redis."""

from __future__ import annotations

import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import httpx
import pytest_asyncio
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool
from sqlmodel import col

import cubeplex.db as _cubeplex_db
from cubeplex.api.app import create_app
from cubeplex.cache import RedisHandle
from cubeplex.config import config as _cubeplex_config
from cubeplex.db.engine import _build_database_url, engine
from cubeplex.db.session import get_session
from cubeplex.models import (
    BackgroundTask,
    Conversation,
    ConversationExecutionAdmission,
    Organization,
    OrgPreinstalledTombstone,
    OrgSkillInstall,
    SandboxCommand,
    User,
    UserSandbox,
    Workspace,
    WorkspaceSkillBinding,
)
from cubeplex.models.background_task import BackgroundTaskState
from cubeplex.models.sandbox_command import SandboxCommandStatus
from cubeplex.sandbox_env.exchange_auth import DevSharedSecretAuthenticator
from cubeplex.services.context_bridge import (
    CommandNonce,
    delete_command_nonce,
    store_command_nonce,
)

_DEV_TOKEN = "test-egress-token"


@asynccontextmanager
async def _lifespan_context(app: Any) -> AsyncIterator[None]:
    async with app.router.lifespan_context(app):
        yield


@dataclass(frozen=True)
class _ContextSeed:
    client: httpx.AsyncClient
    session_maker: async_sessionmaker[AsyncSession]
    redis_handle: RedisHandle
    org_id: str
    workspace_id: str
    user_id: str
    conversation_id: str
    sandbox_id: str
    command_id: str
    nonce: str


class _FakeTool:
    def __init__(self, name: str, description: str = "") -> None:
        self.name = name
        self.description = description or f"{name} tool"
        self.parameters = {"type": "object"}

    async def execute(self, **arguments: object) -> dict[str, Any]:
        return {"tool": self.name, "arguments": arguments}


@pytest_asyncio.fixture
async def context_seed() -> AsyncIterator[_ContextSeed]:
    url = _build_database_url()
    test_engine = create_async_engine(url, poolclass=NullPool)
    test_session_maker = async_sessionmaker(
        test_engine, class_=AsyncSession, expire_on_commit=False
    )
    previous_session_maker = _cubeplex_db.async_session_maker
    _cubeplex_db.async_session_maker = test_session_maker

    tag = secrets.token_hex(4)
    org_id = f"org-ctx-{tag}"
    ws_id = f"ws-ctx-{tag}"
    user_id = f"u-ctx-{tag}"
    conv_id = f"conv-ctx-{tag}"
    sandbox_instance_id = f"sbx-ctx-{tag}"
    run_id = str(uuid4())
    command_id: str | None = None

    try:
        async with test_session_maker() as session:
            session.add(Organization(id=org_id, name=f"Ctx Org {tag}", slug=f"ctx-org-{tag}"))
            await session.flush()
            session.add(Workspace(id=ws_id, org_id=org_id, name=f"Ctx WS {tag}"))
            await session.flush()
            session.add(
                User(
                    id=user_id,
                    email=f"ctx-{tag}@example.com",
                    hashed_password="x",
                    is_active=True,
                    is_superuser=False,
                    is_verified=True,
                )
            )
            await session.flush()
            session.add(
                Conversation(
                    id=conv_id,
                    org_id=org_id,
                    workspace_id=ws_id,
                    creator_user_id=user_id,
                    title="context bridge e2e",
                    is_group_chat=False,
                )
            )
            await session.flush()
            usb = UserSandbox(
                org_id=org_id,
                workspace_id=ws_id,
                user_id=user_id,
                scope_type="conversation",
                scope_id=conv_id,
                sandbox_id=sandbox_instance_id,
                status="running",
                provider="local",
                image="test",
            )
            session.add(usb)
            await session.flush()
            admission = ConversationExecutionAdmission(
                org_id=org_id,
                workspace_id=ws_id,
                conversation_id=conv_id,
                actor_user_id=user_id,
                execution_generation=0,
                source_kind="user_message",
                source_id=f"web:{uuid4()}",
                run_id=run_id,
            )
            session.add(admission)
            await session.flush()
            task = BackgroundTask(
                org_id=org_id,
                workspace_id=ws_id,
                conversation_id=conv_id,
                admission_id=admission.id,
                kind="command",
                description="run script",
                originating_run_id=run_id,
                tool_call_id=f"call-{tag}",
                started_by_user_id=user_id,
                execution_generation=0,
                state=BackgroundTaskState.running.value,
            )
            session.add(task)
            await session.flush()
            cmd = SandboxCommand(
                org_id=org_id,
                workspace_id=ws_id,
                user_sandbox_id=usb.id,
                task_id=task.id,
                sandbox_instance_id=sandbox_instance_id,
                conversation_id=conv_id,
                run_id=run_id,
                tool_call_id=f"call-{tag}",
                started_by_user_id=user_id,
                command="python script.py",
                provider="local",
                status=SandboxCommandStatus.running.value,
            )
            session.add(cmd)
            await session.commit()
            command_id = cmd.id

        async def override_get_session() -> AsyncIterator[AsyncSession]:
            async with test_session_maker() as session:
                yield session

        app = create_app()
        app.state.deployment_mode = "multi_tenant"
        app.dependency_overrides[get_session] = override_get_session
        assert isinstance(app.state.sidecar_authenticator, DevSharedSecretAuthenticator)

        nonce = secrets.token_urlsafe(24)
        async with _lifespan_context(app):
            app.state.context_tool_registry = SimpleNamespace(
                flat_tools=[
                    _FakeTool("read"),
                    _FakeTool("calculator"),
                    _FakeTool("datetime"),
                    _FakeTool("memory_search"),
                    _FakeTool("linear__list_issues"),
                    _FakeTool("Web_Tools__search-docs"),
                    _FakeTool("write"),
                    _FakeTool("execute"),
                    _FakeTool("ask_user"),
                    _FakeTool("scheduled_tasks"),
                ]
            )
            redis_handle = RedisHandle(
                client=app.state.redis,
                key_prefix=app.state.redis_key_prefix,
            )
            await store_command_nonce(
                redis_handle,
                CommandNonce(
                    nonce=nonce,
                    command_id=command_id,
                    sandbox_instance_id=sandbox_instance_id,
                    conversation_id=conv_id,
                    org_id=org_id,
                    workspace_id=ws_id,
                    user_id=user_id,
                    run_id=run_id,
                    status="running",
                ),
                ttl_seconds=120,
            )
            try:
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    yield _ContextSeed(
                        client=client,
                        session_maker=test_session_maker,
                        redis_handle=redis_handle,
                        org_id=org_id,
                        workspace_id=ws_id,
                        user_id=user_id,
                        conversation_id=conv_id,
                        sandbox_id=sandbox_instance_id,
                        command_id=command_id,
                        nonce=nonce,
                    )
            finally:
                await delete_command_nonce(redis_handle, command_id)
    finally:
        async with test_session_maker() as cleanup:
            await cleanup.execute(
                delete(SandboxCommand).where(col(SandboxCommand.conversation_id) == conv_id)
            )
            await cleanup.execute(
                delete(BackgroundTask).where(col(BackgroundTask.conversation_id) == conv_id)
            )
            await cleanup.execute(
                delete(ConversationExecutionAdmission).where(
                    col(ConversationExecutionAdmission.conversation_id) == conv_id
                )
            )
            await cleanup.execute(delete(UserSandbox).where(col(UserSandbox.org_id) == org_id))
            await cleanup.execute(
                delete(WorkspaceSkillBinding).where(col(WorkspaceSkillBinding.org_id) == org_id)
            )
            await cleanup.execute(
                delete(OrgSkillInstall).where(col(OrgSkillInstall.org_id) == org_id)
            )
            await cleanup.execute(
                delete(OrgPreinstalledTombstone).where(
                    col(OrgPreinstalledTombstone.org_id) == org_id
                )
            )
            await cleanup.execute(delete(Conversation).where(col(Conversation.id) == conv_id))
            await cleanup.execute(delete(User).where(col(User.id) == user_id))
            await cleanup.execute(delete(Workspace).where(col(Workspace.id) == ws_id))
            await cleanup.execute(delete(Organization).where(col(Organization.id) == org_id))
            await cleanup.commit()

        _cubeplex_db.async_session_maker = previous_session_maker
        await engine.dispose()
        await test_engine.dispose()


def _headers(seed: _ContextSeed, **overrides: str) -> dict[str, str]:
    headers = {
        "x-egress-dev-token": _DEV_TOKEN,
        "x-egress-sandbox-id": seed.sandbox_id,
        "x-codemode-command-id": seed.command_id,
        "x-codemode-nonce": seed.nonce,
    }
    headers.update(overrides)
    return headers


async def test_valid_call_executes_whitelisted_tools_and_blocks_others(
    context_seed: _ContextSeed,
) -> None:
    listed = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={"action": "tool_list"},
        headers=_headers(context_seed),
    )
    assert listed.status_code == 200, listed.text
    names = [item["name"] for item in listed.json()["result"]]
    assert names == [
        "read",
        "calculator",
        "datetime",
        "memory_search",
        "linear__list_issues",
        "Web_Tools__search-docs",
    ]

    mcp_res = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={
            "action": "tool_call",
            "tool_name": "linear__list_issues",
            "arguments": {"team": "CORE"},
        },
        headers=_headers(context_seed),
    )
    assert mcp_res.status_code == 200, mcp_res.text
    assert mcp_res.json()["result"] == {
        "tool": "linear__list_issues",
        "arguments": {"team": "CORE"},
    }

    read_res = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={"action": "tool_call", "tool_name": "read", "arguments": {"path": "/workspace/a.py"}},
        headers=_headers(context_seed),
    )
    assert read_res.status_code == 200, read_res.text
    assert read_res.json()["result"] == {"tool": "read", "arguments": {"path": "/workspace/a.py"}}

    for forbidden in ("write", "execute", "ask_user", "scheduled_tasks"):
        res = await context_seed.client.post(
            "/api/v1/internal/context/dispatch",
            json={"action": "tool_call", "tool_name": forbidden, "arguments": {}},
            headers=_headers(context_seed),
        )
        assert res.status_code == 403, f"{forbidden} returned {res.status_code}"


async def test_auth_errors_and_terminal_command_status_are_rejected(
    context_seed: _ContextSeed,
) -> None:
    wrong_dev = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={"action": "tool_list"},
        headers=_headers(context_seed, **{"x-egress-dev-token": "wrong"}),
    )
    assert wrong_dev.status_code == 401

    wrong_nonce = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={"action": "tool_list"},
        headers=_headers(context_seed, **{"x-codemode-nonce": "wrong-nonce"}),
    )
    assert wrong_nonce.status_code == 401

    wrong_cmd = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={"action": "tool_list"},
        headers=_headers(context_seed, **{"x-codemode-command-id": "missing-cmd"}),
    )
    assert wrong_cmd.status_code == 401

    wrong_sandbox = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={"action": "tool_list"},
        headers=_headers(context_seed, **{"x-egress-sandbox-id": "sbx-other"}),
    )
    assert wrong_sandbox.status_code == 403

    async with context_seed.session_maker() as session:
        row = await session.get(SandboxCommand, context_seed.command_id)
        assert row is not None
        row.status = SandboxCommandStatus.exited.value
        await session.commit()

    ended = await context_seed.client.post(
        "/api/v1/internal/context/dispatch",
        json={"action": "tool_list"},
        headers=_headers(context_seed),
    )
    assert ended.status_code == 403


def test_public_app_does_not_mount_context_route_in_mtls_mode() -> None:
    prev = dict(_cubeplex_config.get("egress_exchange.auth") or {})
    _cubeplex_config.set("egress_exchange.auth", {"mode": "mtls"})
    try:
        app = create_app()
        paths = {getattr(route, "path", "") for route in app.routes}
        assert "/api/v1/internal/context/dispatch" not in paths
    finally:
        _cubeplex_config.set("egress_exchange.auth", prev)
