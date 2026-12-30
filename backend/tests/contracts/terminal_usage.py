"""No real model, sockets or billing. Public SDK and real caller/producer boundaries."""

from __future__ import annotations

import asyncio
from functools import partial
from typing import Any

import httpx
import openai
import pytest
from cubeloop.providers.base import BoundModel, Model, StreamOptions
from cubeloop.providers.openai import OpenAIProvider
from cubeloop.providers.openai_responses import OpenAIResponsesProvider

from cubeplex.middleware import cost
from cubeplex.services import creation_usage
from tests.unit.test_creation_usage import ledger


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize(
    "kind",
    [
        "drop",
        "cancel",
        "early_cancel",
        "conflict",
        "incomplete",
        "responses_failed",
        "responses_empty",
        "responses_cancel",
        "cancel_conflict",
    ],
)
async def test_ledger_on_stream_failure(
    monkeypatch: pytest.MonkeyPatch, kind: str, stream: bool
) -> None:
    entered, release, done = asyncio.Event(), asyncio.Event(), asyncio.Event()
    book = ledger()
    original = StreamOptions()

    async def persist(scope: creation_usage.Scope, action: str, **fields: Any) -> bool:
        if action == "start":
            book.start(
                run_id=scope.run_id, attempt_id=scope.attempt_id, source=scope.source, **fields
            )
        else:
            book.finish(**fields)
        return True

    monkeypatch.setattr(creation_usage, "_persist", persist)

    class Chunks(httpx.AsyncByteStream):
        async def __aiter__(self):
            try:
                if kind.startswith("responses"):
                    if kind == "responses_failed":
                        yield b'data: {"type":"response.failed","response":{"id":"resp","status":"failed","usage":{"input_tokens":12,"output_tokens":3,"input_tokens_details":{"cached_tokens":4},"total_tokens":15}}}\n\n'
                    else:
                        yield b'data: {"type":"response.completed","response":{"id":"resp","status":"completed","output":[],"usage":{"input_tokens":12,"output_tokens":3,"input_tokens_details":{"cached_tokens":4},"total_tokens":15}}}\n\n'
                    return
                yield b'data: {"id":"r","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
                if kind == "early_cancel":
                    entered.set()
                    await release.wait()
                if kind == "incomplete":
                    yield b'data: {"id":"r","choices":[],"usage":{"prompt_tokens":12}}\n\n'
                else:
                    yield b'data: {"id":"r","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":4},"total_tokens":15}}\n\n'
                if kind in ("conflict", "cancel_conflict"):
                    yield b'data: {"id":"r","choices":[],"usage":{"prompt_tokens":13,"completion_tokens":3,"total_tokens":16}}\n\n'
                if kind in ("cancel", "cancel_conflict"):
                    entered.set()
                    await release.wait()
                raise httpx.ReadError("offline")
            finally:
                done.set()

    async def send(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=Chunks())

    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        provider = (OpenAIResponsesProvider if kind.startswith("responses") else OpenAIProvider)(
            api_key="fixture", base_url="https://offline.invalid/v1"
        )
        if kind == "responses_cancel":

            async def delay_error(event: Any, model: Any) -> None:
                if event.type == "error":
                    entered.set()
                    await release.wait()
                    done.set()

            provider.subscribe_chunk(delay_error)
        model = cost.track_model(
            BoundModel(provider, Model(id="test", provider_id="openai")),
            conversation_id="conv",
            run_id="root",
            source="summary",
        )

        async def consume() -> None:
            if stream:
                body = await model.stream([], options=original)
                async for _ in body:
                    pass
                await body.result()
            else:
                await model.generate([], options=original)

        async with asyncio.timeout(3):
            task = asyncio.create_task(consume())
            if "cancel" in kind:
                await entered.wait()
                task.cancel()
                try:
                    with pytest.raises(asyncio.CancelledError):
                        await task
                finally:
                    release.set()
                await done.wait()
            else:
                await task
    assert getattr(original, "on_terminal_usage", None) is None
    assert [x["kind"] for x in book.events] == ["start", "finish"]
    first, last = book.events
    assert first["call_id"] == last["call_id"]
    assert last["result"] == ("cancelled" if "cancel" in kind else "failed")
    known = kind not in ("early_cancel", "conflict", "incomplete", "cancel_conflict")
    assert (last["input_tokens"], last["output_tokens"]) == ((12, 3) if known else (None, None))
    if known:
        assert last["cache_read_tokens"] == 4
    else:
        assert last["cache_read_tokens"] is last["cache_write_tokens"] is None
    book.row.state = "delivered"
    book.seal(expected_count=1, coverage_confirmed=True)
    assert book.snapshot()["complete"] is known
    assert book.snapshot()["watermark"] == (1 if known else None)
