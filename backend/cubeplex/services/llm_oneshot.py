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
from typing import Any, cast

from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.credentials.encryption import EncryptionBackend


@dataclass(frozen=True)
class OneshotUsage:
    """What a caller may record. The helper itself writes nothing."""

    operation: str
    model_id: str
    input_tokens: int | None
    output_tokens: int | None
    metadata: Mapping[str, str]


def output_limit(bound: Any, ceiling: int) -> int:
    """Lowest per-leg ceiling, so a shorter-output fallback leg is not exceeded."""
    members = getattr(bound, "chain", None) or (bound,)
    return int(min(ceiling, *(member.spec.max_tokens for member in members)))


def response_text(response: Any) -> str:
    """Plain text of an assistant message, skipping thinking and tool blocks."""
    from cubeloop.providers.base import TextContent

    return "".join(block.text for block in response.content if isinstance(block, TextContent))


def _model_id(bound: Any, response: Any) -> str:
    spec = getattr(bound, "spec", None)
    model_id = getattr(spec, "id", None) or getattr(response, "model", None)
    return str(model_id or "")


def _usage_from(
    response: Any, *, operation: str, model_id: str, metadata: Mapping[str, str]
) -> OneshotUsage:
    usage = getattr(response, "usage", None)
    input_tokens = getattr(usage, "input_tokens", None) if usage is not None else None
    output_tokens = getattr(usage, "output_tokens", None) if usage is not None else None
    return OneshotUsage(
        operation=operation,
        model_id=model_id,
        input_tokens=int(input_tokens) if isinstance(input_tokens, int) else None,
        output_tokens=int(output_tokens) if isinstance(output_tokens, int) else None,
        metadata=metadata,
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

    # Title generation passes reasoning_off. cubeloop's traced generate() builds
    # its own StreamOptions and cannot turn reasoning off, so that caller stays
    # on the direct path. Tracing still wraps the call: the session is what
    # records the span, and the model call is the same one either way.
    if tracer is not None and reasoning_off:
        async with tracer.oneshot(
            model=bound,
            operation=operation,
            metadata=metadata or None,
        ):
            return await _generate_direct(
                bound,
                messages=messages,
                system_prompt=system_prompt,
                max_output_tokens=limit,
                operation=operation,
                metadata=metadata,
                on_usage=on_usage,
                reasoning_off=True,
            )

    if tracer is not None:
        async with tracer.oneshot(
            model=bound,
            operation=operation,
            metadata=metadata or None,
        ) as trace_session:
            text = cast(
                str,
                await trace_session.generate(
                    system=system_prompt,
                    messages=messages,
                    max_output_tokens=limit,
                ),
            )
            # generate() returns text only. cubeloop stashes the provider
            # response on the run when the text is non-empty; that message is
            # what carries usage for billing.
            response = _oneshot_response(trace_session)
            if response is not None:
                await _emit_usage(
                    on_usage,
                    _usage_from(
                        response,
                        operation=operation,
                        model_id=_model_id(bound, response),
                        metadata=metadata,
                    ),
                )
            return text

    return await _generate_direct(
        bound,
        messages=messages,
        system_prompt=system_prompt,
        max_output_tokens=limit,
        operation=operation,
        metadata=metadata,
        on_usage=on_usage,
        reasoning_off=reasoning_off,
    )


def _oneshot_response(trace_session: Any) -> Any:
    """The assistant message cubeloop stashed, or None if the trace hid it."""
    run = getattr(trace_session, "_run", None)
    output = getattr(run, "output_messages", None)
    if not output:
        return None
    return output[-1]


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
) -> str:
    """One completion without a trace session. Reasoning can be forced off."""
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
            "oneshot provider error: operation={} error={}", operation, response.error_message
        )
        raise RuntimeError(response.error_message)

    await _emit_usage(
        on_usage,
        _usage_from(
            response,
            operation=operation,
            model_id=_model_id(bound, response),
            metadata=metadata,
        ),
    )
    return response_text(response)
