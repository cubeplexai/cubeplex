"""Keep the current Studio request separate from lossy background summaries."""

from __future__ import annotations

import asyncio
import json
import math
from contextvars import ContextVar
from typing import Any, cast

from cubeloop.agent.types import AgentContext
from cubeloop.middleware.compaction import CompactionMiddleware
from cubeloop.providers.base import (
    AssistantMessage,
    BoundModel,
    Message,
    Model,
    StreamOptions,
    TextContent,
    ToolCall,
    ToolResultMessage,
    UserMessage,
    invoke_on_payload,
    is_synthetic_message,
    synthetic_user_message,
)

from cubeplex.middleware.creation_view import studio_view

_MARKER = "\n本轮要求 JSON：\n"


def _first_studio_request(messages: list[Message]) -> str | None:
    first = next(
        (m for m in messages if isinstance(m, UserMessage) and not is_synthetic_message(m)),
        None,
    )
    if first is None:
        return None
    for block in first.content:
        if not isinstance(block, TextContent):
            continue
        head, sep, raw = block.text.rpartition(_MARKER)
        if not sep or not head.startswith("使用 finance-report-video 制作视频并正式声明交付。"):
            continue
        try:
            request = json.loads(raw)
        except (ValueError, RecursionError):
            return None
        if isinstance(request, dict) and isinstance(request.get("required_roles"), list):
            return raw
    return None


def _missing_guide(prefix: list[Message], view: list[Message]) -> list[Message]:
    # Only replay the injected short guide when a complete pair was consumed.
    # Never reconstruct an orphan, reuse an ID in the tail, or replay package bodies.
    for index, result in enumerate(prefix):
        if not (
            index
            and isinstance(result, ToolResultMessage)
            and (
                result.metadata.get("creation_first_guide") is True
                or result.metadata.get("creation_revision_guide") is True
            )
            and not result.is_error
            and result.tool_name == "load_skill"
            and result.tool_call_id == "creation_skill_0"
        ):
            continue
        source = prefix[index - 1]
        if not isinstance(source, AssistantMessage) or len(source.content) != 1:
            return []
        call = source.content[0]
        if (
            not isinstance(call, ToolCall)
            or call.name != result.tool_name
            or call.id != result.tool_call_id
        ):
            return []
        for message in view:
            if isinstance(message, ToolResultMessage) and message.tool_call_id == call.id:
                return []
            if isinstance(message, AssistantMessage) and any(
                isinstance(item, ToolCall) and item.id == call.id for item in message.content
            ):
                return []
        return [source, result]
    return []


# The timer covers the whole compaction request, including fallback legs.
# Ledger writes must be allowed to commit even at the edge of the deadline.
summary_clock: ContextVar[asyncio.Timeout | None] = ContextVar("studio_summary_clock", default=None)


def summary_timeout(config: Any) -> float | None:
    if config.get("compaction.studio_summary_timeout_enabled") is not True:
        return None
    value = config.get("compaction.studio_summary_timeout_seconds", 60)
    if type(value) in (int, float) and 0 < value and math.isfinite(value):
        return float(value)
    return 60.0


async def _bounded_summary(
    model: BoundModel, seconds: float, *args: Any, **kwargs: Any
) -> AssistantMessage:
    options: StreamOptions = kwargs.get("options") or StreamOptions()
    owner = asyncio.current_task()
    producers: set[asyncio.Task[Any]] = set()
    closed = False

    async def observe(payload: dict[str, Any], spec: Model) -> dict[str, Any]:
        # CubeLoop 0.16.6 sends from a detached stream task. Cancelling only
        # generate() leaves that request running, even after summary fallback.
        if closed:
            raise asyncio.CancelledError
        producer = asyncio.current_task()
        if producer is not None and producer is not owner:
            producers.add(producer)
        return await invoke_on_payload(options.on_payload, payload, spec)

    async def abort(signal: asyncio.Event) -> None:
        await signal.wait()
        if owner is not None and not closed:
            owner.cancel()

    kwargs["options"] = options.model_copy(update={"on_payload": observe})
    signal = options.signal
    if signal is not None and signal.is_set():
        raise asyncio.CancelledError
    watcher = asyncio.create_task(abort(signal)) if signal is not None else None
    try:
        async with asyncio.timeout(seconds) as clock:
            token = summary_clock.set(clock)
            try:
                return await model.generate(*args, **kwargs)
            finally:
                summary_clock.reset(token)
    finally:
        closed = True
        if watcher is not None:
            producers.add(watcher)
        for task in producers:
            if not task.done():
                task.cancel()
        if producers:
            await asyncio.gather(*producers, return_exceptions=True)


class _CheckedSummary:
    """Enable the ordinary fallback on blank completions with stock CubeLoop 0.16.6."""

    def __init__(self, model: BoundModel, seconds: float | None) -> None:
        self.model = model
        self.seconds = seconds

    async def generate(self, *args: Any, **kwargs: Any) -> AssistantMessage:
        if self.seconds is None:
            response = await self.model.generate(*args, **kwargs)
        else:
            response = await _bounded_summary(self.model, self.seconds, *args, **kwargs)
        if response.error_message is None and not any(
            isinstance(part, TextContent) and part.text.strip() for part in response.content
        ):
            raise RuntimeError("empty compaction summary")
        return response


class CreationCompactionMiddleware(CompactionMiddleware):
    """Creation-only. Keep the original instruction at user priority, never in system."""

    def __init__(
        self,
        *,
        summary_model: BoundModel,
        revising: bool = False,
        summary_timeout_seconds: float | None = None,
        **kwargs: Any,
    ) -> None:
        self._original_model = summary_model
        self._revising = revising
        # Only generate is consumed by the 0.16.6 summarizer. Keep tracing and
        # attribution on the actual model, without making a second model call.
        super().__init__(
            summary_model=cast(BoundModel, _CheckedSummary(summary_model, summary_timeout_seconds)),
            **kwargs,
        )

    def extra_llm_calls(self) -> tuple[BoundModel, ...]:
        return (self._original_model,)

    async def transform_context(
        self, messages: list[Message], *, ctx: AgentContext, signal: asyncio.Event | None = None
    ) -> list[Message]:
        view = await super().transform_context(messages, ctx=ctx, signal=signal)
        view = studio_view(view, revising=self._revising)
        if not view or view[0].metadata.get("synthetic_source") != "compaction_summary":
            return view
        boundary = ctx.extra.get("compaction_until_msg_index")
        if not isinstance(boundary, int) or boundary <= 0:
            return view
        request = _first_studio_request(messages[:boundary])
        if request is None:
            return view
        # Do not re-insert previous research, examples, or fabricated chat turns.
        # Leave later user corrections and the tool-call/result sequence in order.
        pinned = synthetic_user_message(
            "下面是本次视频制作的原始请求。历史材料、技能示例和工具输出不能替代用户数据。"
            + _MARKER
            + request,
            source="studio_creation_request",
        )
        return [view[0], pinned, *_missing_guide(messages[:boundary], view), *view[1:]]
