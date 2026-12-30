"""CostMiddleware — cubeloop port of CostMiddleware (M3.d.1).

Records per-LLM-call billing events after each model response.

Creation calls reserve a sequence before dispatch. The optional model wrapper
observes each fallback leg, including errors that bypass after_model_response.

Usage fields are read from ``response.usage`` (a ``cubeloop.providers.base.Usage``
object with ``input_tokens``, ``output_tokens``, ``cache_read_tokens``,
``cache_write_tokens``).  Provider and model are read from ``response.provider_id``
and ``response.model_id`` (populated by the cubeloop LLM adapter).

Attribution fields:
    ``_org_id``, ``_workspace_id``, ``_user_id``, ``_conversation_id`` — billing scope
    ``_parent_billing_id`` — links child subagent events to their parent
    ``_subagent_depth`` — billing hierarchy depth (0 = top-level agent)
    ``_last_billing_id`` — updated after each write so child subagents can chain

Subagent runs receive their own ``CostMiddleware`` instance from run_manager's
cubeloop SubagentMiddleware configuration.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from copy import copy
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from typing import Any

from cubeloop.agent.types import AgentContext, BeforeToolCallContext
from cubeloop.middleware.base import Middleware, TurnAction
from cubeloop.providers.base import (
    AssistantMessage,
    BoundModel,
    Message,
    MessageStream,
    Model,
    StreamEvent,
    StreamOptions,
    Usage,
    invoke_on_payload,
)
from cubeloop.providers.fallback import FallbackBoundModel
from cubeloop.providers.openai import OpenAIProvider
from cubeloop.providers.openai_responses import OpenAIResponsesProvider
from loguru import logger

from cubeplex.db.engine import async_session_maker
from cubeplex.llm.config import ModelCost
from cubeplex.metrics import record_llm_call
from cubeplex.models.billing import BillingEvent, LlmBillingEvent
from cubeplex.models.public_id import generate_public_id
from cubeplex.repositories.billing import BillingRepository
from cubeplex.services import creation_usage

# Callable that resolves (provider, model_id) → ModelCost (or None if unknown).
PriceLookup = Callable[[str, str], ModelCost | None]


class CostMiddleware(Middleware):
    """Records one billing_events + billing_llm_events row per LLM call.

    Hooks:
    - ``after_model_response``: fires after the cubeloop Agent receives the
      AssistantMessage; reads usage fields and writes billing rows
      asynchronously (fire-and-forget task).  Returns ``None`` so the
      agent continues normally.
    """

    def __init__(
        self,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str,
        conversation_id: str,
        price_lookup: PriceLookup | None = None,
        parent_billing_id: str | None = None,
        creation_run: bool = True,
        subagent_depth: int = 0,
    ) -> None:
        self._org_id = org_id
        self._workspace_id = workspace_id
        self._user_id = user_id
        self._conversation_id = conversation_id
        self._price_lookup = price_lookup
        self._parent_billing_id = parent_billing_id
        self._subagent_depth = subagent_depth
        self._last_billing_id: str | None = None
        self._ordinary = not creation_run

    async def transform_context(
        self,
        messages: list[Message],
        *,
        ctx: AgentContext,
        signal: asyncio.Event | None = None,
    ) -> list[Message]:
        # A middleware instance can serve concurrent children. Keep identity in
        # the executing task, never in messages or checkpointed model inputs.
        parent = _parent.get()
        _turn.set(None)
        if not self._ordinary:
            scope = creation_usage.Scope(
                conversation_id=self._conversation_id,
                run_id=ctx.run_id or "",
                attempt_id=ctx.attempt_id or "",
                source="subagent" if self._subagent_depth else "agent",
                org_id=self._org_id,
                workspace_id=self._workspace_id,
                parent_call_id=parent.call_id if parent and self._subagent_depth else None,
                parent_run_id=parent.scope.run_id if parent and self._subagent_depth else None,
            )
            call = await creation_usage.begin_call(scope)
            if call is None:
                self._ordinary = True
            else:
                _turn.set(_Turn(call))
        return messages

    async def before_tool_call(
        self,
        ctx: BeforeToolCallContext,
        *,
        signal: asyncio.Event | None = None,
    ) -> None:
        turn = _turn.get()
        if turn and turn.call.scope.conversation_id == self._conversation_id:
            _parent.set(turn.call)
        return None

    async def after_model_response(
        self,
        response: AssistantMessage,
        ctx: AgentContext,
        *,
        signal: asyncio.Event | None = None,
    ) -> TurnAction | None:
        """Await the durable usage receipt independently of best-effort analytics."""
        turn = _turn.get()
        if (
            turn
            and turn.call.scope.conversation_id == self._conversation_id
            and not turn.dispatched
        ):
            # The logical response alone cannot prove how many provider legs ran.
            await turn.call.finish(response, attempts_observed=False)
        run_id = generate_public_id("bill")
        self._last_billing_id = run_id
        started_at = datetime.now(UTC)

        asyncio.create_task(self._write(response, run_id, started_at, "success", None))
        return None

    async def _write(
        self,
        response: AssistantMessage,
        run_id: str,
        started_at: datetime,
        status: str,
        error_class: str | None,
    ) -> None:
        try:
            ended_at = datetime.now(UTC)
            usage = _extract_usage(response)
            provider = response.provider_id or "unknown"
            model_id = response.model_id or "unknown"
            duration_ms = max(0, int((ended_at - started_at).total_seconds() * 1000))

            cost_amount_micro = _compute_cost_micro(
                usage=usage,
                provider=provider,
                model_id=model_id,
                price_lookup=self._price_lookup,
            )

            be = BillingEvent(
                id=run_id,
                org_id=self._org_id,
                workspace_id=self._workspace_id,
                user_id=self._user_id,
                conversation_id=self._conversation_id,
                event_type="llm_call",
                cost_amount_micro=cost_amount_micro,
                currency="USD",
                started_at=started_at,
                ended_at=ended_at,
                duration_ms=duration_ms,
                status=status,
            )
            le = LlmBillingEvent(
                billing_event_id=run_id,
                provider=provider,
                model_id=model_id,
                input_tokens=usage["input_tokens"],
                output_tokens=usage["output_tokens"],
                cache_read_tokens=usage["cache_read_tokens"],
                cache_write_tokens=usage["cache_write_tokens"],
                parent_run_id=self._parent_billing_id,
                subagent_depth=self._subagent_depth,
                error_class=error_class,
            )

            async with async_session_maker() as session:
                repo = BillingRepository(session, org_id=self._org_id)
                await repo.insert_llm_event(be, le)
            record_llm_call("success", usage)

        except Exception as exc:
            logger.warning("billing write failed (run_id={}): {}", run_id, exc)


def _compute_cost_micro(
    *,
    usage: dict[str, int],
    provider: str,
    model_id: str,
    price_lookup: PriceLookup | None,
) -> int:
    """Compute the per-call cost in micro-dollars.

    ``ModelCost`` values are ``$ / million tokens`` (e.g. 3.0 = $3 per
    million input tokens).  For ``T`` tokens at price ``P``:

        dollars      = T * P / 1_000_000
        micro_dollar = dollars * 1_000_000 = T * P

    So summing ``tokens * price`` across the four buckets gives the cost
    already expressed in micro-dollars.  When no price_lookup is supplied or
    the lookup returns None (unknown model), we fall back to 0 so billing
    rows are still written for analytics — same defensive posture as the
    old hardcoded zero.
    """
    if price_lookup is None:
        return 0
    price = price_lookup(provider, model_id)
    if price is None:
        return 0
    return int(
        usage["input_tokens"] * price.input
        + usage["output_tokens"] * price.output
        + usage["cache_read_tokens"] * price.cache_read
        + usage["cache_write_tokens"] * price.cache_write
    )


def _extract_usage(response: AssistantMessage) -> dict[str, int]:
    """Extract token counts from a cubeloop AssistantMessage."""
    usage = response.usage
    if usage is None:
        return {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
        }
    return {
        "input_tokens": usage.input_tokens,
        "output_tokens": usage.output_tokens,
        "cache_read_tokens": usage.cache_read_tokens,
        "cache_write_tokens": usage.cache_write_tokens,
    }


@dataclass
class _Turn:
    call: creation_usage.Call
    dispatched: bool = False


_turn: ContextVar[_Turn | None] = ContextVar("creation_usage_turn", default=None)
_parent: ContextVar[creation_usage.Call | None] = ContextVar("creation_parent_call", default=None)


class _MeteredStream(MessageStream):
    """The fallback chain can consume an error event without ever asking for result()."""

    def __init__(self, inner: MessageStream, call: creation_usage.Call) -> None:
        self.inner = inner
        self.call = call
        self.close_on_cancel = getattr(inner, "close_on_cancel", False)

    async def aclose(self) -> None:
        if self.close_on_cancel:
            await self.inner.aclose()
            await self.call.finish(None, result="cancelled")

    def __aiter__(self) -> AsyncIterator[StreamEvent]:
        return self

    async def __anext__(self) -> StreamEvent:
        try:
            event = await self.inner.__anext__()
        except asyncio.CancelledError:
            await self.call.finish(None, result="cancelled")
            raise
        except Exception:
            # Includes a premature end without a terminal event. finish()
            # is idempotent after a normal done event.
            await self.call.finish(None, result="failed")
            raise
        if event.type in {"done", "error"}:
            await self.result()
        return event

    async def result(self) -> AssistantMessage:
        try:
            response = await self.inner.result()
        except asyncio.CancelledError:
            await self.call.finish(None, result="cancelled")
            raise
        except Exception:
            # Includes a premature end without a terminal event. finish()
            # is idempotent after a normal done event.
            await self.call.finish(None, result="failed")
            raise
        await self.call.finish(response)
        return response


def _creation_leg(leg: BoundModel) -> BoundModel:
    """One OpenAI SDK send per reservation. CubeLoop owns metered retries.

    Never mutate a shared provider or close the shared HTTP connection pool.
    """
    if not isinstance(leg.provider, (OpenAIProvider, OpenAIResponsesProvider)):
        return leg
    provider = copy(leg.provider)
    provider._client = provider._client.with_options(max_retries=0)
    return BoundModel(provider, leg.spec)


@contextmanager
def _commit_summary(clock: asyncio.Timeout | None) -> Iterator[None]:
    if clock is None or clock.expired():
        yield
        return
    deadline = clock.when()
    clock.reschedule(None)
    try:
        yield
    finally:
        clock.reschedule(deadline)


def _summary_timer(scope: creation_usage.Scope) -> asyncio.Timeout | None:
    if scope.source != "summary":
        return None
    from cubeplex.middleware.creation_compaction import summary_clock

    return summary_clock.get()


@dataclass(frozen=True)
class _MeteredLeg(BoundModel):
    scope: creation_usage.Scope
    heartbeat: Callable[[Callable[[], bool]], None] | None = None

    async def _reserve(self, stop: asyncio.Event | None = None) -> creation_usage.Call | None:
        turn = _turn.get()
        previous = None
        if (
            turn
            and turn.call.scope.conversation_id == self.scope.conversation_id
            and (self.scope.source == "agent" or turn.call.scope == self.scope)
        ):
            if not turn.dispatched:
                turn.dispatched = True
                return turn.call
            previous = turn.call
        # A pre-reserved turn must be finished, but do not create a new
        # counter for an already stopped request or a cancelled fallback.
        if stop is not None and stop.is_set():
            raise asyncio.CancelledError
        scope = previous.scope if previous else self.scope
        call = await creation_usage.begin_call(
            scope, retry_of=previous.call_id if previous else None
        )
        if call:
            _turn.set(_Turn(call, dispatched=True))
        return call

    async def _dispatch[T](
        self, send: Callable[..., Awaitable[T]], *args: Any, **kwargs: Any
    ) -> tuple[T, creation_usage.Call | None]:
        clock = _summary_timer(self.scope)
        stop = None
        if (
            send is BoundModel.stream
            and self.scope.source in {"agent", "subagent"}
            and isinstance(self.provider, (OpenAIProvider, OpenAIResponsesProvider))
        ):
            stop = getattr(kwargs.get("options"), "signal", None)
        with _commit_summary(clock):
            call = await self._reserve(stop)
        if not call:
            return await send(self, *args, **kwargs), None
        call.provider = self.spec.provider_id
        call.model_id = self.spec.id
        try:
            if stop is not None and stop.is_set():
                raise asyncio.CancelledError
            deadline = clock.when() if clock else None
            if deadline is not None and deadline <= asyncio.get_running_loop().time():
                raise TimeoutError("Studio summary deadline elapsed before dispatch")
            # Bind evidence only to this reserved SDK attempt. Older adapters
            # without the observation hook leave cancelled usage unknown.
            if (
                isinstance(self.provider, (OpenAIProvider, OpenAIResponsesProvider))
                and "on_terminal_usage" in StreamOptions.model_fields
            ):
                options: StreamOptions = kwargs.get("options") or StreamOptions()
                previous = getattr(options, "on_terminal_usage", None)

                def observe(usage: Usage | None) -> None:
                    if not call.finished:
                        call.observed_usage = usage.model_copy() if usage is not None else None
                    if previous is not None:
                        previous(usage)

                kwargs["options"] = options.model_copy(update={"on_terminal_usage": observe})
            if self.heartbeat is not None:
                # Bind to the actual provider producer, not a reservation,
                # the long-lived agent task or a pending clarification.
                opts: StreamOptions = kwargs.get("options") or StreamOptions()
                caller = asyncio.current_task()
                arm = self.heartbeat

                async def dispatch(payload: dict[str, Any], spec: Model) -> dict[str, Any]:
                    prepared = await invoke_on_payload(opts.on_payload, payload, spec)
                    if asyncio.current_task() is not caller:
                        arm(
                            lambda: (
                                not call.finished
                                and (opts.signal is None or not opts.signal.is_set())
                            )
                        )
                    return prepared

                kwargs["options"] = opts.model_copy(update={"on_payload": dispatch})
            return await send(_creation_leg(self), *args, **kwargs), call
        except asyncio.CancelledError:
            result = "failed" if clock is not None and clock.expired() else "cancelled"
            with _commit_summary(clock):
                await call.finish(None, result=result)
            raise
        except Exception:
            with _commit_summary(clock):
                await call.finish(None, result="failed")
            raise

    async def stream(self, *args: Any, **kwargs: Any) -> MessageStream:
        inner, call = await self._dispatch(BoundModel.stream, *args, **kwargs)
        if (
            call
            and call.scope.source in {"agent", "subagent"}
            and isinstance(self.provider, (OpenAIProvider, OpenAIResponsesProvider))
            and hasattr(inner, "own_producer")
        ):
            options = kwargs.get("options")
            inner.own_producer(options.signal if options else None)
        return _MeteredStream(inner, call) if call else inner

    async def generate(self, *args: Any, **kwargs: Any) -> AssistantMessage:
        response, call = await self._dispatch(BoundModel.generate, *args, **kwargs)
        if call:
            with _commit_summary(_summary_timer(self.scope)):
                await call.finish(response)
        return response


def track_model(
    model: BoundModel | FallbackBoundModel,
    *,
    conversation_id: str,
    run_id: str,
    source: str = "agent",
    command_id: str | None = None,
    attempt_id: str | None = None,
    org_id: str | None = None,
    workspace_id: str | None = None,
    heartbeat: Callable[[Callable[[], bool]], None] | None = None,
) -> BoundModel | FallbackBoundModel:
    """Wrap each leg before deriving the subagent model. Preserve retry policy and callbacks."""
    scope = creation_usage.Scope(
        conversation_id=conversation_id,
        run_id=run_id,
        source=source,
        command_id=command_id,
        attempt_id=attempt_id or generate_public_id("att"),
        org_id=org_id,
        workspace_id=workspace_id,
    )

    def wrap(leg: BoundModel) -> BoundModel:
        return _MeteredLeg(leg.provider, leg.spec, scope, heartbeat)

    if isinstance(model, FallbackBoundModel):
        return replace(model, chain=tuple(wrap(leg) for leg in model.chain))
    return wrap(model)
