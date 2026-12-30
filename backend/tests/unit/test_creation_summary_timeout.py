"""The summary timer must not outlive the provider or invent a zero-token bill."""

from __future__ import annotations

import asyncio
from functools import partial
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import openai
import pytest
from cubeloop.providers.base import AssistantMessage, BoundModel, Model, TextContent, Usage
from cubeloop.providers.fallback import FallbackBoundModel
from cubeloop.providers.openai import OpenAIProvider
from cubeloop.providers.openai_responses import OpenAIResponsesProvider

from cubeplex.middleware import cost, creation_compaction
from cubeplex.services import creation_usage
from tests.unit.test_creation_context import RAW, history, pins
from tests.unit.test_creation_usage import ledger


def test_only_explicit_opt_in_enables_a_valid_deadline() -> None:
    timeout = creation_compaction.summary_timeout
    assert timeout({}) is None
    assert timeout({"compaction.studio_summary_timeout_seconds": 0.01}) is None
    assert timeout({"compaction.studio_summary_timeout_enabled": "false"}) is None
    enabled = {"compaction.studio_summary_timeout_enabled": True}
    assert timeout(enabled) == 60
    for value in (0, False, float("nan"), float("inf"), -1, "bad"):
        assert timeout({**enabled, "compaction.studio_summary_timeout_seconds": value}) == 60
    assert timeout({**enabled, "compaction.studio_summary_timeout_seconds": 0.05}) == 0.05


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [OpenAIProvider, OpenAIResponsesProvider])
@pytest.mark.parametrize("mode", ["deadline", "external", "signal", "off", "backoff"])
async def test_bound_summary(
    monkeypatch: pytest.MonkeyPatch,
    cls: type[OpenAIProvider] | type[OpenAIResponsesProvider],
    mode: str,
) -> None:
    entered, drained, signal = asyncio.Event(), asyncio.Event(), asyncio.Event()
    sends = []
    book = ledger()

    async def persist(scope: creation_usage.Scope, kind: str, **fields: Any) -> bool:
        assert scope.source == "summary"
        if kind == "start":
            book.start(
                run_id=scope.run_id, attempt_id=scope.attempt_id, source=scope.source, **fields
            )
        else:
            book.finish(**fields)
        return True

    async def send(request: httpx.Request) -> httpx.Response:
        sends.append(request)
        entered.set()
        if mode in ("off", "backoff"):
            await asyncio.sleep(0.08)
            return httpx.Response(503, json={"error": {"message": "offline"}})
        try:
            await asyncio.Event().wait()
            raise AssertionError
        finally:
            drained.set()

    monkeypatch.setattr(creation_usage, "_persist", persist)
    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        provider = cls(api_key="fixture", base_url="https://model.invalid/v1")
        bound = BoundModel(provider, Model(id="test", provider_id="openai"))
        model = cost.track_model(
            FallbackBoundModel(chain=(bound,), max_retries_per_model=1, retry_backoff=60)
            if mode == "backoff"
            else bound,
            conversation_id="conv",
            run_id="root",
            source="summary",
        )
        options = (
            {}
            if mode == "off"
            else {"summary_timeout_seconds": 0.5 if mode in ("deadline", "backoff") else 1}
        )
        mw = creation_compaction.CreationCompactionMiddleware(
            summary_model=model, max_tokens_before_compact=300, keep_tail_tokens=45, **options
        )
        ctx = SimpleNamespace(extra={})
        messages = history()
        async with asyncio.timeout(3):
            task = asyncio.create_task(mw.transform_context(messages, ctx=ctx, signal=signal))
            await entered.wait()
            if mode in ("signal", "external"):
                if mode == "signal":
                    signal.set()
                else:
                    task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert "compaction" not in ctx.extra
            else:
                view = await task
                assert ctx.extra["compaction"]["is_fallback"] and pins(view) == [RAW]
                assert not pins(messages)
        if mode not in ("off", "backoff"):
            assert drained.is_set()
        assert len(sends) == 1 and provider._client.max_retries == 2 and not client.is_closed
        assert [x["kind"] for x in book.events] == ["start", "finish"]
        if mode != "off":
            finish = book.events[1]
            assert finish["result"] == (
                "failed" if mode in ("deadline", "backoff") else "cancelled"
            )
            assert finish["input_tokens"] is finish["output_tokens"] is None
            book.row.state = "delivered"
            book.seal(expected_count=1, coverage_confirmed=True)
            view = book.snapshot()
            assert not view["complete"] and view["watermark"] is None


@pytest.mark.asyncio
async def test_deadline_does_not_interrupt_known_receipt(monkeypatch: pytest.MonkeyPatch) -> None:
    receipts = []

    async def persist(scope: creation_usage.Scope, kind: str, **fields: Any) -> bool:
        if kind == "finish":
            await asyncio.sleep(0.08)
            receipts.append(fields)
        return True

    monkeypatch.setattr(creation_usage, "_persist", persist)
    result = AssistantMessage(
        content=[TextContent(text="ok")], usage=Usage(input_tokens=31, output_tokens=1)
    )
    provider = SimpleNamespace(generate=AsyncMock(return_value=result))
    model = cost.track_model(
        BoundModel(provider, Model(id="test", provider_id="test")),
        conversation_id="conv",
        run_id="root",
        source="summary",
    )
    mw = creation_compaction.CreationCompactionMiddleware(
        summary_model=model,
        max_tokens_before_compact=300,
        keep_tail_tokens=45,
        summary_timeout_seconds=0.03,
    )
    assert pins(await mw.transform_context(history(), ctx=SimpleNamespace(extra={}))) == [RAW]
    assert len(receipts) == 1 and receipts[0]["input_tokens"] == 31
