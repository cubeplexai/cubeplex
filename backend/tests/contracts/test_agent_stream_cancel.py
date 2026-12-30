"""Exercise the real SDK, provider and usage ledger without network access."""

import asyncio
from functools import partial

import httpx
import openai
import pytest
from cubeloop.providers.base import BoundModel, Model, StreamOptions
from cubeloop.providers.fallback import FallbackBoundModel
from cubeloop.providers.openai import OpenAIProvider
from cubeloop.providers.openai_responses import OpenAIResponsesProvider

from cubeplex.middleware import cost
from cubeplex.services import creation_usage
from tests.unit.test_creation_usage import ledger


@pytest.mark.asyncio
@pytest.mark.parametrize("chain", [False, True])
@pytest.mark.parametrize("api", ["chat", "responses"])
@pytest.mark.parametrize(
    "mode,packet",
    [
        (m, p)
        for m in ("signal", "cancel", "timeout")
        for p in ("headers", "empty", "heartbeat", "usage", "conflict")
    ]
    + [("normal", "usage")],
)
async def test_agent_close(monkeypatch, chain, api, mode, packet):
    book = ledger()
    signal, reached, closed, release = [asyncio.Event() for _ in range(4)]
    producers = []
    body_closed = []

    async def persist(scope, action, **kw):
        if action == "start":
            book.start(run_id=scope.run_id, attempt_id=scope.attempt_id, source=scope.source, **kw)
        else:
            book.finish(**kw)
        return True

    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            if packet != "empty":
                if api == "chat":
                    yield b'data: {"id":"x","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
                else:
                    yield b'data: {"type":"response.created","response":{"id":"resp"}}\n\n'
                    yield b'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"m","content":[]}}\n\n'
                    yield b'data: {"type":"response.output_text.delta","delta":"ok","output_index":0,"content_index":0,"item_id":"m"}\n\n'
            if packet in ("usage", "conflict"):
                if api == "chat":
                    yield b'data: {"id":"x","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n'
                    if packet == "conflict":
                        yield b'data: {"id":"x","choices":[],"usage":{"prompt_tokens":13,"completion_tokens":3,"total_tokens":16}}\n\n'
                else:
                    complete = b'data: {"type":"response.completed","response":{"id":"resp","status":"completed","output":[],"usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15}}}\n\n'
                    yield (
                        complete.replace(b'"resp"', b'"other"')
                        if packet == "conflict"
                        else complete
                    )
                    return
            reached.set()
            if packet == "heartbeat":
                while not release.is_set():
                    yield b": heartbeat\n\n"
                    await asyncio.sleep(0.005)
            await release.wait()
            yield b"data: [DONE]\n\n"

        async def aclose(self):
            body_closed.append(True)
            closed.set()

    async def send(request):
        producers.append(asyncio.current_task())
        if packet == "headers":
            reached.set()
            try:
                await release.wait()
            finally:
                closed.set()
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=Body())

    monkeypatch.setattr(creation_usage, "_persist", persist)
    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        provider = (OpenAIProvider if api == "chat" else OpenAIResponsesProvider)(
            api_key="fixture", base_url="https://model.invalid/v1"
        )
        error_events = []

        def on_chunk(event, model):
            if event.type == "error":
                error_events.append(event.type)

        provider.subscribe_chunk(on_chunk)
        if api == "responses":
            # Responses stops on the first completed packet. Hold the listener
            # after the terminal usage observer and before set_result instead.
            async def hold(event, model):
                if event.type == "done":
                    reached.set()
                    await release.wait()

            provider.subscribe_chunk(hold)
        leg = BoundModel(provider, Model(id="test", provider_id="openai"))
        target = FallbackBoundModel(chain=(leg, leg)) if chain else leg
        model = cost.track_model(target, conversation_id="conv", run_id="root", source="agent")
        options = StreamOptions(signal=signal)
        clocks = []

        async def consume():
            async with asyncio.timeout(None) as clock:
                clocks.append(clock)
                stream = await model.stream([], options=options)
                async for _ in stream:
                    pass
                return await stream.result()

        task = asyncio.create_task(consume())
        try:
            async with asyncio.timeout(4):
                await reached.wait()
                await asyncio.sleep(0.01)
                assert not task.done()
                if mode == "normal":
                    release.set()
                    assert (await task).stop_reason == "stop"
                else:
                    if mode == "signal":
                        signal.set()
                    elif mode == "timeout":
                        clocks[0].reschedule(asyncio.get_running_loop().time() + 0.01)
                    else:
                        task.cancel()
                    done, _ = await asyncio.wait([task], timeout=0.4)
                    assert done, "consumer pending"
                    with pytest.raises(
                        TimeoutError if mode == "timeout" else asyncio.CancelledError
                    ):
                        await task
                assert not error_events
                assert len(producers) == 1
                assert producers[0].done(), "producer leaked"
                assert closed.is_set() and not client.is_closed
                assert len(body_closed) == (0 if packet == "headers" else 1)
                assert [ev["kind"] for ev in book.events] == ["start", "finish"]
                first, last = book.events
                assert first["call_id"] == last["call_id"]
                assert last["result"] == ("success" if mode == "normal" else "cancelled")
                expected = (12, 3) if packet == "usage" else (None, None)
                assert (last["input_tokens"], last["output_tokens"]) == expected
        finally:
            if not task.done():
                task.cancel()
            release.set()
            await asyncio.gather(task, *producers, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("chain", [False, True])
@pytest.mark.parametrize("mode", ["listener", "preflight", "reserved", "close_twice", "result"])
async def test_consumer_boundary(monkeypatch, mode, chain):
    from cubeloop.agent.loop import _stream_assistant_response
    from cubeloop.agent.types import AgentContext

    stop, entered, blocked, release, closed = [asyncio.Event() for _ in range(5)]
    calls = []
    receipt = []

    async def persist(scope, action, **fields):
        receipt.append((action, fields))
        return True

    async def emit(event):
        blocked.set()
        await release.wait()

    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"id":"x","choices":[{"index":0,"delta":{"content":"working"},"finish_reason":null}]}\n\n'
            entered.set()
            await release.wait()
            yield b"data: [DONE]\n\n"

        async def aclose(self):
            closed.set()

    async def send(request):
        calls.append(asyncio.current_task())
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=Body())

    monkeypatch.setattr(creation_usage, "_persist", persist)
    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        provider = OpenAIProvider(api_key="fixture", base_url="https://model.invalid/v1")
        leg = BoundModel(provider, Model(id="test", provider_id="openai"))
        target = FallbackBoundModel(chain=(leg, leg)) if chain else leg
        model = cost.track_model(target, conversation_id="conv", run_id="root")
        options = StreamOptions(signal=stop)
        before = asyncio.all_tasks()
        async with asyncio.timeout(4):
            if mode in ("preflight", "reserved"):
                if mode == "reserved":
                    meter = cost.CostMiddleware(
                        org_id="org", workspace_id="w", user_id="u", conversation_id="conv"
                    )
                    await meter.transform_context(
                        [], ctx=AgentContext("", [], run_id="root", attempt_id="a")
                    )
                stop.set()
                with pytest.raises(asyncio.CancelledError):
                    await model.stream([], options=options)
                assert not calls
                if mode == "preflight":
                    assert not receipt
                    return
            else:
                try:
                    if mode == "listener":
                        task = asyncio.create_task(
                            _stream_assistant_response(
                                AgentContext("", [], run_id="root", attempt_id="a"),
                                model,
                                lambda messages, **kw: messages,
                                None,
                                None,
                                options,
                                emit,
                            )
                        )
                        await blocked.wait()
                        await entered.wait()
                        task.cancel()
                        with pytest.raises(asyncio.CancelledError):
                            await task
                    else:
                        stream = await model.stream([], options=options)
                        await entered.wait()
                        if mode == "close_twice":
                            await asyncio.gather(stream.aclose(), stream.aclose())
                        else:
                            task = asyncio.create_task(stream.result())
                            await asyncio.sleep(0)
                            task.cancel()
                            with pytest.raises(asyncio.CancelledError):
                                await task
                    assert len(calls) == 1 and calls[0].done()
                    assert closed.is_set() and not client.is_closed
                    assert not (asyncio.all_tasks() - before)
                finally:
                    release.set()
                    await asyncio.gather(*calls, return_exceptions=True)
        assert [kind for kind, _ in receipt] == ["start", "finish"]
        assert receipt[-1][1]["result"] == "cancelled"
        assert receipt[-1][1]["input_tokens"] is None
