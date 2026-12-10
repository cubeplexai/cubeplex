"""Unit tests for workspace memory toggle gating in run_manager & internal_context."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from cubeplex.api.routes.internal_context import _is_workspace_memory_enabled, _native_tools
from cubeplex.prompts.persona import PERSONA_AUTHORING_BLOCK, PERSONA_AUTHORING_BLOCK_NO_MEMORY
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
