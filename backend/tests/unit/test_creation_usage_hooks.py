"""Exercise real middleware and CubeLoop model legs with synthetic provider messages."""

from __future__ import annotations

from typing import Any

import pytest
from cubeloop.agent.types import AgentContext
from cubeloop.providers.base import (
    AssistantMessage,
    BoundModel,
    MessageStream,
    Model,
    StreamEvent,
    TextContent,
    Usage,
)
from cubeloop.providers.fallback import FallbackBoundModel

from cubeplex.middleware import cost
from cubeplex.services import creation_usage as usage


class Provider:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail

    async def generate(self, spec: Model, *_args: Any, **_kwargs: Any) -> AssistantMessage:
        return AssistantMessage(
            content=[TextContent(text="secret")],
            provider_id=spec.provider_id,
            model_id=spec.id,
            usage=Usage(input_tokens=800, output_tokens=100, cache_read_tokens=200),
            stop_reason="error" if self.fail else "stop",
        )

    async def stream(self, spec: Model, *_args: Any, **_kwargs: Any) -> MessageStream:
        response = await self.generate(spec)
        stream = MessageStream()
        stream.push(StreamEvent(type="done", message=response))
        stream.set_result(response)
        return stream


def model(name: str, fail: bool = False) -> BoundModel:
    return BoundModel(provider=Provider(fail), spec=Model(id=name, provider_id="p"))


@pytest.mark.asyncio
async def test_subagent_reserves_before_dispatch_and_replays_one_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    starts, finishes = capture(monkeypatch)
    mw = cost.CostMiddleware(
        org_id="o", workspace_id="w", user_id="u", conversation_id="conv", subagent_depth=1
    )
    ctx = AgentContext(system_prompt="", messages=[], run_id="child", attempt_id="resume")
    await mw.transform_context([], ctx=ctx)
    assert len(starts) == 1 and not finishes
    assert starts[0]["run_id"] == "child" and starts[0]["source"] == "subagent"
    bound = cost.track_model(model("m"), conversation_id="conv", run_id="root")
    stream = await bound.stream([])
    async for _ in stream:
        pass
    response = await stream.result()

    async def skip_analytics(*_args: Any) -> None:
        pass

    monkeypatch.setattr(mw, "_write", skip_analytics)
    await mw.after_model_response(response, ctx)
    await mw.after_model_response(response, ctx)
    assert len(starts) == len(finishes) == 1
    assert finishes[0]["input_tokens"] == 1000 and finishes[0]["cache_read_tokens"] == 200
    assert "secret" not in str(finishes)


def capture(monkeypatch: pytest.MonkeyPatch) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    starts: list[dict[str, Any]] = []
    finishes: list[dict[str, Any]] = []

    async def persist(scope: usage.Scope, action: str, **fields: Any) -> bool:
        if action == "start":
            starts.append({**vars(scope), **fields})
        else:
            finishes.append(fields)
        return True

    monkeypatch.setattr(usage, "_persist", persist)
    return starts, finishes


@pytest.mark.asyncio
async def test_bridge_each_fallback_leg_is_a_distinct_call(monkeypatch: pytest.MonkeyPatch) -> None:
    starts, finishes = capture(monkeypatch)
    chain = FallbackBoundModel(chain=(model("old", True), model("next")), max_retries_per_model=0)
    bound = cost.track_model(
        chain, conversation_id="conv", run_id="background", source="codemode", command_id="cmd"
    )
    answer = await bound.generate([])
    assert answer.model_id == "next"
    assert len(starts) == len(finishes) == 2
    assert starts[0]["command_id"] == "cmd"
    assert starts[1]["retry_of"] == starts[0]["call_id"]
    assert starts[1]["call_id"] != starts[0]["call_id"]
    assert finishes[0]["result"] == "failed"
    assert finishes[1]["result"] == "success"


@pytest.mark.asyncio
async def test_call_bridge_keeps_command_identity_when_analytics_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from collections.abc import AsyncIterator
    from contextlib import asynccontextmanager

    from cubeplex.services.call_bridge.functions import llm
    from cubeplex.services.call_bridge.types import CallContext

    starts, finishes = capture(monkeypatch)

    @asynccontextmanager
    async def slot(_ctx: CallContext) -> AsyncIterator[None]:
        yield

    async def snapshot(*_args: Any) -> object:
        return object()

    async def unavailable(*_args: Any) -> None:
        raise OSError("synthetic analytics outage")

    monkeypatch.setattr(llm, "_concurrency_slot", slot)
    monkeypatch.setattr(llm, "load_llm_snapshot", snapshot)
    monkeypatch.setattr(llm, "resolve_model_preset", lambda *_args: None)
    monkeypatch.setattr(llm, "build_chain_model", lambda *_args: model("code"))
    monkeypatch.setattr(llm, "_record_usage", unavailable)
    ctx = CallContext(
        org_id="o",
        workspace_id="w",
        user_id="u",
        role="member",
        conversation_id="conv",
        surface="sandbox",
        session=object(),
        encryption_backend=object(),
        run_id="bg",
        command_id="cmd",
    )
    assert await llm._generate(ctx, llm.GenerateInput(prompt="private")) == {"text": "secret"}
    assert await llm._classify(ctx, llm.ClassifyInput(text="private", labels=["secret", "b"])) == {
        "label": "secret"
    }
    assert len(starts) == len(finishes) == 2
    assert {e["source"] for e in starts} == {"codemode_generate", "codemode_classify"}
    assert all(e["run_id"] == "bg" and e["command_id"] == "cmd" for e in starts)
    assert starts[0]["attempt_id"] != starts[1]["attempt_id"]
    assert "private" not in str(starts)
    assert "secret" not in str(finishes)


@pytest.mark.asyncio
async def test_failure_before_provider_dispatch_leaves_no_synthetic_success(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def unavailable(*_args: Any, **_kwargs: Any) -> bool:
        raise OSError("usage reservation failed")

    monkeypatch.setattr(usage, "_persist", unavailable)
    bound = cost.track_model(model("one"), conversation_id="conv", run_id="run")
    with pytest.raises(OSError, match="reservation failed"):
        await bound.generate([])


@pytest.mark.asyncio
async def test_agent_without_leg_observation_flags_incomplete_coverage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    starts, finishes = capture(monkeypatch)
    mw = cost.CostMiddleware(org_id="o", workspace_id="w", user_id="u", conversation_id="conv")
    ctx = AgentContext(system_prompt="", messages=[], run_id="root", attempt_id="resume")
    await mw.transform_context([], ctx=ctx)

    async def skip_analytics(*_args: Any) -> None:
        pass

    monkeypatch.setattr(mw, "_write", skip_analytics)
    await mw.after_model_response(await model("m").generate([]), ctx)
    assert len(starts) == len(finishes) == 1
    assert not finishes[0]["attempts_observed"]


@pytest.mark.asyncio
async def test_cancelled_dispatch_has_an_explicit_outcome_and_unknown_usage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    starts, finishes = capture(monkeypatch)

    async def cancelled(*_args: Any, **_kwargs: Any) -> AssistantMessage:
        raise asyncio.CancelledError

    target = model("cancel")
    monkeypatch.setattr(target.provider, "generate", cancelled)
    bound = cost.track_model(target, conversation_id="conv", run_id="bg", source="background")
    with pytest.raises(asyncio.CancelledError):
        await bound.generate([])
    assert len(starts) == len(finishes) == 1
    assert finishes[0]["result"] == "cancelled" and finishes[0]["input_tokens"] is None
    assert finishes[0]["model_id"] == "cancel"


@pytest.mark.asyncio
async def test_partial_token_tuple_does_not_invent_missing_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, finishes = capture(monkeypatch)
    scope = usage.Scope(conversation_id="conv", run_id="run", source="agent", attempt_id="attempt")
    call = await usage.begin_call(scope)
    assert call is not None
    response = AssistantMessage(
        content=[], usage=Usage(input_tokens=50), provider_id="p", model_id="m"
    )
    await call.finish(response)
    assert finishes[0]["output_tokens"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["cancel", "error", "early_end", "result"])
async def test_stream_interruptions_finish_once(
    monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    import asyncio
    from unittest.mock import AsyncMock

    starts, finishes = capture(monkeypatch)
    target = model("stream")
    error = {
        "cancel": asyncio.CancelledError,
        "error": OSError,
        "early_end": StopAsyncIteration,
        "result": OSError,
    }[fault]
    inner = MessageStream()
    monkeypatch.setattr(inner, "__anext__", AsyncMock(side_effect=error()))
    monkeypatch.setattr(inner, "result", AsyncMock(side_effect=error()))
    monkeypatch.setattr(target.provider, "stream", AsyncMock(return_value=inner))
    bound = cost.track_model(target, conversation_id="conv", run_id="agent")
    stream = await bound.stream([])
    with pytest.raises(error):
        if fault == "result":
            await stream.result()
        else:
            await stream.__anext__()
    assert len(starts) == len(finishes) == 1
    assert finishes[0]["result"] == ("cancelled" if fault == "cancel" else "failed")
    assert finishes[0]["input_tokens"] is None
