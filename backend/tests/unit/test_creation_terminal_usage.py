"""Local receipt semantics must also hold with the pinned upstream provider."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest
from cubeloop.providers.base import AssistantMessage, BoundModel, Model, StreamOptions, Usage
from cubeloop.providers.openai import OpenAIProvider

from cubeplex.middleware import cost
from cubeplex.services import creation_usage


@pytest.mark.asyncio
async def test_concurrent_result_waiters_commit_only_one_finish(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    saved = []

    async def persist(scope: creation_usage.Scope, action: str, **fields: Any) -> bool:
        await asyncio.sleep(0)
        saved.append(action)
        return True

    monkeypatch.setattr(creation_usage, "_persist", persist)
    scope = creation_usage.Scope(
        conversation_id="conv", run_id="r", source="summary", attempt_id="a"
    )
    call = await creation_usage.begin_call(scope)
    assert call is not None
    await asyncio.gather(
        call.finish(None, result="cancelled"), call.finish(None, result="cancelled")
    )
    assert saved == ["start", "finish"]


@pytest.mark.asyncio
@pytest.mark.parametrize("new_hook", [True, False])
async def test_receipt_callback_is_scoped_to_current_attempt(
    monkeypatch: pytest.MonkeyPatch, new_hook: bool
) -> None:
    saved = []
    original = StreamOptions()
    fields = dict(StreamOptions.model_fields)
    if new_hook:
        fields.setdefault("on_terminal_usage", None)
    else:
        fields.pop("on_terminal_usage", None)
    monkeypatch.setattr(cost, "StreamOptions", SimpleNamespace(model_fields=fields))
    provider = OpenAIProvider(api_key="fixture", base_url="https://offline.invalid/v1")

    async def persist(scope: creation_usage.Scope, action: str, **fields: Any) -> bool:
        saved.append((action, fields))
        return True

    monkeypatch.setattr(creation_usage, "_persist", persist)

    async def generate(
        spec: Model, messages: list[Any], *, options: StreamOptions, **kwargs: Any
    ) -> None:
        observer = getattr(options, "on_terminal_usage", None)
        assert (observer is not None) is new_hook
        if new_hook and spec.id != "next":
            observer(Usage(input_tokens=6, output_tokens=1, cache_read_tokens=2))
            if spec.id == "revoked":
                observer(None)
        raise asyncio.CancelledError

    monkeypatch.setattr(provider, "generate", generate)
    try:
        for name in ("first", "next", "revoked"):
            bound = BoundModel(provider, Model(id=name, provider_id="openai"))
            model = cost.track_model(bound, conversation_id="conv", run_id="root", source="summary")
            with pytest.raises(asyncio.CancelledError):
                await model.generate([], options=original)
    finally:
        await provider._client.close()
    assert getattr(original, "on_terminal_usage", None) is None
    assert [k for k, _ in saved] == ["start", "finish"] * 3
    assert len({r["call_id"] for _, r in saved}) == 3
    finished = [r for k, r in saved if k == "finish"]
    assert all(r["result"] == "cancelled" for r in finished)
    assert [r["input_tokens"] for r in finished] == [8 if new_hook else None, None, None]


@pytest.mark.asyncio
@pytest.mark.parametrize("final", [Usage(), Usage(input_tokens=11, output_tokens=1)])
async def test_conflicting_or_empty_return_overrides_provisional_counts(
    monkeypatch: pytest.MonkeyPatch, final: Usage
) -> None:
    saved = []

    async def persist(scope: creation_usage.Scope, action: str, **fields: Any) -> bool:
        saved.append(fields)
        return True

    monkeypatch.setattr(creation_usage, "_persist", persist)
    scope = creation_usage.Scope(
        conversation_id="conv", run_id="r", source="summary", attempt_id="a"
    )
    call = await creation_usage.begin_call(scope)
    assert call is not None
    call.observed_usage = Usage(input_tokens=10, output_tokens=1)
    await call.finish(
        AssistantMessage(content=[], stop_reason="error", error_message="offline", usage=final)
    )
    assert saved[-1]["result"] == "failed"
    assert saved[-1]["input_tokens"] is saved[-1]["output_tokens"] is None
    assert saved[-1]["cache_read_tokens"] is saved[-1]["cache_write_tokens"] is None
