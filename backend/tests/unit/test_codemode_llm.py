"""Sandbox-only one-shot model calls."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import fakeredis.aioredis
import pytest

from cubeplex.llm.config import ModelConfig, ModelCost, ProviderConfig
from cubeplex.llm.snapshot import LLMSnapshot
from cubeplex.services.call_bridge import catalogue, get_function
from cubeplex.services.call_bridge.functions import llm as llm_module
from cubeplex.services.call_bridge.types import (
    CallContext,
    CallFailed,
    CallRateLimited,
    FunctionNotFound,
)
from cubeplex.services.llm_oneshot import OneshotProviderError, OneshotUsage


def _ctx(*, command_id: str = "cmd-1") -> CallContext:
    return CallContext(
        org_id="org",
        workspace_id="ws",
        user_id="user",
        role="member",  # type: ignore[arg-type]
        conversation_id="conv",
        surface="sandbox",
        session=object(),  # type: ignore[arg-type]
        encryption_backend=object(),  # type: ignore[arg-type]
        run_id="run-1",
        command_id=command_id,
    )


def test_llm_functions_are_sandbox_only() -> None:
    for name in ("llm.generate", "llm.classify"):
        assert get_function(name, surface="sandbox").name == name
        with pytest.raises(FunctionNotFound):
            get_function(name, surface="artifact")
    visible = {entry["name"] for entry in catalogue(surface="artifact")}
    assert "llm.generate" not in visible
    assert "llm.classify" not in visible
    assert "llm.generate" in {entry["name"] for entry in catalogue(surface="sandbox")}


def test_classify_rejects_blank_and_duplicate_labels() -> None:
    with pytest.raises(ValueError):
        llm_module.ClassifyInput(text="  ", labels=["a"])
    with pytest.raises(ValueError):
        llm_module.ClassifyInput(text="hi", labels=["a", "a"])
    parsed = llm_module.ClassifyInput(text="hi", labels=[" a ", "b"])
    assert parsed.labels == ["a", "b"]


def test_label_must_be_one_of_the_offered_labels() -> None:
    assert llm_module._label_from('{"label": "urgent"}', ["low", "urgent"]) == "urgent"
    assert llm_module._label_from("low", ["low", "urgent"]) == "low"
    with pytest.raises(CallFailed):
        llm_module._label_from('{"label": "nope"}', ["low", "urgent"])
    with pytest.raises(CallFailed):
        llm_module._label_from("not json", ["low", "urgent"])


class _Redis:
    def __init__(self, *, held: int = 0) -> None:
        self.held = held
        self.deleted: list[str] = []

    async def incr(self, key: str) -> int:
        del key
        self.held += 1
        return self.held

    async def decr(self, key: str) -> int:
        del key
        self.held -= 1
        return self.held

    async def expire(self, key: str, seconds: int) -> None:
        del key, seconds

    async def delete(self, key: str) -> None:
        self.deleted.append(key)


@pytest.mark.asyncio
async def test_concurrency_slot_fails_when_the_command_is_at_the_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis = _Redis(held=llm_module.MAX_CONCURRENCY)
    monkeypatch.setattr(llm_module, "get_redis", lambda: redis)
    with pytest.raises(CallRateLimited):
        async with llm_module._concurrency_slot(_ctx()):
            pass
    assert redis.held == llm_module.MAX_CONCURRENCY
    assert redis.deleted == []


@pytest.mark.asyncio
async def test_concurrency_slot_is_released_after_the_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis = _Redis()
    monkeypatch.setattr(llm_module, "get_redis", lambda: redis)
    async with llm_module._concurrency_slot(_ctx()):
        assert redis.held == 1
    assert redis.held == 0
    assert redis.deleted == ["codemode:concurrency:cmd-1"]


def _snapshot() -> LLMSnapshot:
    return LLMSnapshot(
        providers={
            "openai": ProviderConfig(
                base_url="https://example.test",
                models=[
                    ModelConfig(
                        id="gpt",
                        name="GPT",
                        contextWindow=8000,
                        maxTokens=1024,
                        cost=ModelCost(input=3.0, output=6.0, cache_read=0.3, cache_write=1.5),
                    )
                ],
            )
        },
        model_presets=(),
        task_routing={},
    )


@pytest.mark.asyncio
async def test_generate_runs_one_completion_and_bills_the_parent_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis = _Redis()
    monkeypatch.setattr(llm_module, "get_redis", lambda: redis)
    recorded: list[Any] = []

    async def fake_oneshot(*_args: Any, **kwargs: Any) -> str:
        assert kwargs["operation"] == "codemode_generate"
        assert kwargs["user_prompt"] == "summarize"
        assert kwargs["max_output_tokens"] == 32
        await kwargs["on_usage"](
            OneshotUsage(
                operation="codemode_generate",
                model_id="gpt",
                provider_id="openai",
                input_tokens=1_000_000,
                output_tokens=2,
                cache_read_tokens=10,
                metadata={},
            )
        )
        return "done"

    class _Session:
        async def __aenter__(self) -> _Session:
            return self

        async def __aexit__(self, *_exc: object) -> None:
            return None

    class _Repo:
        def __init__(self, session: Any, *, org_id: str) -> None:
            del session
            assert org_id == "org"

        async def insert_llm_event(self, billing: Any, detail: Any) -> None:
            recorded.append((billing, detail))

    async def fake_snapshot(*_args: Any, **_kwargs: Any) -> LLMSnapshot:
        return _snapshot()

    monkeypatch.setattr(llm_module, "run_oneshot_llm", fake_oneshot)
    monkeypatch.setattr(llm_module, "load_llm_snapshot", fake_snapshot)
    monkeypatch.setattr(llm_module, "async_session_maker", lambda: _Session())
    monkeypatch.setattr(llm_module, "BillingRepository", _Repo)
    monkeypatch.setattr(llm_module, "record_llm_call", lambda *_a, **_k: None)

    result = await llm_module._generate(
        _ctx(),
        llm_module.GenerateInput(prompt="summarize", max_tokens=32),
    )
    assert result == {"text": "done"}
    billing, detail = recorded[0]
    assert billing.event_type == "llm_call"
    assert billing.conversation_id == "conv"
    # 1_000_000 input tokens at $3 / million, plus 2 output at $6 and 10 cache reads at $0.30.
    assert billing.cost_amount_micro == 3_000_000 + 12 + 3
    assert detail.parent_run_id == "run-1"
    assert detail.provider == "openai"
    assert detail.model_id == "gpt"
    assert detail.input_tokens == 1_000_000
    assert detail.cache_read_tokens == 10
    assert detail.price_input_per_mtok_micro == 3_000_000
    assert detail.price_output_per_mtok_micro == 6_000_000
    assert detail.price_cache_read_per_mtok_micro == 300_000
    assert detail.subagent_depth == 1
    assert redis.held == 0


@pytest.mark.asyncio
async def test_classify_returns_only_an_offered_label(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(llm_module, "get_redis", lambda: _Redis())

    async def fake_oneshot(*_args: Any, **kwargs: Any) -> str:
        assert kwargs["operation"] == "codemode_classify"
        assert kwargs["max_output_tokens"] == llm_module.CLASSIFY_OUTPUT_TOKENS
        assert '"greeting"' in kwargs["user_prompt"]
        return '{"label": "greeting"}'

    async def fake_snapshot(*_args: Any, **_kwargs: Any) -> LLMSnapshot:
        return _snapshot()

    monkeypatch.setattr(llm_module, "run_oneshot_llm", fake_oneshot)
    monkeypatch.setattr(llm_module, "load_llm_snapshot", fake_snapshot)
    result = await llm_module._classify(
        _ctx(),
        llm_module.ClassifyInput(text="hello", labels=["greeting", "other"]),
    )
    assert result == {"label": "greeting"}


def _provider_error(status_code: int | None) -> OneshotProviderError:
    return OneshotProviderError(
        "upstream rejected the call",
        response=SimpleNamespace(
            status_code=status_code, error_message="upstream rejected the call"
        ),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "expected"),
    [
        (429, CallRateLimited),
        (503, CallFailed),
        (None, CallFailed),
    ],
)
async def test_provider_errors_reach_the_sdk(
    monkeypatch: pytest.MonkeyPatch,
    status_code: int | None,
    expected: type[Exception],
) -> None:
    """A provider 429 is a rate limit; other provider failures stay a call failure.

    Either way the SDK gets a bridge error, not the provider's own message.
    """
    monkeypatch.setattr(llm_module, "get_redis", lambda: _Redis())

    async def fake_oneshot(*_args: Any, **_kwargs: Any) -> str:
        raise _provider_error(status_code)

    async def fake_snapshot(*_args: Any, **_kwargs: Any) -> LLMSnapshot:
        return _snapshot()

    monkeypatch.setattr(llm_module, "run_oneshot_llm", fake_oneshot)
    monkeypatch.setattr(llm_module, "load_llm_snapshot", fake_snapshot)
    with pytest.raises(expected) as caught:
        await llm_module._generate(_ctx(), llm_module.GenerateInput(prompt="summarize"))
    message = str(caught.value)
    assert "upstream rejected" not in message
    if status_code == 503:
        assert message == "provider 503"
    if status_code is None:
        assert message == "provider error"


@pytest.mark.asyncio
async def test_timeout_is_reported_as_a_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(llm_module, "get_redis", lambda: _Redis())

    async def fake_oneshot(*_args: Any, **_kwargs: Any) -> str:
        raise TimeoutError

    async def fake_snapshot(*_args: Any, **_kwargs: Any) -> LLMSnapshot:
        return _snapshot()

    monkeypatch.setattr(llm_module, "run_oneshot_llm", fake_oneshot)
    monkeypatch.setattr(llm_module, "load_llm_snapshot", fake_snapshot)
    with pytest.raises(CallFailed, match="timed out"):
        await llm_module._generate(_ctx(), llm_module.GenerateInput(prompt="summarize"))


def test_unknown_model_bills_zero_without_dropping_the_row() -> None:
    usage = OneshotUsage(
        operation="codemode_generate",
        model_id="missing",
        provider_id="openai",
        input_tokens=10,
        output_tokens=10,
        metadata={},
    )
    assert llm_module._price_lookup(_snapshot(), "openai", "missing") is None
    assert llm_module._cost_micro(usage, None) == 0


@pytest.mark.asyncio
async def test_concurrency_cap_is_shared_redis_state() -> None:
    """The ceiling is an atomic Redis counter, so two callers share one cap.

    A hand-rolled counter can hide a missed INCR/EXPIRE/DECR. This uses the
    same Redis commands the replicas share.
    """
    from cubeplex.cache import reset_for_tests, set_redis

    fake = fakeredis.aioredis.FakeRedis(decode_responses=True)
    set_redis(fake)
    key = "codemode:concurrency:cmd-1"
    release = asyncio.Event()
    entered = 0
    rejected = 0
    peak = 0

    async def one() -> None:
        nonlocal entered, rejected, peak
        try:
            async with llm_module._concurrency_slot(_ctx()):
                entered += 1
                current = int(await fake.get(key) or 0)
                peak = max(peak, current)
                await release.wait()
        except CallRateLimited:
            rejected += 1

    try:
        tasks = [asyncio.create_task(one()) for _ in range(llm_module.MAX_CONCURRENCY + 2)]
        for _ in range(50):
            if entered >= llm_module.MAX_CONCURRENCY and rejected >= 2:
                break
            await asyncio.sleep(0.01)
        assert entered == llm_module.MAX_CONCURRENCY
        assert rejected == 2
        assert peak == llm_module.MAX_CONCURRENCY
        assert int(await fake.get(key) or 0) == llm_module.MAX_CONCURRENCY
        ttl = int(await fake.ttl(key))
        assert 0 < ttl <= llm_module._SLOT_TTL_SECONDS

        other = asyncio.create_task(_hold_other())
        for _ in range(50):
            if int(await fake.get("codemode:concurrency:cmd-2") or 0) == 1:
                break
            await asyncio.sleep(0.01)
        assert int(await fake.get("codemode:concurrency:cmd-2") or 0) == 1
        release.set()
        await other
        await asyncio.gather(*tasks)
        assert await fake.get(key) is None
        assert await fake.get("codemode:concurrency:cmd-2") is None
    finally:
        release.set()
        await fake.flushall()
        reset_for_tests()


async def _hold_other() -> None:
    async with llm_module._concurrency_slot(_ctx(command_id="cmd-2")):
        await asyncio.sleep(0.02)


def test_context_has_no_turn_usage_field() -> None:
    """Sub-calls must not have a place to write the parent turn's context."""
    ctx = _ctx()
    assert not hasattr(ctx, "context_tokens")
    assert not hasattr(ctx, "turn_usage")
    assert isinstance(SimpleNamespace(parent_run_id=ctx.run_id).parent_run_id, str)
