"""One-shot model completion shared by the call bridge and title generation.

A one-shot call is a single provider request: no agent loop, no tool access,
and no billing row of its own. Callers decide what to do with the result.
``on_usage`` is how billing stays different — pass ``None`` and nothing is
recorded, which is what artifact ``chat`` and conversation titles do.

Cache policy stays unset. A one-shot call has no prior context to mark
(see backend/docs/prompt-cache-discipline.md).
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any

from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.credentials.encryption import EncryptionBackend


class OneshotProviderError(RuntimeError):
    """The provider answered with an error instead of text.

    Carries the response so a caller can tell a rate limit from a timeout
    without parsing the message. The message itself stays the provider's.
    """

    def __init__(self, message: str, *, response: Any) -> None:
        super().__init__(message)
        self.response = response

    @property
    def status_code(self) -> int | None:
        value = getattr(self.response, "status_code", None)
        return value if isinstance(value, int) else None


@dataclass(frozen=True)
class OneshotUsage:
    """What a caller may record. The helper itself writes nothing."""

    operation: str
    model_id: str
    input_tokens: int | None
    output_tokens: int | None
    metadata: Mapping[str, str]
    provider_id: str = ""
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None


def output_limit(bound: Any, ceiling: int) -> int:
    """Lowest per-leg ceiling, so a shorter-output fallback leg is not exceeded."""
    members = getattr(bound, "chain", None) or (bound,)
    return int(min(ceiling, *(member.spec.max_tokens for member in members)))


def response_text(response: Any) -> str:
    """Plain text of an assistant message, skipping thinking and tool blocks."""
    from cubeloop.providers.base import TextContent

    return "".join(block.text for block in response.content if isinstance(block, TextContent))


def _model_identity(bound: Any, response: Any) -> tuple[str, str]:
    """Provider slug and bare model id of the leg that actually answered.

    A fallback chain's ``spec`` is the primary leg, which is the wrong model
    once a later leg answered. The response carries the leg that ran.
    """
    spec = getattr(bound, "spec", None)
    provider = str(
        getattr(response, "provider_id", None) or getattr(spec, "provider_id", None) or ""
    )
    model_id = str(getattr(response, "model_id", None) or getattr(spec, "id", None) or "")
    return provider, model_id


def _token(usage: Any, name: str) -> int | None:
    value = getattr(usage, name, None) if usage is not None else None
    return int(value) if isinstance(value, int) else None


def _usage_from(
    response: Any, *, operation: str, provider_id: str, model_id: str, metadata: Mapping[str, str]
) -> OneshotUsage:
    usage = getattr(response, "usage", None)
    return OneshotUsage(
        operation=operation,
        model_id=model_id,
        input_tokens=_token(usage, "input_tokens"),
        output_tokens=_token(usage, "output_tokens"),
        metadata=metadata,
        provider_id=provider_id,
        cache_read_tokens=_token(usage, "cache_read_tokens"),
        cache_write_tokens=_token(usage, "cache_write_tokens"),
    )


async def _emit_usage(
    on_usage: Callable[[OneshotUsage], Awaitable[None]] | None,
    usage: OneshotUsage,
) -> None:
    if on_usage is None:
        return
    try:
        await on_usage(usage)
    except Exception:
        logger.warning(
            "oneshot usage callback failed: operation={}", usage.operation, exc_info=True
        )


async def run_oneshot_llm(
    session: AsyncSession,
    org_id: str,
    encryption_backend: EncryptionBackend,
    *,
    load_llm_snapshot: Callable[..., Awaitable[Any]],
    resolve_preset: Callable[..., Any],
    build_chain_model: Callable[..., Any],
    preset: str | None,
    system_prompt: str,
    user_prompt: str,
    max_output_tokens: int,
    operation: str,
    trace_metadata: Mapping[str, str] | None = None,
    tracer: Any | None = None,
    on_usage: Callable[[OneshotUsage], Awaitable[None]] | None = None,
    reasoning_off: bool = False,
) -> str:
    """Run one completion and return its text.

    The three callables come from the caller so a test that patches them on
    the caller's module (title generation) still intercepts the call. ``preset``
    is the task name passed to ``resolve_preset``, or ``None`` for the workspace
    default. A traced call goes through ``tracer.oneshot``; the untraced path
    calls ``bound.generate`` so a multi-model preset keeps its failover legs.
    ``reasoning_off`` is for latency-sensitive callers that must not stall on a
    reasoning model.
    """
    from cubeloop.providers.base import TextContent, UserMessage

    snap = await load_llm_snapshot(session, org_id, encryption_backend)
    resolved = resolve_preset(snap, preset)
    bound = build_chain_model(snap, resolved)
    limit = output_limit(bound, max_output_tokens)
    metadata = dict(trace_metadata or {})
    messages = [UserMessage(content=[TextContent(text=user_prompt)])]

    # The trace session stays open so the call is recorded, but the completion
    # itself goes direct. cubeloop's traced generate() turns a provider error
    # into RuntimeError and drops the response, which would hide a 429. The
    # direct path also honours reasoning_off, which that traced generate() cannot.
    if tracer is not None:
        async with tracer.oneshot(
            model=bound,
            operation=operation,
            metadata=metadata or None,
        ) as trace_session:
            # Skipping the traced generate() also skips what it stashes on the
            # run. The session stamps system/input/output onto the root span
            # from these fields when it closes; without them `cubepi trace`
            # shows a oneshot with blank content.
            trace_run = getattr(trace_session, "_run", None)
            _seed_trace_run(trace_run, system_prompt=system_prompt, messages=messages)
            text, response = await _generate_direct(
                bound,
                messages=messages,
                system_prompt=system_prompt,
                max_output_tokens=limit,
                operation=operation,
                metadata=metadata,
                on_usage=on_usage,
                reasoning_off=reasoning_off,
            )
            if text and trace_run is not None:
                trace_run.output_messages = [response]
            return text

    text, _response = await _generate_direct(
        bound,
        messages=messages,
        system_prompt=system_prompt,
        max_output_tokens=limit,
        operation=operation,
        metadata=metadata,
        on_usage=on_usage,
        reasoning_off=reasoning_off,
    )
    return text


def _seed_trace_run(run: Any, *, system_prompt: str, messages: list[Any]) -> None:
    """Mirror what cubeloop's traced generate() records before the call."""
    if run is None:
        return
    run.transcript = list(messages)
    run.input_messages = list(messages)
    run.system_prompt = system_prompt


async def _generate_direct(
    bound: Any,
    *,
    messages: list[Any],
    system_prompt: str,
    max_output_tokens: int,
    operation: str,
    metadata: Mapping[str, str],
    on_usage: Callable[[OneshotUsage], Awaitable[None]] | None,
    reasoning_off: bool,
) -> tuple[str, Any]:
    """One completion and the provider response. Reasoning can be forced off."""
    from cubeloop.providers.base import ReasoningControl, StreamOptions

    abort = asyncio.Event()
    options = StreamOptions(
        signal=abort,
        reasoning=ReasoningControl(mode="off") if reasoning_off else ReasoningControl(),
    )
    try:
        response = await bound.generate(
            messages=messages,
            system_prompt=system_prompt,
            options=options,
            max_output_tokens=max_output_tokens,
        )
    except BaseException:
        abort.set()
        raise
    if response.error_message is not None:
        logger.warning(
            "oneshot provider error: operation={} status={} error={}",
            operation,
            getattr(response, "status_code", None),
            response.error_message,
        )
        raise OneshotProviderError(response.error_message, response=response)

    provider_id, model_id = _model_identity(bound, response)
    await _emit_usage(
        on_usage,
        _usage_from(
            response,
            operation=operation,
            provider_id=provider_id,
            model_id=model_id,
            metadata=metadata,
        ),
    )
    return response_text(response), response
