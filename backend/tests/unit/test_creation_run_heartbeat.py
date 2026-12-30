"""Real Redis Lua via fakeredis, SDK via mock transport. No worker or live model."""

import asyncio
from datetime import UTC, datetime, timedelta
from functools import partial
from unittest.mock import MagicMock

import fakeredis.aioredis
import httpx
import openai
import pytest
from cubeloop.providers.base import BoundModel, Model, StreamOptions
from cubeloop.providers.openai import OpenAIProvider

from cubeplex.middleware import cost
from cubeplex.services import creation_usage
from cubeplex.services.conversation_execution import RunExecutionBinding
from cubeplex.streams import run_events as events
from cubeplex.streams import run_manager as manager

pytestmark = pytest.mark.asyncio
KEY = "model:run_meta:v2:r"
ACTIVE = "model:conversation_active_run:c"
OLD = (datetime.now(UTC) - timedelta(minutes=15)).isoformat()
SCOPE = {"prefix": "model", "run_id": "r", "conversation_id": "c"}


async def setup_run():
    redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    ctx = manager.RunContext(
        "u",
        "org",
        "w",
        "c",
        execution=RunExecutionBinding("adm", "a", "a", 4, MagicMock()),
    )
    assert await events.create_run(
        redis,
        **SCOPE,
        status="running",
        started_at=OLD,
        ttl_seconds=60,
        claim_token="a",
    )
    await redis.hset(KEY, "last_event_at", OLD)
    return redis, ctx


def arm(redis, ctx):
    return manager._model_heartbeat(redis, ctx=ctx, prefix="model", run_id="r", ttl_seconds=120)


async def until(check):
    async with asyncio.timeout(2):
        while not check():
            await asyncio.sleep(0.002)


def workers():
    return [t for t in asyncio.all_tasks() if t.get_name() == "studio-model-heartbeat"]


@pytest.mark.parametrize("source", ["agent", "summary"])
@pytest.mark.parametrize("mode", ["response", "cancel", "failure"])
async def test_silent_live_send_and_stale_race(monkeypatch, source, mode):
    from cubeplex.streams.recovery import recover_stranded_runs

    redis, ctx = await setup_run()
    monkeypatch.setattr(manager, "_TOOL_HEARTBEAT_INTERVAL_SECONDS", 0.025)
    waiting, release = asyncio.Event(), asyncio.Event()
    writes = []
    touches = []
    headers = []

    async def persist(scope, action, **fields):
        writes.append(action)
        return True

    async def before(payload, spec):
        assert not workers()
        return {**payload, "temperature": 0.25}

    async def touch(*args, **kw):
        await events.touch_run_heartbeat(*args, **kw)
        touches.append(kw["claim_token"])

    async def send(request):
        import json

        headers.append(json.loads(request.content)["temperature"])
        waiting.set()
        await release.wait()
        if mode == "failure":
            raise httpx.ReadTimeout("test")
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=(
                b'data: {"id":"r","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
                b'data: {"id":"r","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n'
                b"data: [DONE]\n\n"
            ),
        )

    monkeypatch.setattr(creation_usage, "_persist", persist)
    monkeypatch.setattr(manager, "touch_run_heartbeat", touch)
    assert not workers()
    async with httpx.AsyncClient(transport=httpx.MockTransport(send)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        bound = BoundModel(
            OpenAIProvider(api_key="fixture", base_url="https://model.invalid/v1"),
            Model(id="test", provider_id="openai"),
        )
        model = cost.track_model(
            bound,
            conversation_id="c",
            run_id="r",
            source=source,
            heartbeat=arm(redis, ctx),
        )
        options = StreamOptions(on_payload=before)

        async def consume():
            if source == "summary":
                return await model.generate([], options=options)
            stream = await model.stream([], options=options)
            async for _ in stream:
                pass
            return await stream.result()

        task = asyncio.create_task(consume())
        try:
            async with asyncio.timeout(5):
                await waiting.wait()
                await until(lambda: len(touches) >= 2)
                assert not task.done() and writes == ["start"] and set(touches) == {"a"}
                assert headers == [0.25] and options.on_payload is before
                assert await redis.ttl(ACTIVE) > 60 and await redis.ttl(KEY) > 60
                assert not await events.mark_run_stale(redis, **SCOPE, observed_last_event_at=OLD)
                assert await recover_stranded_runs(redis, prefix="model") == 0
                assert not await events.iter_run_events(redis, prefix="model", run_id="r")
                if mode == "cancel":
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                    await until(lambda: not workers())
                else:
                    release.set()
                    result = await task
                    assert result.stop_reason == ("error" if mode == "failure" else "stop")
                assert writes == ["start", "finish"]
        finally:
            release.set()
            await asyncio.gather(task, return_exceptions=True)
        await until(lambda: not workers())
        last = await redis.hget(KEY, "last_event_at")
        assert last != OLD
        await asyncio.sleep(0.055)
        assert last == await redis.hget(KEY, "last_event_at")


@pytest.mark.parametrize(
    "transition",
    [
        "paused_hitl",
        "stale",
        "failed",
        "completed",
        "cancelled",
        "errored",
        "token",
        "slot",
        "deleted",
    ],
)
async def test_takeover_between_worker_check_and_lua(monkeypatch, transition):
    redis, ctx = await setup_run()
    monkeypatch.setattr(manager, "_TOOL_HEARTBEAT_INTERVAL_SECONDS", 0.01)
    entered, resume, keep = asyncio.Event(), asyncio.Event(), asyncio.Event()
    calls = []

    async def touch(*args, **kw):
        calls.append(kw)
        entered.set()
        await resume.wait()
        await events.touch_run_heartbeat(*args, **kw)

    monkeypatch.setattr(manager, "touch_run_heartbeat", touch)

    async def producer():
        arm(redis, ctx)(lambda: True)
        await keep.wait()

    task = asyncio.create_task(producer())
    try:
        await asyncio.wait_for(entered.wait(), 2)
        if transition == "token":
            await redis.hset(KEY, "claim_token", "replacement")
        elif transition == "slot":
            await redis.set(ACTIVE, "other", ex=60)
        elif transition == "deleted":
            await redis.delete(KEY)
        else:
            await redis.hset(KEY, "status", transition)
        before = await redis.hgetall(KEY), await redis.get(ACTIVE)
        resume.set()
        await until(lambda: not workers())
        assert len(calls) == 1 and calls[0]["claim_token"] == "a"
        assert (await redis.hgetall(KEY), await redis.get(ACTIVE)) == before
        assert await redis.ttl(ACTIVE) <= 60 and await redis.ttl(KEY) <= 60
    finally:
        keep.set()
        await task


async def test_requires_claim():
    redis, ctx = await setup_run()
    ctx.execution = None
    assert arm(redis, ctx) is None
    with pytest.raises(ValueError):
        await events.touch_run_heartbeat(redis, **SCOPE, ttl_seconds=120, running_only=True)
    assert await redis.hget(KEY, "last_event_at") == OLD


@pytest.mark.parametrize("mode", ["final", "lost", "replaced", "inactive", "producer"])
async def test_hung_redis_retries_and_stops(monkeypatch, mode):
    redis, ctx = await setup_run()
    monkeypatch.setattr(manager, "_TOOL_HEARTBEAT_INTERVAL_SECONDS", 0.025)
    calls = []
    keep = asyncio.Event()
    active = True
    refreshed = asyncio.Event()

    async def touch(*args, **kwargs):
        calls.append(True)
        if len(calls) == 1:
            await asyncio.Event().wait()
        if len(calls) == 2:
            raise ConnectionError
        await events.touch_run_heartbeat(*args, **kwargs)
        refreshed.set()

    monkeypatch.setattr(manager, "touch_run_heartbeat", touch)

    async def producer():
        arm(redis, ctx)(lambda: active)
        await keep.wait()

    task = asyncio.create_task(producer())
    try:
        await until(refreshed.is_set)
        if mode == "final":
            ctx.execution_finalization_acquired = True
        elif mode == "lost":
            ctx.execution_ownership_lost = True
        elif mode == "replaced":
            ctx.execution = None
        elif mode == "inactive":
            active = False
        else:
            keep.set()
        await until(lambda: not workers())
        assert await redis.hget(KEY, "last_event_at") != OLD
        assert len(calls) == 3
    finally:
        keep.set()
        await task


@pytest.mark.parametrize("mode", ["create", "revise", None])
async def test_studio_binding(monkeypatch, mode):
    from tests.unit.test_run_manager_build_agent import _build

    await _build(
        monkeypatch,
        sandbox=None,
        execution=RunExecutionBinding("admission", "attempt", "attempt", 4, MagicMock()),
        extra={"extra": None, "creation": mode},
    )
    from cubeplex.agents.graph import create_cubeplex_agent as built

    model = built.call_args.kwargs["bound_model"]
    if mode:
        assert callable(model.heartbeat)
    else:
        assert not isinstance(model, cost._MeteredLeg)
