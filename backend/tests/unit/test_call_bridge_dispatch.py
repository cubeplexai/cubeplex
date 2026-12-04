"""Unit contracts for bridge dispatch: validation, throttling, error mapping."""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest
from pydantic import BaseModel

from cubeplex.cache import RedisHandle
from cubeplex.config import config
from cubeplex.models import Artifact, Role
from cubeplex.services.call_bridge import dispatch
from cubeplex.services.call_bridge.dispatch import _invoke, artifact_policy, sandbox_policy
from cubeplex.services.call_bridge.types import (
    BridgeDisabled,
    BridgeFunction,
    CallContext,
    CallFailed,
    CallInvalidInput,
    CallRateLimited,
    DispatchPolicy,
    FunctionNotFound,
)


class _FakeRedisClient:
    def __init__(self) -> None:
        self.counters: dict[str, int] = {}
        self.expirations: dict[str, int] = {}

    async def set(self, key: str, value: int, ex: int | None = None, nx: bool = False) -> bool:
        if nx and key in self.counters:
            return False
        self.counters[key] = int(value)
        if ex is not None:
            self.expirations[key] = ex
        return True

    async def incr(self, key: str) -> int:
        self.counters[key] = self.counters.get(key, 0) + 1
        return self.counters[key]

    async def expire(self, key: str, ttl: int) -> bool:
        self.expirations[key] = ttl
        return True


class _EchoInput(BaseModel):
    text: str


def _redis() -> RedisHandle:
    return RedisHandle(client=_FakeRedisClient(), key_prefix="unit")  # type: ignore[arg-type]


def _ctx() -> CallContext:
    artifact = Artifact(
        org_id="org-00000000000000",
        workspace_id="ws-00000000000000",
        conversation_id="conv-00000000000000",
        name="chart.html",
        artifact_type="website",
        path="chart.html",
    )
    return CallContext(
        org_id="org-00000000000000",
        workspace_id="ws-00000000000000",
        user_id="usr-00000000000000",
        role=Role.MEMBER,
        conversation_id="conv-00000000000000",
        artifact=artifact,
        session=None,  # type: ignore[arg-type]
    )


def _function(handler: Any, **overrides: Any) -> BridgeFunction:
    return BridgeFunction(
        name=overrides.pop("name", "echo"),
        description="echo",
        input_model=_EchoInput,
        handler=handler,
        **overrides,
    )


def _policy(ctx: CallContext, **overrides: Any) -> DispatchPolicy:
    policy = artifact_policy(ctx)
    if not overrides:
        return policy
    return DispatchPolicy(
        quota_scope=overrides.get("quota_scope", policy.quota_scope),
        quota_key=policy.quota_key,
        quota_limit=overrides.get("quota_limit", policy.quota_limit),
        timeout_seconds=overrides.get("timeout_seconds", policy.timeout_seconds),
    )


async def _echo(ctx: CallContext, args: _EchoInput) -> dict[str, Any]:
    return {"text": args.text}


async def test_valid_args_invoke_handler() -> None:
    ctx = _ctx()
    result = await _invoke(
        ctx, _function(_echo), {"text": "hi"}, redis=_redis(), policy=_policy(ctx)
    )
    assert result == {"text": "hi"}


async def test_invalid_args_are_rejected() -> None:
    ctx = _ctx()
    with pytest.raises(CallInvalidInput):
        await _invoke(ctx, _function(_echo), {"nope": 1}, redis=_redis(), policy=_policy(ctx))


async def test_handler_error_becomes_call_failed() -> None:
    async def _boom(ctx: CallContext, args: _EchoInput) -> dict[str, Any]:
        raise RuntimeError("provider exploded")

    ctx = _ctx()
    with pytest.raises(CallFailed) as excinfo:
        await _invoke(ctx, _function(_boom), {"text": "hi"}, redis=_redis(), policy=_policy(ctx))
    assert "provider exploded" not in str(excinfo.value)


async def test_timeout_becomes_call_failed() -> None:
    async def _slow(ctx: CallContext, args: _EchoInput) -> dict[str, Any]:
        await asyncio.sleep(0.5)
        return {"text": args.text}

    ctx = _ctx()
    with pytest.raises(CallFailed):
        await _invoke(
            ctx,
            _function(_slow, timeout_seconds=0.05),
            {"text": "hi"},
            redis=_redis(),
            policy=_policy(ctx),
        )


async def test_rate_limit_blocks_past_budget() -> None:
    redis = _redis()
    ctx = _ctx()
    function = _function(_echo, rate_limit_per_minute=2)
    policy = _policy(ctx)
    for _ in range(2):
        await _invoke(ctx, function, {"text": "hi"}, redis=redis, policy=policy)
    with pytest.raises(CallRateLimited):
        await _invoke(ctx, function, {"text": "hi"}, redis=redis, policy=policy)


async def test_rate_limit_window_rotates(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = {"now": 1000.0}
    monkeypatch.setattr(time, "time", lambda: clock["now"])
    redis = _redis()
    ctx = _ctx()
    function = _function(_echo, rate_limit_per_minute=1)
    policy = _policy(ctx)
    await _invoke(ctx, function, {"text": "hi"}, redis=redis, policy=policy)
    with pytest.raises(CallRateLimited):
        await _invoke(ctx, function, {"text": "hi"}, redis=redis, policy=policy)
    clock["now"] += 61  # next minute bucket
    assert await _invoke(ctx, function, {"text": "hi"}, redis=redis, policy=policy) == {
        "text": "hi"
    }


async def test_rate_limit_is_per_user_and_artifact() -> None:
    redis = _redis()
    function = _function(_echo, rate_limit_per_minute=1)
    first = _ctx()
    other = _ctx()
    await _invoke(first, function, {"text": "hi"}, redis=redis, policy=_policy(first))
    # A different artifact (fresh context) has its own budget.
    assert await _invoke(other, function, {"text": "hi"}, redis=redis, policy=_policy(other)) == {
        "text": "hi"
    }
    with pytest.raises(CallRateLimited):
        await _invoke(first, function, {"text": "hi"}, redis=redis, policy=_policy(first))


async def test_dispatch_refuses_when_disabled() -> None:
    previous = config.get("artifact_bridge.enabled", True)
    config.set("artifact_bridge.enabled", False)
    try:
        with pytest.raises(BridgeDisabled):
            await dispatch(_ctx(), "chat", {"prompt": "hi"}, redis=_redis())
    finally:
        config.set("artifact_bridge.enabled", previous)


def _sandbox_ctx() -> CallContext:
    ctx = _ctx()
    return CallContext(
        org_id=ctx.org_id,
        workspace_id=ctx.workspace_id,
        user_id=ctx.user_id,
        role=ctx.role,
        conversation_id=ctx.conversation_id,
        surface="sandbox",
        session=ctx.session,
    )


async def test_artifact_switch_does_not_disable_the_sandbox_surface() -> None:
    previous_artifact = config.get("artifact_bridge.enabled", True)
    previous_code = config.get("codemode.enabled", True)
    config.set("artifact_bridge.enabled", False)
    config.set("codemode.enabled", True)
    try:
        # The artifact switch must not take the sandbox surface down. The
        # handler can fail later (no credential vault here); that is not
        # "bridge disabled", and the function must resolve.
        with pytest.raises(CallFailed, match="credential vault unavailable") as raised:
            await dispatch(
                _sandbox_ctx(),
                "llm.generate",
                {"prompt": "hi"},
                redis=_redis(),
                policy=DispatchPolicy(
                    quota_scope="cmd_1",
                    quota_key="sandbox",
                    quota_limit=64,
                    timeout_seconds=30,
                ),
            )
        assert not isinstance(raised.value, (BridgeDisabled, FunctionNotFound))
    finally:
        config.set("artifact_bridge.enabled", previous_artifact)
        config.set("codemode.enabled", previous_code)


async def test_codemode_switch_disables_only_the_sandbox_surface() -> None:
    previous = config.get("codemode.enabled", True)
    config.set("codemode.enabled", False)
    try:
        with pytest.raises(BridgeDisabled):
            await dispatch(_sandbox_ctx(), "chat", {"prompt": "hi"}, redis=_redis())
        with pytest.raises(CallFailed, match="credential vault unavailable") as raised:
            await dispatch(_ctx(), "chat", {"prompt": "hi"}, redis=_redis())
        assert not isinstance(raised.value, BridgeDisabled)
    finally:
        config.set("codemode.enabled", previous)


def test_policy_and_context_guards_require_surface_ids() -> None:
    sandbox_ctx = _sandbox_ctx()
    with pytest.raises(CallFailed, match="artifact context required"):
        sandbox_ctx.require_artifact()
    with pytest.raises(CallFailed, match="artifact context required"):
        artifact_policy(sandbox_ctx)
    with pytest.raises(CallFailed, match="command context required"):
        sandbox_policy(sandbox_ctx, timeout_seconds=10)
