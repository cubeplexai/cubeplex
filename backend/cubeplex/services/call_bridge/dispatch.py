"""Validate, throttle, and invoke a registered bridge function.

Every call goes through here, so limits and error translation are defined once
for all present and future functions. Surface-specific quota and billing live
on the :class:`DispatchPolicy` the route passes in.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Mapping
from typing import Any

from loguru import logger
from pydantic import ValidationError

from cubeplex.cache import RedisHandle
from cubeplex.config import config
from cubeplex.services.call_bridge.registry import get_function
from cubeplex.services.call_bridge.types import (
    BridgeDisabled,
    BridgeFunction,
    CallContext,
    CallError,
    CallFailed,
    CallInvalidInput,
    CallRateLimited,
    DispatchPolicy,
)


def _limit(key: str, default: float) -> float:
    return float(config.get(f"artifact_bridge.{key}", default))


def artifact_policy(ctx: CallContext) -> DispatchPolicy:
    """The artifact route's policy: per user / artifact / function / minute, no billing."""
    if ctx.artifact is None:
        raise CallFailed("artifact context required")
    return DispatchPolicy(
        quota_scope=f"{ctx.user_id}:{ctx.artifact.id}",
        quota_key="artifact",
        quota_limit=int(_limit("rate_limit_per_minute", 20)),
        timeout_seconds=_limit("timeout_seconds", 60),
    )


def sandbox_policy(ctx: CallContext, *, timeout_seconds: float) -> DispatchPolicy:
    """The sandbox route's policy: per command / function / minute.

    Billing is attached by the caller via ``DispatchPolicy.on_llm_usage`` once
    the sub-model handlers exist. Phase 1 records nothing.
    """
    if ctx.command_id is None:
        raise CallFailed("command context required")
    return DispatchPolicy(
        quota_scope=ctx.command_id,
        quota_key="sandbox",
        quota_limit=int(config.get("codemode.rate_limit_per_minute", 64)),
        timeout_seconds=timeout_seconds,
    )


async def enforce_rate_limit(
    redis: RedisHandle,
    *,
    name: str,
    policy: DispatchPolicy,
    limit: int,
) -> None:
    """Fixed-window counter scoped by the policy, not by the surface.

    MCP and native tool calls are not registered bridge functions, so the
    counter is keyed by the call name. A registered function passes its own
    name and gets the same window.
    """
    bucket = int(time.time() // 60)
    key = f"{redis.key_prefix}:bridge:{policy.quota_key}:{policy.quota_scope}:{name}:{bucket}"
    # SET NX seeds the TTL before INCR counts: a crash between the two leaves an
    # expiring zero counter instead of a permanent key.
    await redis.client.set(key, 0, ex=120, nx=True)
    count = await redis.client.incr(key)
    if count > limit:
        raise CallRateLimited(name)


async def _enforce_rate_limit(
    redis: RedisHandle,
    function: BridgeFunction,
    policy: DispatchPolicy,
    limit: int,
) -> None:
    await enforce_rate_limit(redis, name=function.name, policy=policy, limit=limit)


async def _invoke(
    ctx: CallContext,
    function: BridgeFunction,
    raw_args: Mapping[str, Any],
    *,
    redis: RedisHandle,
    policy: DispatchPolicy,
) -> dict[str, Any]:
    try:
        args = function.input_model.model_validate(dict(raw_args))
    except ValidationError as exc:
        raise CallInvalidInput(str(exc)) from exc

    limit = function.rate_limit_per_minute
    if limit is None:
        limit = policy.quota_limit
    await _enforce_rate_limit(redis, function, policy, limit)

    timeout = (
        function.timeout_seconds if function.timeout_seconds is not None else policy.timeout_seconds
    )
    started = time.monotonic()
    try:
        async with asyncio.timeout(timeout):
            result = await function.handler(ctx, args)
    except CallError:
        raise
    except TimeoutError:
        logger.warning(
            "bridge timeout: fn={} surface={} scope={}",
            function.name,
            ctx.surface,
            policy.quota_scope,
        )
        raise CallFailed("timed out") from None
    except Exception:  # handler faults must not leak provider internals
        logger.exception(
            "bridge error: fn={} surface={} scope={}",
            function.name,
            ctx.surface,
            policy.quota_scope,
        )
        raise CallFailed("call failed") from None

    logger.info(
        "bridge: fn={} surface={} scope={} user={} ms={}",
        function.name,
        ctx.surface,
        policy.quota_scope,
        ctx.user_id,
        int((time.monotonic() - started) * 1000),
    )
    return result


async def dispatch(
    ctx: CallContext,
    name: str,
    raw_args: Mapping[str, Any],
    *,
    redis: RedisHandle,
    policy: DispatchPolicy | None = None,
) -> dict[str, Any]:
    """Invoke the named function for the surface ``ctx`` came from."""
    # The artifact switch must not take the sandbox surface down with it, and
    # the other way around. Each front door has its own config key.
    if ctx.surface == "artifact" and not config.get("artifact_bridge.enabled", True):
        raise BridgeDisabled()
    if ctx.surface == "sandbox" and not config.get("codemode.enabled", True):
        raise BridgeDisabled()
    effective = policy if policy is not None else artifact_policy(ctx)
    return await _invoke(
        ctx,
        get_function(name, surface=ctx.surface),
        raw_args,
        redis=redis,
        policy=effective,
    )
