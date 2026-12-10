"""Unit tests for workspace memory toggle gating in run_manager & internal_context."""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from cubeplex.api.routes.internal_context import (
    ContextDispatchRequest,
    _is_workspace_memory_enabled,
    _native_tools,
    _tools,
)
from cubeplex.llm.config import ProviderConfig
from cubeplex.llm.snapshot import LLMSnapshot, ModelPreset
from cubeplex.middleware.memory import MemoryMiddleware
from cubeplex.prompts.persona import PERSONA_AUTHORING_BLOCK, PERSONA_AUTHORING_BLOCK_NO_MEMORY
from cubeplex.prompts.system import BASE_SYSTEM_PROMPT
from cubeplex.services.agent_config import is_memory_enabled
from cubeplex.streams.run_manager import RunContext, RunManager
from cubeplex.tools.builtin.persona import create_persona_tools


def _dummy_command() -> SimpleNamespace:
    return SimpleNamespace(
        user_id="usr-1",
        org_id="org-1",
        workspace_id="ws-1",
        conversation_id="conv-1",
        run_id="run-1",
    )


def test_native_tools_omits_memory_search_when_disabled() -> None:
    enabled_names = {t.name for t in _native_tools(_dummy_command(), memory_enabled=True)}
    disabled_names = {t.name for t in _native_tools(_dummy_command(), memory_enabled=False)}

    assert "memory_search" in enabled_names
    assert "memory_search" not in disabled_names
    assert {"calculator", "datetime"}.issubset(disabled_names)


@pytest.mark.asyncio
async def test_maybe_consolidate_memory_skips_when_disabled() -> None:
    rm = RunManager(
        app=MagicMock(),
        redis=AsyncMock(),
        key_prefix="test",
        run_event_ttl_seconds=60,
    )
    ctx = RunContext(
        org_id="org-1",
        workspace_id="ws-1",
        user_id="usr-1",
        conversation_id="conv-1",
    )

    with patch("cubeplex.services.memory_consolidation.note_run", new_callable=AsyncMock) as note:
        await rm._maybe_consolidate_memory(
            conversation_id="conv-1",
            run_id="run-1",
            ctx=ctx,
            memory_enabled=False,
        )
        note.assert_not_awaited()


@pytest.mark.asyncio
async def test_is_workspace_memory_enabled_fails_closed_on_error() -> None:
    session = AsyncMock()
    session.execute.side_effect = RuntimeError("db unavailable")
    assert await _is_workspace_memory_enabled(_dummy_command(), session=session) is False


def test_persona_prompt_and_tool_omit_memory_guidance_when_disabled() -> None:
    assert "memory_save" in PERSONA_AUTHORING_BLOCK
    assert "memory_save" not in PERSONA_AUTHORING_BLOCK_NO_MEMORY
    assert "memory_update" not in PERSONA_AUTHORING_BLOCK_NO_MEMORY

    tools_on = {
        t.name: t for t in create_persona_tools(org_id="o", workspace_id="w", allow_write=False)
    }
    tools_off = {
        t.name: t
        for t in create_persona_tools(
            org_id="o", workspace_id="w", allow_write=False, memory_enabled=False
        )
    }
    assert "memory_save" in tools_on["persona_update"].description
    assert "memory_save" not in tools_off["persona_update"].description


@pytest.mark.asyncio
async def test_load_agent_config_for_run_propagates_flag_and_fails_closed() -> None:
    rm = RunManager(
        app=MagicMock(),
        redis=AsyncMock(),
        key_prefix="test",
        run_event_ttl_seconds=60,
    )
    ctx = RunContext(
        org_id="org-1",
        workspace_id="ws-1",
        user_id="usr-1",
        conversation_id="conv-1",
    )

    disabled_cfg = SimpleNamespace(memory_enabled=False, system_prompt="Custom persona")
    ok_result = MagicMock()
    ok_result.scalar_one_or_none.return_value = disabled_cfg
    ok_session = AsyncMock()
    ok_session.execute.return_value = ok_result

    prompt, enabled = await rm._load_agent_config_for_run(ctx, catalog_session=ok_session)
    assert enabled is False
    assert prompt == BASE_SYSTEM_PROMPT + "\n\nCustom persona"

    broken_session = AsyncMock()
    broken_session.execute.side_effect = RuntimeError("db unavailable")
    prompt_err, enabled_err = await rm._load_agent_config_for_run(
        ctx, catalog_session=broken_session
    )
    assert enabled_err is False
    assert prompt_err == BASE_SYSTEM_PROMPT


@pytest.mark.asyncio
async def test_build_agent_for_conversation_omits_memory_when_disabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_middleware: list[Any] = []

    def _fake_create_agent(*, middleware: list[Any], **_kw: Any) -> MagicMock:
        captured_middleware.extend(middleware)
        agent = MagicMock()
        agent._extra = {}
        return agent

    snap = LLMSnapshot(
        providers={
            "anthropic": ProviderConfig.model_validate(
                {
                    "base_url": "https://example.invalid",
                    "api_key": "k",
                    "api": "openai-completions",
                    "models": [
                        {
                            "id": "claude-stub",
                            "name": "claude-stub",
                            "contextWindow": 128000,
                            "maxTokens": 32000,
                        }
                    ],
                }
            ),
        },
        model_presets=(
            ModelPreset(
                key="default",
                primary="anthropic/claude-stub",
                fallbacks=(),
                kind="tier",
                is_default=True,
            ),
        ),
        task_routing={},
    )

    async def _fake_load(*_a: Any, **_kw: Any) -> LLMSnapshot:
        return snap

    mock_bound_model = MagicMock()
    mock_bound_model.spec.provider_id = "anthropic"
    mock_bound_model.spec.id = "claude-stub"
    mock_bound_model.provider = MagicMock()

    monkeypatch.setattr("cubeplex.agents.graph.create_cubeplex_agent", _fake_create_agent)
    monkeypatch.setattr("cubeplex.llm.snapshot.load_llm_snapshot", _fake_load)
    monkeypatch.setattr(
        "cubeplex.llm.builder.build_chain_model", MagicMock(return_value=mock_bound_model)
    )

    app = MagicMock()
    app.state.encryption_backend = MagicMock()
    app.state.mcp_user_token_signer = MagicMock()
    app.state.tracer = None

    cp = MagicMock()
    cp.load = AsyncMock(return_value=None)
    cp.save_pending_request = AsyncMock(return_value=None)

    rm = RunManager(
        app=app,
        redis=MagicMock(),
        key_prefix="test_mem_toggle",
        run_event_ttl_seconds=60,
    )
    extra_ref_holder: dict[str, Any] = {"extra": None}
    _, all_tools, _ = await rm._build_agent_for_conversation(
        ctx=RunContext(
            user_id="u1",
            org_id="o1",
            workspace_id="w1",
            conversation_id="conv-1",
        ),
        conversation_id="conv-1",
        run_id="run-1",
        cp=cp,
        sandbox=None,
        skill_catalog=None,
        catalog_session=None,
        effective_system_prompt="base",
        extra_ref_holder=extra_ref_holder,
        publish_stream_event=MagicMock(),
        memory_enabled=False,
    )

    tool_map = {t.name: t for t in all_tools}
    assert "memory_save" not in tool_map
    assert "memory_search" not in tool_map
    assert "memory_update" not in tool_map
    assert "memory_save" not in tool_map["persona_update"].description
    assert not any(isinstance(mw, MemoryMiddleware) for mw in captured_middleware)
    assert extra_ref_holder["mem_repo_factory"] is None
    assert extra_ref_holder["memory_service_factory"] is None


@pytest.mark.asyncio
async def test_is_memory_enabled_service_defaults_and_reads_flag() -> None:
    session = AsyncMock()
    for db_val, expected in [(None, True), (True, True), (False, False)]:
        res = MagicMock()
        res.scalar_one_or_none.return_value = db_val
        session.execute.return_value = res
        assert await is_memory_enabled(session, "org-1", "ws-1") is expected


@pytest.mark.asyncio
async def test_is_workspace_memory_enabled_with_and_without_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    res = MagicMock()
    res.scalar_one_or_none.return_value = False
    session = AsyncMock()
    session.execute.return_value = res

    assert await _is_workspace_memory_enabled(_dummy_command(), session=session) is False

    @asynccontextmanager
    async def _fake_maker():
        yield session

    monkeypatch.setattr("cubeplex.db.async_session_maker", _fake_maker)
    assert await _is_workspace_memory_enabled(_dummy_command(), session=None) is False


@pytest.mark.asyncio
async def test_tools_forwards_session_to_tools_for_command(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen_sessions: list[Any] = []
    session = AsyncMock()

    async def _fake_no_sandbox(command: Any) -> None:
        del command
        return None

    async def _fake_tools_for_command(
        request: Any,
        command: Any,
        *,
        sandbox: Any = None,
        session: Any = None,
    ) -> list[Any]:
        del request, command, sandbox
        seen_sessions.append(session)
        return []

    async def _fake_dispatch(*_a: Any, **_kw: Any) -> SimpleNamespace:
        return SimpleNamespace(ok=True, result={})

    monkeypatch.setattr("cubeplex.api.routes.internal_context._command_sandbox", _fake_no_sandbox)
    monkeypatch.setattr(
        "cubeplex.api.routes.internal_context._tools_for_command", _fake_tools_for_command
    )
    monkeypatch.setattr("cubeplex.api.routes.internal_context._dispatch_tool", _fake_dispatch)

    req = MagicMock()
    req.app.state = SimpleNamespace(context_tool_registry=None)
    await _tools(
        req,
        _dummy_command(),
        ContextDispatchRequest(action="tool_list"),
        MagicMock(),
        session=session,
    )
    assert seen_sessions == [session]


@pytest.mark.asyncio
async def test_load_agent_config_for_run_without_catalog_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rm = RunManager(
        app=MagicMock(),
        redis=AsyncMock(),
        key_prefix="test",
        run_event_ttl_seconds=60,
    )
    ctx = RunContext(
        org_id="org-1",
        workspace_id="ws-1",
        user_id="usr-1",
        conversation_id="conv-1",
    )
    res = MagicMock()
    res.scalar_one_or_none.return_value = SimpleNamespace(memory_enabled=False, system_prompt="")
    session = AsyncMock()
    session.execute.return_value = res

    @asynccontextmanager
    async def _fake_maker():
        yield session

    import importlib

    db_engine = importlib.import_module("cubeplex.db.engine")
    monkeypatch.setattr(db_engine, "async_session_maker", _fake_maker)
    prompt, enabled = await rm._load_agent_config_for_run(ctx, catalog_session=None)
    assert enabled is False
    assert prompt == BASE_SYSTEM_PROMPT
