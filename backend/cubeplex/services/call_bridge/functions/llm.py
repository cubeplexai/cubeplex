"""Sandbox-only one-shot model calls.

``llm.generate`` and ``llm.classify`` are registered for the sandbox surface
only. Artifact HTML cannot list or call them. Both go through
``run_oneshot_llm``: one provider completion, no tools, no agent loop.

Billing is a separate ``llm_call`` row whose ``parent_run_id`` is the command's
originating run. Nothing here writes the parent turn's ``context_tokens``.
Concurrency is a Redis counter per command; a slot that cannot be taken fails
the call instead of queueing inside the bridge.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Any

from loguru import logger
from pydantic import BaseModel, Field, field_validator

from cubeplex.cache import get_redis, get_redis_key_prefix
from cubeplex.config import config
from cubeplex.db.engine import async_session_maker
from cubeplex.llm.builder import build_chain_model
from cubeplex.llm.config import ModelCost
from cubeplex.llm.resolver import resolve_model_preset
from cubeplex.llm.snapshot import LLMSnapshot, load_llm_snapshot
from cubeplex.metrics import record_llm_call
from cubeplex.middleware.cost import track_model
from cubeplex.models.billing import BillingEvent, LlmBillingEvent
from cubeplex.models.public_id import generate_public_id
from cubeplex.repositories.billing import BillingRepository
from cubeplex.services.call_bridge.registry import register_function
from cubeplex.services.call_bridge.types import (
    BridgeFunction,
    CallContext,
    CallFailed,
    CallRateLimited,
)
from cubeplex.services.llm_oneshot import OneshotProviderError, OneshotUsage, run_oneshot_llm

# Shared with the artifact bridge on purpose: one prompt budget for every
# one-shot call the sandbox makes, whether the caller is an artifact or a
# code-mode script. Changing artifact_bridge.max_prompt_chars or
# artifact_bridge.max_output_tokens changes code mode too.
MAX_PROMPT_CHARS = int(config.get("artifact_bridge.max_prompt_chars", 8000))
MAX_OUTPUT_TOKENS = int(config.get("artifact_bridge.max_output_tokens", 1024))
CLASSIFY_OUTPUT_TOKENS = min(
    MAX_OUTPUT_TOKENS,
    int(config.get("codemode.classify_max_output_tokens", 256)),
)
MAX_CONCURRENCY = int(config.get("codemode.max_concurrency", 4))
_SLOT_TTL_SECONDS = 120

_GENERATE_SYSTEM = (
    "You are answering a one-shot question from a script running in the user's "
    "sandbox. Answer directly, in the language of the question. Do not mention "
    "that you are a model."
)
_CLASSIFY_SYSTEM = (
    "Classify the input. Reply with one JSON object and nothing else: no markdown, "
    'no explanation. The object must contain exactly one key, "label", whose value '
    "is one of the labels given in the question."
)


class GenerateInput(BaseModel):
    """One free-form prompt. Matches ``cubeplex_context.llm.generate``."""

    prompt: str = Field(min_length=1, max_length=MAX_PROMPT_CHARS)
    system: str | None = Field(default=None, max_length=MAX_PROMPT_CHARS)
    max_tokens: int | None = Field(default=None, ge=1, le=MAX_OUTPUT_TOKENS)

    @field_validator("prompt", "system")
    @classmethod
    def _reject_blank(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("must not be blank")
        return value


class ClassifyInput(BaseModel):
    """Text plus the labels it must be chosen from. Matches the SDK."""

    text: str = Field(min_length=1, max_length=MAX_PROMPT_CHARS)
    labels: list[str] = Field(min_length=1, max_length=32)

    @field_validator("text")
    @classmethod
    def _reject_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("text must not be blank")
        return value

    @field_validator("labels")
    @classmethod
    def _clean_labels(cls, value: list[str]) -> list[str]:
        cleaned = [label.strip() for label in value if label.strip()]
        if not cleaned:
            raise ValueError("labels must not be blank")
        if len(set(cleaned)) != len(cleaned):
            raise ValueError("labels must be unique")
        return cleaned


def _price_lookup(snap: LLMSnapshot, provider: str, model_id: str) -> ModelCost | None:
    """Price from the snapshot the call already loaded. Unknown models bill zero."""
    cfg = snap.providers.get(provider)
    if cfg is None:
        return None
    for model in cfg.models:
        if model.id == model_id:
            return model.cost
    return None


def _micro(price_per_mtok: float) -> int:
    """``ModelCost`` is dollars per million tokens; the row stores micro-dollars."""
    return int(price_per_mtok * 1_000_000)


def _cost_micro(usage: OneshotUsage, price: ModelCost | None) -> int:
    """Same units as CostMiddleware: tokens × ($ / million tokens) = micro-dollars."""
    if price is None:
        return 0
    return int(
        (usage.input_tokens or 0) * price.input
        + (usage.output_tokens or 0) * price.output
        + (usage.cache_read_tokens or 0) * price.cache_read
        + (usage.cache_write_tokens or 0) * price.cache_write
    )


async def _record_usage(ctx: CallContext, usage: OneshotUsage, snap: LLMSnapshot) -> None:
    """One billing row for this sub-call. Failures are logged, not raised.

    ``parent_run_id`` is the command's originating run, so the row is attributable
    without being folded into that run's context window.
    """
    if ctx.session is None:
        return
    started = datetime.now(UTC)
    billing_id = generate_public_id("bill")
    provider = usage.provider_id or "unknown"
    model = usage.model_id or "unknown"
    price = _price_lookup(snap, provider, model)
    billing = BillingEvent(
        id=billing_id,
        org_id=ctx.org_id,
        workspace_id=ctx.workspace_id,
        user_id=ctx.user_id,
        conversation_id=ctx.conversation_id,
        event_type="llm_call",
        cost_amount_micro=_cost_micro(usage, price),
        currency="USD",
        started_at=started,
        ended_at=started,
        duration_ms=0,
        status="success",
    )
    detail = LlmBillingEvent(
        billing_event_id=billing_id,
        provider=provider,
        model_id=model,
        input_tokens=usage.input_tokens or 0,
        output_tokens=usage.output_tokens or 0,
        cache_read_tokens=usage.cache_read_tokens or 0,
        cache_write_tokens=usage.cache_write_tokens or 0,
        price_input_per_mtok_micro=_micro(price.input) if price else 0,
        price_output_per_mtok_micro=_micro(price.output) if price else 0,
        price_cache_read_per_mtok_micro=_micro(price.cache_read) if price else 0,
        price_cache_write_per_mtok_micro=_micro(price.cache_write) if price else 0,
        parent_run_id=ctx.run_id,
        subagent_depth=1,
    )
    try:
        async with async_session_maker() as session:
            await BillingRepository(session, org_id=ctx.org_id).insert_llm_event(billing, detail)
        record_llm_call("success")
    except Exception:
        logger.warning(
            "codemode billing write failed: command={} operation={}",
            ctx.command_id,
            usage.operation,
            exc_info=True,
        )


@asynccontextmanager
async def _concurrency_slot(ctx: CallContext) -> AsyncIterator[None]:
    """Hold one of the command's sub-model slots, or fail when all are taken.

    The counter is shared across backend replicas. The TTL is a backstop for a
    process that dies while holding a slot; a normal return always decrements.
    """
    if ctx.command_id is None:
        raise CallFailed("command context required")
    redis = get_redis()
    # Same prefix nonce and step keys use, so two environments on one Redis
    # do not share a command's slot counter.
    prefix = get_redis_key_prefix() or ""
    key = (
        f"{prefix}:codemode:concurrency:{ctx.command_id}"
        if prefix
        else f"codemode:concurrency:{ctx.command_id}"
    )
    try:
        held = int(await redis.incr(key))
        await redis.expire(key, _SLOT_TTL_SECONDS)
    except Exception:
        logger.warning("codemode concurrency check failed", exc_info=True)
        raise CallFailed("sub-model concurrency unavailable") from None
    if held > MAX_CONCURRENCY:
        await _release_slot(redis, key)
        raise CallRateLimited("llm")
    try:
        yield
    finally:
        await _release_slot(redis, key)


async def _release_slot(redis: Any, key: str) -> None:
    try:
        remaining = int(await redis.decr(key))
        if remaining <= 0:
            await redis.delete(key)
    except Exception:
        logger.warning("codemode concurrency release failed", exc_info=True)


async def _complete(
    ctx: CallContext,
    *,
    operation: str,
    system_prompt: str,
    user_prompt: str,
    max_output_tokens: int,
) -> str:
    if ctx.encryption_backend is None or ctx.session is None:
        raise CallFailed("credential vault unavailable")

    snap = await load_llm_snapshot(ctx.session, ctx.org_id, ctx.encryption_backend)

    async def _on_usage(usage: OneshotUsage) -> None:
        await _record_usage(ctx, usage, snap)

    async def _load_snapshot(*_args: Any, **_kwargs: Any) -> LLMSnapshot:
        return snap

    def _build_model(*args: Any, **kwargs: Any) -> Any:
        return track_model(
            build_chain_model(*args, **kwargs),
            conversation_id=ctx.conversation_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
            run_id=ctx.run_id or "",
            source=operation,
            command_id=ctx.command_id,
        )

    async with _concurrency_slot(ctx):
        try:
            return await run_oneshot_llm(
                ctx.session,
                ctx.org_id,
                ctx.encryption_backend,
                load_llm_snapshot=_load_snapshot,
                resolve_preset=resolve_model_preset,
                build_chain_model=_build_model,
                preset=None,
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                max_output_tokens=max_output_tokens,
                operation=operation,
                trace_metadata={
                    "conversation_id": ctx.conversation_id,
                    "org_id": ctx.org_id,
                    "command_id": ctx.command_id or "",
                    "parent_run_id": ctx.run_id or "",
                },
                tracer=ctx.tracer,
                on_usage=_on_usage,
            )
        except CallFailed:
            raise
        except OneshotProviderError as exc:
            # A provider 429 is the script's signal to back off. Anything else
            # stays a failure, with the status when the provider sent one, so
            # the SDK is not left guessing from "model call failed".
            if exc.status_code == 429:
                raise CallRateLimited("llm") from exc
            detail = f"provider {exc.status_code}" if exc.status_code else "provider error"
            raise CallFailed(detail) from exc
        except TimeoutError:
            raise CallFailed("timed out") from None
        except Exception as exc:
            raise CallFailed("model call failed") from exc


async def _generate(ctx: CallContext, args: GenerateInput) -> dict[str, Any]:
    text = await _complete(
        ctx,
        operation="codemode_generate",
        system_prompt=args.system or _GENERATE_SYSTEM,
        user_prompt=args.prompt,
        max_output_tokens=args.max_tokens or MAX_OUTPUT_TOKENS,
    )
    return {"text": text}


def _label_from(raw: str, labels: list[str]) -> str:
    """The model's choice, restricted to the labels the caller offered."""
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        parsed = None
    chosen = parsed.get("label") if isinstance(parsed, dict) else raw.strip()
    if not isinstance(chosen, str) or chosen not in labels:
        raise CallFailed("classification did not match the given labels")
    return chosen


async def _classify(ctx: CallContext, args: ClassifyInput) -> dict[str, Any]:
    listed = ", ".join(json.dumps(label) for label in args.labels)
    text = await _complete(
        ctx,
        operation="codemode_classify",
        system_prompt=_CLASSIFY_SYSTEM,
        user_prompt=f"Labels: {listed}\n\nText:\n{args.text}",
        max_output_tokens=CLASSIFY_OUTPUT_TOKENS,
    )
    return {"label": _label_from(text, args.labels)}


register_function(
    BridgeFunction(
        name="llm.generate",
        description=(
            "One-shot text completion for a managed sandbox command. "
            "Input: {prompt, system?, max_tokens?}. Output: {text}."
        ),
        input_model=GenerateInput,
        handler=_generate,
        allowed_callers=frozenset({"sandbox"}),
    )
)
register_function(
    BridgeFunction(
        name="llm.classify",
        description=(
            "Pick one of the given labels for a piece of text. "
            "Input: {text, labels}. Output: {label}."
        ),
        input_model=ClassifyInput,
        handler=_classify,
        allowed_callers=frozenset({"sandbox"}),
    )
)
