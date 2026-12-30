"""Exercise the real CubeLoop and OpenAI retry loops without an endpoint."""

from __future__ import annotations

from functools import partial
from typing import Any

import httpx
import openai
import pytest
from cubeloop.providers.base import BoundModel, Model
from cubeloop.providers.fallback import FallbackBoundModel
from cubeloop.providers.openai import OpenAIProvider
from cubeloop.providers.openai_responses import OpenAIResponsesProvider

from cubeplex.middleware import cost
from cubeplex.services import creation_usage


def capture(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []

    async def persist(scope: creation_usage.Scope, kind: str, **fields: Any) -> bool:
        if scope.conversation_id == "ordinary":
            return False
        events.append({"kind": kind, **fields})
        return True

    monkeypatch.setattr(creation_usage, "_persist", persist)
    return events


@pytest.mark.asyncio
@pytest.mark.parametrize("provider_cls", [OpenAIProvider, OpenAIResponsesProvider])
@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("failure", ["timeout", "503"])
async def test_one_sdk_send_per_creation_attempt(
    monkeypatch: pytest.MonkeyPatch,
    provider_cls: type[OpenAIProvider] | type[OpenAIResponsesProvider],
    stream: bool,
    failure: str,
) -> None:
    events = capture(monkeypatch)
    sends: list[httpx.Request] = []

    async def respond(request: httpx.Request) -> httpx.Response:
        sends.append(request)
        if failure == "timeout":
            raise httpx.ReadTimeout("offline", request=request)
        return httpx.Response(503, json={"error": {"message": "offline"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        provider = provider_cls(api_key="fixture", base_url="https://model.invalid/v1")
        original = provider._client
        bound = BoundModel(provider, Model(id="test", provider_id="openai"))

        async def dispatch(conversation: str) -> None:
            leg = cost.track_model(bound, conversation_id=conversation, run_id="r")
            result = await (await leg.stream([])).result() if stream else await leg.generate([])
            assert result.stop_reason == "error"

        await dispatch("creation")
        assert [e["kind"] for e in events] == ["start", "finish"]
        assert events[1]["result"] == "failed"
        assert events[0]["call_id"] == events[1]["call_id"]
        assert len(sends) == 1
        assert provider._client is original and original.max_retries == 2
        assert not client.is_closed

        # The same shared provider remains usable with its original SDK settings.
        await dispatch("ordinary")
        assert len(events) == 2
        assert len(sends) == 4
        assert all(r.extensions["timeout"] == sends[0].extensions["timeout"] for r in sends)


@pytest.mark.asyncio
async def test_visible_fallback_retry_has_own_receipt(monkeypatch: pytest.MonkeyPatch) -> None:
    events = capture(monkeypatch)
    sends: list[httpx.Request] = []

    async def respond(request: httpx.Request) -> httpx.Response:
        sends.append(request)
        if len(sends) == 1:
            return httpx.Response(503, json={"error": {"message": "offline"}})
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=(
                b'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
                b'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":1,"total_tokens":13}}\n\n'
                b"data: [DONE]\n\n"
            ),
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        monkeypatch.setattr(openai, "AsyncOpenAI", partial(openai.AsyncOpenAI, http_client=client))
        provider = OpenAIProvider(api_key="fixture", base_url="https://model.invalid/v1")
        bound = BoundModel(provider, Model(id="test", provider_id="openai"))
        chain = FallbackBoundModel(chain=(bound,), max_retries_per_model=1)
        model = cost.track_model(chain, conversation_id="creation", run_id="r")
        result = await model.generate([])
        assert result.stop_reason == "stop"
        assert len(sends) == 2
        assert [e["kind"] for e in events] == ["start", "finish", "start", "finish"]
        first, failure, retry, success = events
        assert first["call_id"] == failure["call_id"] == retry["retry_of"]
        assert first["call_id"] != retry["call_id"] == success["call_id"]
        assert (failure["result"], success["result"]) == ("failed", "success")
        assert (success["input_tokens"], success["output_tokens"]) == (12, 1)
