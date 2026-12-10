"""Unit tests for workspace memory toggle gating in run_manager & internal_context."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from cubeplex.api.routes.internal_context import _native_tools
from cubeplex.streams.run_manager import RunContext, RunManager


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
