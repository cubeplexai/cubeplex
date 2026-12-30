"""No network, receipts from the SDK and summary clock must agree on a single attempt."""

import asyncio
from functools import partial
from types import SimpleNamespace

import httpx
import openai
import pytest
from cubeloop.providers.base import BoundModel, Model
from cubeloop.providers.openai import OpenAIProvider

from cubeplex.middleware import cost, creation_compaction
from cubeplex.services import creation_usage
from tests.unit.test_creation_context import RAW, history, pins
from tests.unit.test_creation_usage import ledger


@pytest.mark.asyncio
@pytest.mark.parametrize("exit_mode", ["deadline", "cancel", "signal"])
@pytest.mark.parametrize("packet", ["complete", "none", "duplicate", "conflict", "missing_output"])
async def test_late_summary_receipt(monkeypatch, packet, exit_mode):
    book = ledger()
    transmitted, closed, signal = asyncio.Event(), asyncio.Event(), asyncio.Event()
    sent = []

    async def persist(scope, kind, **fields):
        assert scope.source == "summary"
        if kind == "start":
            book.start(
                run_id=scope.run_id,
                attempt_id=scope.attempt_id,
                source=scope.source,
                **fields,
            )
        else:
            book.finish(**fields)
        return True

    class Delayed(httpx.AsyncByteStream):
        async def __aiter__(self):
            try:
                yield b'data: {"id":"s","choices":[{"index":0,"delta":{"content":"summary"},"finish_reason":"stop"}]}\n\n'
                sample = b'data: {"id":"s","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":4}}}\n\n'
                if packet in ("complete", "duplicate", "conflict"):
                    yield sample
                if packet == "duplicate":
                    yield sample
                if packet == "conflict":
                    yield b'data: {"id":"s","choices":[],"usage":{"prompt_tokens":18,"completion_tokens":3,"total_tokens":21}}\n\n'
                if packet == "missing_output":
                    yield b'data: {"id":"s","choices":[],"usage":{"prompt_tokens":12,"total_tokens":12}}\n\n'
                # Start the short wait only after the adapter has consumed every test
                # packet. The cold SDK may initialize before this checkpoint.
                if exit_mode == "deadline":
                    clock = creation_compaction.summary_clock.get()
                    assert clock is not None
                    clock.reschedule(asyncio.get_running_loop().time() + 0.04)
                transmitted.set()
                await asyncio.Event().wait()
            finally:
                closed.set()

    async def send(request):
        sent.append(1)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=Delayed())

    monkeypatch.setattr(creation_usage, "_persist", persist)
    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        bound = BoundModel(
            OpenAIProvider(api_key="fixture", base_url="https://model.invalid/v1"),
            Model(id="test", provider_id="openai"),
        )
        model = cost.track_model(bound, conversation_id="conv", run_id="root", source="summary")
        mw = creation_compaction.CreationCompactionMiddleware(
            summary_model=model,
            max_tokens_before_compact=300,
            keep_tail_tokens=45,
            summary_timeout_seconds=4,
        )
        ctx = SimpleNamespace(extra={})
        messages = history()
        async with asyncio.timeout(5):
            task = asyncio.create_task(mw.transform_context(messages, ctx=ctx, signal=signal))
            await transmitted.wait()
            if exit_mode == "deadline":
                result = await task
                assert ctx.extra["compaction"]["is_fallback"] and pins(result) == [RAW]
            else:
                if exit_mode == "cancel":
                    task.cancel()
                else:
                    signal.set()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert "compaction" not in ctx.extra
            assert not pins(messages)
            assert closed.is_set()
    assert len(sent) == 1
    assert [ev["kind"] for ev in book.events] == ["start", "finish"]
    first, last = book.events
    assert last["call_id"] == first["call_id"]
    assert last["result"] == ("failed" if exit_mode == "deadline" else "cancelled")
    known = packet in ("complete", "duplicate")
    assert (last["input_tokens"], last["output_tokens"], last["cache_read_tokens"]) == (
        (12, 3, 4) if known else (None, None, None)
    )
    book.row.state = "delivered"
    book.seal(expected_count=1, coverage_confirmed=True)
    assert book.snapshot()["complete"] is known
    assert book.snapshot()["watermark"] == (1 if known else None)
