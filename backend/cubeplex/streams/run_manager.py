"""Background run orchestration decoupled from HTTP connections."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from functools import partial
from typing import TYPE_CHECKING, Any, ClassVar, Literal, TypedDict

from cubeloop.providers.base import ReasoningControl
from cubeloop.providers.fallback import FallbackBoundModel
from fastapi import FastAPI
from loguru import logger
from redis.asyncio import Redis
from uuid_utils import uuid7

from cubeplex.agents.schemas import (
    AgentEvent,
    BackgroundTaskNotice,
    DoneEvent,
    ErrorEvent,
    FailoverEvent,
    RetryEvent,
    StatusEvent,
)
from cubeplex.errors import ErrorCode, classify_exception, english_fallback
from cubeplex.metrics import (
    AGENT_HITL_PAUSES,
    AGENT_RUN_ATTEMPT_DURATION,
    AGENT_RUN_ATTEMPTS_ACTIVE,
    AGENT_RUN_ATTEMPTS_STARTED,
    AGENT_RUNS_FINISHED,
    run_trigger_label,
)
from cubeplex.services.creation_project import creation_mode, project_for_run, run_sandbox
from cubeplex.services.usage import apply_last_llm_usage
from cubeplex.streams.execution_adapter import (
    HOST_EVENT_ENQUEUE_TIMEOUT_SECONDS,
    HOST_EVENT_QUEUE_CAPACITY,
    SESSION_EVENT_CAPACITY,
    CubeloopAgentRunError,
    ensure_event_fits,
)
from cubeplex.streams.run_events import (
    RunClaimLost,
    RunMeta,
    append_run_event,
    clear_active_run,
    clear_conversation_last_error,
    completed_run_claim_matches,
    create_run,
    expire_run_data,
    get_active_run,
    get_run_meta,
    is_stale_meta,
    mark_run_stale,
    run_claim_matches,
    set_conversation_last_error,
    touch_run_heartbeat,
    update_run_meta,
)
from cubeplex.utils.time import utc_isoformat

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from cubeplex.models.conversation_execution import ConversationExecutionAdmission
    from cubeplex.sandbox.lazy import LazySandbox
    from cubeplex.services.conversation_execution import RunExecutionBinding
    from cubeplex.skills.service import SkillCatalogService
    from cubeplex.streams.steering_delivery import SteeringRunScope


class _ClaimTokenKwargs(TypedDict, total=False):
    claim_token: str


class _RunMetaClaimKwargs(_ClaimTokenKwargs, total=False):
    conversation_id: str


@dataclass(slots=True)
class RunContext:
    """Scoped context required to execute a run."""

    user_id: str
    org_id: str
    workspace_id: str
    conversation_id: str
    trigger: str = "interactive"
    topic_id: str | None = None
    topic_title: str | None = None
    is_group_chat: bool = False
    sender_display_name: str | None = None
    sandbox_mode: str | None = None
    topic_creator_user_id: str | None = None
    # The conversation creator — owns the underlying PVC for standalone
    # group chats, so non-creator participants don't accidentally drive a
    # row keyed under the wrong user_id.
    conversation_creator_user_id: str | None = None
    execution: RunExecutionBinding | None = None
    execution_ownership_lost: bool = False
    execution_finalization_acquired: bool = False
    execution_target_type: Literal["cloud_sandbox", "desktop_device"] | None = None
    execution_device_id: str | None = None


def _registration_was_replaced(
    *,
    current_agent: Any,
    originating_agent: Any,
    ownership_lost: bool = False,
) -> bool:
    if ownership_lost:
        return True
    return (
        originating_agent is not None
        and current_agent is not None
        and current_agent is not originating_agent
    )


def _message_for_run_exception(
    exc: BaseException,
    code: ErrorCode,
    params: dict[str, Any],
) -> str:
    if isinstance(exc, CubeloopAgentRunError):
        return str(exc)
    return english_fallback(code, params)


_TOOL_ARGS_PREVIEW_LIMIT = 200


def _preview_tool_args(args: object, *, limit: int = _TOOL_ARGS_PREVIEW_LIMIT) -> str:
    """Compact tool-arg preview for debug logs (never the full payload)."""
    if isinstance(args, str):
        text = args
    else:
        try:
            text = json.dumps(args, ensure_ascii=False, default=str)
        except TypeError:
            text = str(args)
    if len(text) <= limit:
        return text
    return text[: limit - 1] + "…"


def _log_tool_start(run_id: str, evt: object) -> None:
    """Debug-log every tool body start so a hung execute is greppable."""
    from cubeloop.agent.types import ToolExecutionStartEvent

    if not isinstance(evt, ToolExecutionStartEvent):
        return
    logger.debug(
        "tool start run_id={} tool={} call_id={} args={}",
        run_id,
        evt.tool_name,
        evt.tool_call_id,
        _preview_tool_args(evt.args),
    )


_TOOL_HEARTBEAT_INTERVAL_SECONDS = 30.0


def _model_heartbeat(
    redis: Redis,
    *,
    ctx: RunContext,
    prefix: str,
    run_id: str,
    ttl_seconds: int,
) -> Callable[[Callable[[], bool]], None] | None:
    """Bind silent renewals to this execution, never to a run ID alone."""
    from cubeplex.config import config

    execution = ctx.execution
    if execution is None or not execution.attempt_id:
        return None
    token = execution.attempt_id
    threshold = max(1, int(config.get("lifecycle.stale_run_threshold_seconds", 180)))
    interval = min(_TOOL_HEARTBEAT_INTERVAL_SECONDS, threshold / 3, max(1, ttl_seconds) / 3)

    def arm(active: Callable[[], bool]) -> None:
        owner = asyncio.current_task()
        if owner is None:
            return

        async def pulse() -> None:
            while (
                not owner.done()
                and not owner.cancelling()
                and active()
                and not ctx.execution_ownership_lost
                and not ctx.execution_finalization_acquired
                and ctx.execution is execution
                and execution.attempt_id == token
            ):
                try:
                    async with asyncio.timeout(min(interval, 5.0)):
                        await touch_run_heartbeat(
                            redis,
                            prefix=prefix,
                            run_id=run_id,
                            conversation_id=ctx.conversation_id,
                            ttl_seconds=ttl_seconds,
                            claim_token=token,
                            running_only=True,
                        )
                except RunClaimLost:
                    # A new owner or a paused/terminal run must not be renewed.
                    return
                except Exception:
                    logger.warning("Studio model heartbeat unavailable for {}", run_id)
                await asyncio.sleep(interval)

        worker = asyncio.create_task(pulse(), name="studio-model-heartbeat")
        owner.add_done_callback(lambda _: worker.cancel())

    return arm


class _InFlightToolHeartbeat:
    """Bump ``last_event_at`` while any tool body is running.

    Tool start/end events do not always become SSE, so a 120–600s execute
    would otherwise look stale on refresh.
    """

    def __init__(
        self,
        redis: Redis,
        *,
        prefix: str,
        run_id: str,
        conversation_id: str,
        ttl_seconds: int,
        interval_seconds: float = _TOOL_HEARTBEAT_INTERVAL_SECONDS,
        claim_token: str | None = None,
    ) -> None:
        self._redis = redis
        self._prefix = prefix
        self._run_id = run_id
        self._conversation_id = conversation_id
        self._ttl_seconds = ttl_seconds
        self._interval_seconds = interval_seconds
        self._claim_token = claim_token
        self._in_flight = 0
        self._task: asyncio.Task[None] | None = None

    def observe(self, evt: object) -> None:
        from cubeloop.agent.types import ToolExecutionEndEvent, ToolExecutionStartEvent

        if isinstance(evt, ToolExecutionStartEvent):
            self._in_flight += 1
            if self._task is None or self._task.done():
                self._task = asyncio.create_task(self._loop())
        elif isinstance(evt, ToolExecutionEndEvent):
            self._in_flight = max(0, self._in_flight - 1)
            if self._in_flight == 0:
                self.stop()

    def stop(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
        self._task = None

    async def _loop(self) -> None:
        try:
            while True:
                await asyncio.sleep(self._interval_seconds)
                try:
                    await touch_run_heartbeat(
                        self._redis,
                        prefix=self._prefix,
                        run_id=self._run_id,
                        conversation_id=self._conversation_id,
                        ttl_seconds=self._ttl_seconds,
                        claim_token=self._claim_token,
                    )
                except Exception:
                    logger.exception("run heartbeat failed for {}", self._run_id)
        except asyncio.CancelledError:
            return


def _ns_to_agent_id(ns: tuple[Any, ...]) -> str | None:
    if not ns:
        return None
    return ":".join(str(part) for part in ns)


async def _mark_sandbox_notice_delivered(command_id: str) -> None:
    """Mark a sandbox command notice delivered after it is checkpointed."""
    try:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.repositories.sandbox_command import mark_notice_delivered

        async with async_session_maker() as session:
            await mark_notice_delivered(session, command_id)
    except Exception:
        logger.exception("failed to mark sandbox notice {} delivered", command_id)


async def _mark_sandbox_wake_delivered(wake_id: str) -> None:
    """Mark a durable sandbox wake delivered after its message is checkpointed."""
    try:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.repositories.sandbox_command import mark_wake_delivered

        async with async_session_maker() as session:
            await mark_wake_delivered(session, wake_id)
    except Exception:
        logger.exception("failed to mark sandbox wake {} delivered", wake_id)


def _make_failover_publisher(
    run_id: str,
    publish: Callable[[str, dict[str, Any]], Awaitable[None]],
) -> Callable[[Any, Any, BaseException | str], Awaitable[None]]:
    """Build an on_failover callback that publishes a model_failover SSE event.

    The publish callable receives (run_id, data_payload) — the data dict
    that will populate FailoverEvent.data. FailoverEvent.type itself is
    fixed; the caller wraps `data` into the event.
    """

    async def _on_failover(failed: Any, next_bound: Any, error: BaseException | str) -> None:
        await publish(
            run_id,
            {
                "failed_ref": f"{failed.spec.provider_id}/{failed.spec.id}",
                "next_ref": (
                    f"{next_bound.spec.provider_id}/{next_bound.spec.id}"
                    if next_bound is not None
                    else None
                ),
                "reason": str(error)[:256],
            },
        )

    return _on_failover


def _make_retry_publisher(
    run_id: str,
    publish: Callable[[str, dict[str, Any]], Awaitable[None]],
) -> Callable[[Any, BaseException, int, float], Awaitable[None]]:
    """Build an on_retry callback that publishes a model_retry SSE event.

    cubeloop calls this before sleeping on a same-model retry
    (RateLimited / ProviderUnavailable). The publish callable receives
    (run_id, data_payload) — the data dict that will populate RetryEvent.data.
    """

    async def _on_retry(failed: Any, error: BaseException, attempt: int, wait_s: float) -> None:
        await publish(
            run_id,
            {
                "model_ref": f"{failed.spec.provider_id}/{failed.spec.id}",
                "reason": str(error)[:256],
                "attempt": attempt,
                "wait_s": wait_s,
            },
        )

    return _on_retry


def _subagent_model_for(this_run_model: Any) -> Any:
    """Strip ``on_failover`` / ``on_retry`` so subagent hops don't emit
    ``model_failover`` / ``model_retry`` SSE events misattributed to the
    main agent (Fix-6).

    Subagent failovers still occur transparently at the chain level — only the
    SSE notification is suppressed. ``FallbackBoundModel`` is a frozen
    dataclass; use :func:`dataclasses.replace`. Plain ``BoundModel`` has no
    ``on_failover`` field, so pass through unchanged.
    """
    if isinstance(this_run_model, FallbackBoundModel):
        return replace(this_run_model, on_failover=None, on_retry=None)
    return this_run_model


def _subagent_shared_tools(tools: list[Any]) -> list[Any]:
    """Tools shared into subagents. show_widget is top-level only (v1).

    Annotated ``list[Any]`` to match this module's convention (it builds tools
    via lazy imports inside functions and does not import ``AgentTool`` at module
    level). The helper only reads ``t.name``.
    """
    return [t for t in tools if t.name != "show_widget"]


def _backfill_tool_call_delta_identity(
    evt_dict: dict[str, Any],
    delta_context: dict[tuple[str | None, int], dict[str, Any]],
) -> dict[str, Any]:
    if evt_dict.get("type") != "tool_call_delta":
        return evt_dict

    data = evt_dict.get("data")
    if not isinstance(data, dict):
        return evt_dict

    index = data.get("index")
    if not isinstance(index, int):
        return evt_dict

    key = (evt_dict.get("agent_id"), index)
    cached = delta_context.get(key, {})
    normalized_data = dict(data)

    if normalized_data.get("tool_call_id") is None and cached.get("tool_call_id") is not None:
        normalized_data["tool_call_id"] = cached["tool_call_id"]
    if normalized_data.get("name") is None and cached.get("name") is not None:
        normalized_data["name"] = cached["name"]

    delta_context[key] = {
        "tool_call_id": normalized_data.get("tool_call_id"),
        "name": normalized_data.get("name"),
    }
    return {**evt_dict, "data": normalized_data}


def _dicts_to_sse_events(
    event_dicts: list[dict[str, Any]],
    delta_context: dict[tuple[str | None, int], dict[str, Any]] | None = None,
) -> list[AgentEvent]:
    from cubeplex.agents.schemas import (
        ArtifactEvent,
        CitationEvent,
        PresentedFileEvent,
        ReasoningEvent,
        TextDeltaEvent,
        ToolCallDeltaEvent,
        ToolCallEvent,
        ToolResultEvent,
        UsageEvent,
    )

    events: list[AgentEvent] = []
    for evt_dict in event_dicts:
        if delta_context is not None:
            evt_dict = _backfill_tool_call_delta_identity(evt_dict, delta_context)
        evt_type = evt_dict.get("type")
        if evt_type == "reasoning":
            events.append(
                ReasoningEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "tool_call":
            events.append(
                ToolCallEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "tool_result":
            events.append(
                ToolResultEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "text_delta":
            events.append(
                TextDeltaEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "tool_call_delta":
            events.append(
                ToolCallDeltaEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "artifact":
            events.append(
                ArtifactEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "presented_file":
            events.append(
                PresentedFileEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "citation":
            events.append(
                CitationEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
        elif evt_type == "usage":
            events.append(
                UsageEvent(
                    timestamp=evt_dict["timestamp"],
                    data=evt_dict["data"],
                    agent_id=evt_dict.get("agent_id"),
                    agent_name=evt_dict.get("agent_name"),
                )
            )
    return events


async def _drain_subagent_citation_queue(
    queue: asyncio.Queue[tuple[str, Any, Any] | None],
    publish: Any,
    *,
    actor_user_id: str | None = None,
    actor_display_name: str | None = None,
) -> None:
    """Drain (kind, agent_id, payload) tuples and publish typed AgentEvents.

    This is the host-owned queue used by subagent and citation middleware:

    - ``("subagent", agent_id, sse_dict)`` — already-translated cubeloop SSE
      dict produced by ``convert_agent_event_to_sse``. We retranslate via
      :func:`cubeloop_dict_to_agent_event` and stamp the originating subagent
      ``agent_id`` so the frontend's per-agent stream buckets work.
    - ``("citation", agent_id, citation_payload)`` — wrapped into a
      :class:`CitationEvent`.

    Unknown kinds and unmappable subagent dicts are silently dropped.
    Exits on the ``None`` sentinel.

    Background: when the langgraph dispatch branch was removed in M6.6,
    the only consumer of this queue went with it; subagent live events
    accumulated and were discarded at run end. This drainer restores live
    delivery so the frontend doesn't have to wait for a page reload to
    see what a subagent did.
    """
    while True:
        item = await queue.get()
        if item is None:
            return
        try:
            kind, agent_id, payload = item
        except (TypeError, ValueError):
            logger.warning("subagent/citation queue produced malformed item: {!r}", item)
            continue

        timestamp = datetime.now(UTC).isoformat()
        sse_event: AgentEvent | None = None
        if kind == "subagent":
            sse_event = cubeloop_dict_to_agent_event(
                payload,
                timestamp,
                actor_user_id=actor_user_id,
                actor_display_name=actor_display_name,
            )
            if sse_event is not None and agent_id is not None:
                sse_event.agent_id = agent_id
        elif kind == "citation":
            from cubeplex.agents.schemas import CitationEvent

            sse_event = CitationEvent(timestamp=timestamp, data=payload, agent_id=agent_id)
        else:
            continue

        if sse_event is None:
            continue
        await publish(sse_event, agent_id)


async def _finish_subagent_citation_queue(
    queue: asyncio.Queue[tuple[str, Any, Any] | None],
    drainer: asyncio.Task[None],
) -> None:
    """Close and drain the bounded auxiliary event queue within finite deadlines."""
    try:
        await asyncio.wait_for(
            queue.put(None),
            timeout=HOST_EVENT_ENQUEUE_TIMEOUT_SECONDS,
        )
        await asyncio.wait_for(
            drainer,
            timeout=HOST_EVENT_ENQUEUE_TIMEOUT_SECONDS,
        )
    except BaseException:
        if not drainer.done():
            drainer.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await drainer
        raise


def cubeloop_dict_to_agent_event(
    d: dict[str, Any],
    timestamp: str,
    *,
    actor_user_id: str | None = None,
    actor_display_name: str | None = None,
) -> AgentEvent | None:
    """Translate a single SSE dict produced by ``convert_agent_event_to_sse``
    into a typed cubeplex ``AgentEvent``.

    Returns ``None`` for dicts that should be silently dropped at this layer
    (done — the caller emits done with usage data; unknown types).
    """
    from cubeplex.agents.schemas import (
        ArtifactEvent,
        AskUserRequestEvent,
        AskUserResolvedEvent,
        ErrorEvent,
        InjectedMessageEvent,
        NestedToolCallEvent,
        PresentedFileEvent,
        ReasoningEvent,
        SandboxConfirmRequestEvent,
        SandboxConfirmResolvedEvent,
        TextDeltaEvent,
        ToolCallDeltaEvent,
        ToolCallEvent,
        ToolResultEvent,
        UsageEvent,
    )

    t = d.get("type")
    if t == "injected_message":
        injected_data: dict[str, Any] = {
            "content": d.get("content", ""),
            "steer_id": d.get("steer_id", ""),
        }
        if d.get("source") == "background_task":
            injected_data["source"] = "background_task"
            notice_id = d.get("notice_id")
            if isinstance(notice_id, str) and notice_id:
                injected_data["notice_id"] = notice_id
            generation = d.get("execution_generation")
            if isinstance(generation, int):
                injected_data["execution_generation"] = generation
        if d.get("sender_user_id") and d.get("sender_display_name"):
            injected_data["sender_user_id"] = d["sender_user_id"]
            injected_data["sender_display_name"] = d["sender_display_name"]
        return InjectedMessageEvent(timestamp=timestamp, data=injected_data)
    if t == "text_delta":
        return TextDeltaEvent(
            timestamp=timestamp,
            data={"content": d.get("delta", ""), "usage": {}},
        )
    if t == "reasoning":
        return ReasoningEvent(
            timestamp=timestamp,
            data={"content": d.get("delta", "")},
        )
    if t == "tool_call_delta":
        return ToolCallDeltaEvent(
            timestamp=timestamp,
            data={
                "tool_call_id": d.get("id"),
                "name": d.get("name"),
                "args_delta": d.get("delta", ""),
                "index": d.get("index"),
            },
        )
    if t == "tool_call":
        return ToolCallEvent(
            timestamp=timestamp,
            data={
                "tool_call_id": d.get("id", ""),
                "name": d.get("name", ""),
                "arguments": d.get("arguments", ""),
            },
        )
    if t == "tool_result":
        # ``convert_agent_event_to_sse`` extracts a string from cubeloop's
        # ``AgentToolResult`` before the dict reaches this translator; the
        # ``str()`` here is defensive against unexpected producers and is
        # a no-op for the expected string case. ``details`` carries
        # middleware-attached payloads such as ``subagent_events`` so the
        # live SSE shape matches the post-reload one.
        return ToolResultEvent(
            timestamp=timestamp,
            data={
                "tool_call_id": d.get("tool_call_id", ""),
                "name": d.get("name", ""),
                "content": str(d.get("result", "")),
                "is_error": d.get("is_error", False),
                "details": d.get("details"),
            },
        )
    if t == "nested_tool_call":
        return NestedToolCallEvent(
            timestamp=timestamp,
            data={
                "parent_tool_call_id": d.get("parent_tool_call_id", ""),
                "kind": d.get("kind", ""),
                "name": d.get("name", ""),
                "phase": d.get("phase", ""),
                "step_id": d.get("step_id", ""),
                "summary": d.get("summary", ""),
            },
        )
    if t == "artifact":
        return ArtifactEvent(
            timestamp=timestamp,
            data={
                "action": d.get("action", "created"),
                "artifact": d.get("artifact", {}),
            },
        )
    if t == "presented_file":
        presented = d.get("presented_file") or {}
        if not isinstance(presented, dict) or not presented.get("id"):
            return None
        return PresentedFileEvent(
            timestamp=timestamp,
            data={"presented_file": presented},
        )
    if t == "sandbox_confirm_request":
        args = d.get("args") or {}
        details = d.get("details") or {}
        sbx_data: dict[str, Any] = {
            "question_id": d.get("question_id", ""),
            "tool_call_id": d.get("tool_call_id", ""),
            "command": args.get("command", ""),
            "matched_pattern": details.get("matched_pattern"),
            "timeout_seconds": d.get("timeout_seconds"),
        }
        if actor_user_id is not None:
            sbx_data["actor_user_id"] = actor_user_id
        if actor_display_name is not None:
            sbx_data["actor_display_name"] = actor_display_name
        return SandboxConfirmRequestEvent(
            timestamp=timestamp,
            data=sbx_data,
        )
    if t == "sandbox_confirm_resolved":
        return SandboxConfirmResolvedEvent(
            timestamp=timestamp,
            data={
                "question_id": d.get("question_id", ""),
                "decision": d.get("decision"),
                "cancelled": d.get("cancelled", False),
                "timed_out": d.get("timed_out", False),
                "reason": d.get("reason"),
            },
        )
    if t == "ask_user_request":
        ask_data: dict[str, Any] = {
            "question_id": d.get("question_id", ""),
            "questions": d.get("questions", []),
            "timeout_seconds": d.get("timeout_seconds"),
        }
        if actor_user_id is not None:
            ask_data["actor_user_id"] = actor_user_id
        if actor_display_name is not None:
            ask_data["actor_display_name"] = actor_display_name
        return AskUserRequestEvent(
            timestamp=timestamp,
            data=ask_data,
        )
    if t == "ask_user_resolved":
        return AskUserResolvedEvent(
            timestamp=timestamp,
            data={
                "question_id": d.get("question_id", ""),
                "answers": d.get("answers"),
                "cancelled": d.get("cancelled", False),
                "timed_out": d.get("timed_out", False),
            },
        )
    if t == "usage":
        return UsageEvent(
            timestamp=timestamp,
            data={
                "input_tokens": d.get("input_tokens", 0),
                "output_tokens": d.get("output_tokens", 0),
                "cache_read_tokens": d.get("cache_read_tokens", 0),
                "cache_write_tokens": d.get("cache_write_tokens", 0),
            },
        )
    if t == "error":
        err_msg = d.get("error") or "unknown agent error"
        return ErrorEvent(
            timestamp=timestamp,
            data={
                "error_code": "run_error",
                "message": err_msg,
                "details": err_msg,
            },
        )
    return None


async def _hydrate_attachments_into_sandbox(
    *,
    org_id: str,
    workspace_id: str,
    conversation_id: str,
    attachment_ids: list[str],
    sandbox: Any,
    include_images: bool = False,
) -> None:
    """Materialize attachment objects from ObjectStore onto the sandbox FS.

    AttachmentService stamps every row with a promised path
    (``/workspace/uploads/<conv>/<atch>/<filename>``) and the system prompt
    tells the LLM to ``read`` that path — but the bytes live in
    ObjectStore until something stages them in. This function is the
    something. Idempotent (the hydrator checks for an existing file first).
    Failures are logged and swallowed: the agent will see "file not found"
    and surface it to the user, which is better than aborting the run.
    """
    if not attachment_ids or sandbox is None:
        return

    from cubeplex.agents.hydrator import AttachmentHydrator
    from cubeplex.db.engine import async_session_maker
    from cubeplex.objectstore import get_objectstore_client
    from cubeplex.repositories import AttachmentRepository

    try:
        async with async_session_maker() as session:
            repo = AttachmentRepository(
                session,
                org_id=org_id,
                workspace_id=workspace_id,
            )
            hydrator = AttachmentHydrator(
                repo=repo,
                sandbox=sandbox,
                objectstore=get_objectstore_client(),
            )
            if include_images:
                await hydrator.hydrate(
                    conversation_id=conversation_id,
                    file_ids=attachment_ids,
                    include_images=True,
                )
            else:
                await hydrator.hydrate(
                    conversation_id=conversation_id,
                    file_ids=attachment_ids,
                )
    except Exception as exc:  # noqa: BLE001 — non-fatal by design
        logger.warning("Failed to hydrate attachments into sandbox: {}", exc)


async def _stage_run_attachments(
    *,
    org_id: str,
    workspace_id: str,
    conversation_id: str,
    attachment_ids: list[str],
    sandbox: Any,
) -> None:
    """Stage run attachments into the sandbox, deferring images on cold LazySandbox."""
    if not attachment_ids or sandbox is None:
        return

    from cubeplex.sandbox.lazy import LazySandbox as _LazySandbox

    if getattr(sandbox, "provider_name", None) == "desktop_bridge":
        # Desktop Local Bridge targets user-authorized local folders; do not
        # eagerly stage cloud /workspace/uploads paths outside authorizedRoots.
        return

    if isinstance(sandbox, _LazySandbox) and not sandbox.initialized:

        async def _lazy_hydrate_images(raw_sandbox: Any) -> None:
            await _hydrate_attachments_into_sandbox(
                org_id=org_id,
                workspace_id=workspace_id,
                conversation_id=conversation_id,
                attachment_ids=attachment_ids,
                sandbox=raw_sandbox,
                include_images=True,
            )

        sandbox.set_attachment_hydrator(_lazy_hydrate_images)
        await _hydrate_attachments_into_sandbox(
            org_id=org_id,
            workspace_id=workspace_id,
            conversation_id=conversation_id,
            attachment_ids=attachment_ids,
            sandbox=sandbox,
        )
    else:
        await _hydrate_attachments_into_sandbox(
            org_id=org_id,
            workspace_id=workspace_id,
            conversation_id=conversation_id,
            attachment_ids=attachment_ids,
            sandbox=sandbox,
            include_images=True,
        )


async def _build_attachment_content_blocks(
    *,
    org_id: str,
    workspace_id: str,
    conversation_id: str,
    attachment_ids: list[str],
    sandbox_available: bool = True,
) -> list[dict[str, Any]]:
    """Return file_attachment content blocks for the given file_ids.

    Reads metadata via a short-lived session. Rows are expected to exist
    (validated at the API layer); missing rows are silently skipped here
    since hydration would have already failed for them.

    When ``sandbox_available`` is False, document/other attachments are
    dropped: their hint tells the model to ``read`` a sandbox path,
    but ``read`` is only registered when SandboxMiddleware loads, and
    hydration could not have placed bytes there either. Image attachments
    are kept because ``view_images`` reads bytes from ObjectStore directly
    and is registered regardless of sandbox availability.
    """
    if not attachment_ids:
        return []

    from cubeplex.db.engine import async_session_maker
    from cubeplex.repositories import AttachmentRepository

    async with async_session_maker() as session:
        repo = AttachmentRepository(
            session,
            org_id=org_id,
            workspace_id=workspace_id,
        )
        blocks: list[dict[str, Any]] = []
        for fid in attachment_ids:
            row = await repo.get_in_conversation(
                conversation_id=conversation_id,
                attachment_id=fid,
            )
            if row is None:
                continue
            if not sandbox_available and row.kind != "image":
                logger.warning(
                    "Skipping non-image attachment {} ({}) — sandbox unavailable, "
                    "read tool is not registered",
                    row.id,
                    row.kind,
                )
                continue
            blocks.append(
                {
                    "type": "file_attachment",
                    "file_id": row.id,
                    "kind": row.kind,
                    "filename": row.filename,
                    "sandbox_path": row.sandbox_path,
                    "size_bytes": row.size_bytes,
                    "width": row.width,
                    "height": row.height,
                }
            )
        return blocks


async def _record_user_stop_marker(conversation_id: str, run_id: str) -> None:
    """Best-effort transcript marker. A failure must not fail the stop."""
    from cubeplex.streams.user_stop import mark_user_stopped_run

    try:
        await mark_user_stopped_run(conversation_id, run_id)
    except Exception:
        logger.opt(exception=True).warning(
            "user-stop marker failed conversation={} run={}",
            conversation_id,
            run_id,
        )


async def _repair_dangling_tool_calls(
    conversation_id: str, *, expected_run_id: str | None = None
) -> None:
    """Backfill synthetic tool_results for tool_calls a cancel left unanswered.

    Mirrors cubeloop's own cancel cleanup as a fallback. Loads the checkpointed
    thread, finds tool_calls in the last assistant message that have no
    ToolResultMessage, and appends a synthetic error result for each so the
    next provider call sees a structurally valid history.
    """
    from cubeloop.providers.base import (
        AssistantMessage,
        TextContent,
        ToolCall,
        ToolResultMessage,
    )

    from cubeplex.agents.checkpointer import shared_checkpointer

    async with shared_checkpointer() as cp:
        data = await cp.load(conversation_id)
        if data is None or not data.messages:
            return

        last_idx = -1
        for i in range(len(data.messages) - 1, -1, -1):
            if isinstance(data.messages[i], AssistantMessage):
                last_idx = i
                break
        if last_idx == -1:
            return
        last_assistant = data.messages[last_idx]
        assert isinstance(last_assistant, AssistantMessage)
        if expected_run_id is not None and last_assistant.run_id != expected_run_id:
            return

        # Only this turn's results count as answered — tool_call ids are not
        # globally unique, so scanning all history could treat a reused id
        # from an earlier turn as answered and skip the needed backfill.
        answered = {
            m.tool_call_id
            for m in data.messages[last_idx + 1 :]
            if isinstance(m, ToolResultMessage)
        }
        synthetic: list[Any] = [
            ToolResultMessage(
                tool_call_id=block.id,
                tool_name=block.name,
                content=[TextContent(text="[Tool execution cancelled by user]")],
                is_error=True,
                timestamp=datetime.now(UTC).timestamp(),
            )
            for block in last_assistant.content
            if isinstance(block, ToolCall) and block.id not in answered
        ]
        if synthetic:
            await cp.append(conversation_id, synthetic)


async def _emit_synthetic_resolved(
    publish_stream_event: Any,
    pending: Any,
    answered_question_id: str,
) -> None:
    """Emit a typed *_resolved event for a pending that was cleared by
    the dangling-cleanup branch (org policy changed between pause and
    respond, so middleware short-circuited the resumed tool call).

    Uses the SAME typed events + publish_stream_event(event, agent_key)
    signature the live HITL resolve path uses — so the frontend sees an
    identical event shape and the same applyStreamEvent branch fires.

    See spec §6 "Dangling pending cleanup".
    """
    from cubeplex.agents.schemas import (
        AskUserResolvedEvent,
        SandboxConfirmResolvedEvent,
    )

    event: AgentEvent
    timestamp = datetime.now(UTC).isoformat()
    kind = pending.payload.kind  # "approve" | "ask" | "confirm"
    if kind == "approve":
        event = SandboxConfirmResolvedEvent(
            timestamp=timestamp,
            data={
                "question_id": answered_question_id,
                "tool_call_id": pending.payload.tool_call_id,
                "decision": "policy_overridden",
                "cancelled": False,
                "timed_out": False,
                "reason": "org sandbox policy changed during pause",
            },
        )
    elif kind == "ask":
        # AskUserResolvedEvent.data is {question_id, answers, cancelled,
        # timed_out} — no 'outcome' field. Encode policy-override as
        # cancelled=True + reason='policy_overridden' so the existing
        # frontend applyStreamEvent ask_user_resolved branch fires and
        # the card is removed.
        event = AskUserResolvedEvent(
            timestamp=timestamp,
            data={
                "question_id": answered_question_id,
                "answers": None,
                "cancelled": True,
                "timed_out": False,
                "reason": "policy_overridden",
            },
        )
    else:
        # ConfirmRequest (kind='confirm') is unused by cubeplex today. If a
        # future caller introduces it, fail loud rather than silently leave
        # the frontend with a stuck card.
        raise ValueError(f"unhandled HITL kind in dangling cleanup: {kind!r}")

    await publish_stream_event(event, None)  # second arg = agent_key


class _AutoDetachListener:
    """Schedules ``agent.detach()`` exactly once on ``HitlRequestEvent``.

    Exposes ``.detached`` so the terminal block in ``_run_cubeloop_path`` can
    read whether this turn entered HITL — distinguishing a real new pending
    request from a stale pending leftover from a prior session.
    """

    def __init__(
        self,
        agent: Any,
        *,
        before_detach: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._agent = agent
        self._before_detach = before_detach
        self.detached: bool = False

    def _mark_detached(self, evt: Any) -> bool:
        from cubeloop.agent.types import HitlRequestEvent

        if self.detached or not isinstance(evt, HitlRequestEvent):
            return False
        self.detached = True
        return True

    def __call__(self, evt: Any, _signal: Any = None) -> None:
        if self._mark_detached(evt):
            asyncio.create_task(self._agent.detach())

    async def quiesce_then_schedule(self, evt: Any) -> None:
        if not self._mark_detached(evt):
            return
        try:
            if self._before_detach is not None:
                await self._before_detach()
        finally:
            asyncio.create_task(self._agent.detach())


def _build_auto_detach_listener(
    agent: Any,
    *,
    before_detach: Callable[[], Awaitable[None]] | None = None,
) -> _AutoDetachListener:
    return _AutoDetachListener(agent, before_detach=before_detach)


class ResumeNoPending(LookupError):
    """No DB pending exists for this conversation."""


class ResumeStaleAnswer(Exception):
    """The submitted answer's question_id doesn't match the pending."""


class ResumeInFlight(Exception):
    """Another resume / cancel is already in flight for this run."""


class ResumeConflict(Exception):
    """The conversation has moved on; the active run_id has changed."""


class ResumeActorMismatch(ResumeConflict):
    """Only the original execution actor may answer a paused HITL run."""


def _extract_tool_summaries(
    messages: list[Any], *, from_idx: int | None = None
) -> list[dict[str, str]]:
    """Build compact tool-call summaries from a turn's message list.

    Collects ToolResultMessages that appear after the run's UserMessage,
    paired with their corresponding ToolCall arguments. Capped at 10 entries;
    args and error text truncated to 150 chars each.

    from_idx: index of the original user message for this run. When provided,
    all tool calls after that index are captured, including those that precede
    mid-run steer UserMessages. Falls back to last-UserMessage scan when None.
    """
    from cubeloop.providers.base import (
        AssistantMessage,
        TextContent,
        ToolCall,
        ToolResultMessage,
        UserMessage,
    )

    _ARGS_LIMIT = 150
    _RESULT_LIMIT = 150
    _MAX_SUMMARIES = 10

    if from_idx is not None:
        start = from_idx
    else:
        start = -1
        for i, msg in enumerate(messages):
            if isinstance(msg, UserMessage):
                start = i
    if start == -1:
        return []

    tool_args: dict[str, str] = {}
    for msg in messages[start + 1 :]:
        if isinstance(msg, AssistantMessage):
            for part in msg.content:
                if isinstance(part, ToolCall):
                    args_str = ", ".join(f"{k}={repr(v)}" for k, v in part.arguments.items())
                    tool_args[part.id] = args_str[:_ARGS_LIMIT]

    summaries: list[dict[str, str]] = []
    for msg in messages[start + 1 :]:
        if not isinstance(msg, ToolResultMessage):
            continue
        if len(summaries) >= _MAX_SUMMARIES:
            break
        result_text = "".join(c.text for c in msg.content if isinstance(c, TextContent))
        if msg.is_error:
            outcome = f"error: {result_text[:_RESULT_LIMIT]}"
        else:
            outcome = "ok"
        summaries.append(
            {
                "name": msg.tool_name,
                "args_summary": tool_args.get(msg.tool_call_id, ""),
                "outcome": outcome,
            }
        )
    return summaries


class RunManager:
    """Owns background run execution and Redis persistence."""

    _FORCED_CANCEL_WAIT_SECONDS: ClassVar[float] = 5.0

    def __init__(
        self,
        *,
        app: FastAPI,
        redis: Redis,
        key_prefix: str,
        run_event_ttl_seconds: int,
        run_stream_max_events: int = 1000000,
    ) -> None:
        self._app = app
        self._redis = redis
        self._key_prefix = key_prefix
        self._run_event_ttl_seconds = run_event_ttl_seconds
        self._run_stream_max_events = run_stream_max_events
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._metric_task_started_at: dict[asyncio.Task[None], float] = {}
        self._cleanup_tasks: set[asyncio.Task[None]] = set()
        self._agents: dict[str, Any] = {}
        self._agent_claim_tokens: dict[str, tuple[Any, str | None]] = {}
        self._resume_claim_tokens: dict[str, str] = {}
        self._preparing_runs: set[str] = set()
        self._preparing_claim_tokens: dict[str, str | None] = {}
        self._pending_session_inputs: dict[
            str,
            dict[str, tuple[str, dict[str, Any]]],
        ] = {}
        self._cancelled_pre_execution_inputs: dict[str, set[str]] = {}
        self._hitl_channels: dict[str, Any] = {}
        self._consolidation_tasks: set[asyncio.Task[None]] = set()
        self._reflection_tasks: set[asyncio.Task[None]] = set()
        self._ack_waiters: dict[str, list[asyncio.Future[bool]]] = {}
        self._control_channel = f"{key_prefix}:control"
        self._ack_channel = f"{key_prefix}:control:ack"
        self._control_stopping = False
        self._control_tasks: list[asyncio.Task[None]] = []
        self._stop_recovery_task: asyncio.Task[None] | None = None
        self._tasks_empty: asyncio.Event = asyncio.Event()
        self._tasks_empty.set()
        from cubeplex.db.engine import async_session_maker
        from cubeplex.streams.steering_delivery import DurableSteeringCoordinator

        self._steering_delivery = DurableSteeringCoordinator(
            async_session_maker,
            redis=redis,
            redis_key_prefix=key_prefix,
        )

    @property
    def redis(self) -> Redis:
        """Return the Redis client bound to this run manager."""
        return self._redis

    @property
    def key_prefix(self) -> str:
        """Return the Redis key prefix bound to this run manager."""
        return self._key_prefix

    def _on_task_done(
        self,
        run_id: str,
        completed_task: asyncio.Task[None],
    ) -> None:
        """Done-callback that removes the run task and signals drain when empty."""
        metric_started_at = self._metric_task_started_at.pop(completed_task, None)
        if metric_started_at is not None:
            AGENT_RUN_ATTEMPTS_ACTIVE.dec()
            AGENT_RUN_ATTEMPT_DURATION.observe(time.perf_counter() - metric_started_at)
        self._cleanup_tasks.discard(completed_task)
        if self._tasks.get(run_id) is not completed_task:
            return
        self._tasks.pop(run_id, None)
        getattr(self, "_resume_claim_tokens", {}).pop(run_id, None)
        getattr(self, "_preparing_runs", set()).discard(run_id)
        getattr(self, "_preparing_claim_tokens", {}).pop(run_id, None)
        getattr(self, "_pending_session_inputs", {}).pop(run_id, None)
        getattr(self, "_cancelled_pre_execution_inputs", {}).pop(run_id, None)
        if not self._tasks:
            self._tasks_empty.set()

    def _observe_task(self, task: asyncio.Task[None], *, trigger: str, phase: str) -> None:
        self._metric_task_started_at[task] = time.perf_counter()
        AGENT_RUN_ATTEMPTS_ACTIVE.inc()
        AGENT_RUN_ATTEMPTS_STARTED.labels(trigger=run_trigger_label(trigger), phase=phase).inc()

    async def start_run(
        self,
        *,
        conversation_id: str,
        content: str,
        attachments: list[str] | None = None,
        ctx: RunContext,
        run_id: str | None = None,
        model_key: str | None = None,
        reasoning: ReasoningControl | None = None,
        cancel_pending_hitl: bool = False,
        llm_snapshot: Any | None = None,
        input_metadata: dict[str, Any] | None = None,
        admission_id: str | None = None,
        background_notice_id: str | None = None,
        background_notice_owner_token: str | None = None,
    ) -> str:
        """Create and start a new background run.

        ``run_id`` is generated unless the caller supplies one. The scheduled-
        task poller pre-generates it and stamps the occurrence row so the
        completion hook can find the row by ``run_id`` even if ``_execute_run``
        finishes faster than the poller's post-dispatch UPDATE.
        """
        if (background_notice_id is None) != (background_notice_owner_token is None):
            raise ValueError("background notice binding requires both identity and owner")
        if background_notice_id is not None and admission_id is None:
            raise ValueError("background notice run requires a durable admission")
        if admission_id is not None:
            from cubeplex.db.engine import async_session_maker
            from cubeplex.llm.snapshot import LLMSnapshot, load_llm_snapshot
            from cubeplex.services.conversation_execution import (
                ConversationExecutionService,
                ExecutionConflictError,
                ExecutionRevokedError,
                RunExecutionBinding,
                UserMessageIntent,
            )

            if run_id is None or ctx.conversation_id != conversation_id:
                raise ExecutionConflictError("admitted run requires its original run and context")
            async with async_session_maker() as admission_session:
                if not isinstance(llm_snapshot, LLMSnapshot):
                    llm_snapshot = await load_llm_snapshot(
                        admission_session, ctx.org_id, self._app.state.encryption_backend
                    )
                admitted = await ConversationExecutionService(
                    admission_session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                ).resolve_user_run(
                    admission_id=admission_id,
                    conversation_id=conversation_id,
                    actor_user_id=ctx.user_id,
                    run_id=run_id,
                    intent=UserMessageIntent(
                        content=content,
                        attachment_ids=tuple(attachments or []),
                        model_key=model_key,
                        reasoning=reasoning,
                    ),
                    snapshot=llm_snapshot,
                )
                await admission_session.commit()
            if (
                admitted.admission.run_start_token is not None
                or admitted.admission.run_finished_at is not None
                or admitted.admission.revoked_at is not None
                or admitted.admission.run_stop_requested_at is not None
            ):
                return run_id
            start_token = str(uuid7())
            ctx = replace(
                ctx,
                trigger=admitted.execution.trigger,
                execution=RunExecutionBinding(
                    admission_id=admission_id,
                    attempt_id=start_token,
                    start_token=start_token,
                    execution_generation=admitted.admission.execution_generation,
                    execution=admitted.execution,
                ),
            )
            model_key = admitted.execution.model_key
            reasoning = admitted.execution.reasoning
        elif ctx.execution is not None:
            raise ValueError("execution binding must be resolved from a durable admission")
        if run_id is None:
            run_id = str(uuid7())
        started_at = utc_isoformat(datetime.now(UTC))

        # DB is the authoritative source for "is this conversation paused
        # on a pending HITL". Check BEFORE create_run so a TTL-expired
        # Redis lock can't let a new turn slip past — the Redis active-run
        # key normally blocks via paused_hitl status, but if a long pause
        # exceeds run_event_ttl_seconds the key disappears and create_run
        # below would otherwise succeed for a brand-new run_id, racing
        # the in-flight resume path and orphaning the pending answer.
        from cubeplex.agents.checkpointer import shared_checkpointer

        async with shared_checkpointer() as _cp:
            _db_pending = await _cp.load_pending(conversation_id)
        if _db_pending is not None:
            # An admission authorizes its own work, never cancellation of an
            # unrelated question. Admitted callers must use explicit HITL control.
            if ctx.execution is not None or not cancel_pending_hitl:
                _pending_req = _db_pending[0]
                raise RuntimeError(
                    f"Conversation {conversation_id} has a pending HITL request "
                    f"(question_id={_pending_req.question_id}); "
                    f"answer or cancel before starting a new turn"
                )
            _pending_req, _old_run_id = _db_pending
            from cubeplex.streams.steering_delivery import SteeringRunScope

            await self._force_cancel_hitl(
                conversation_id,
                _old_run_id,
                scope=SteeringRunScope(
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    conversation_id=conversation_id,
                ),
            )

        async def _try_create_run() -> RunMeta | None:
            return await create_run(
                self._redis,
                prefix=self._key_prefix,
                run_id=run_id,
                conversation_id=conversation_id,
                status="running",
                started_at=started_at,
                user_message=content if background_notice_id is None else "",
                ttl_seconds=self._run_event_ttl_seconds,
                trigger=ctx.trigger,
                claim_token=ctx.execution.attempt_id if ctx.execution is not None else None,
            )

        created_run = await _try_create_run()
        if created_run is None:
            existing = await get_active_run(
                self._redis,
                prefix=self._key_prefix,
                conversation_id=conversation_id,
            )
            # An "active" run can be a phantom left behind by a crashed
            # process: status="running" but nothing has appended an event for
            # threshold_seconds (server killed mid-stream, OOM, etc). Mirror
            # the user-facing /conversations route's behavior: detect it via
            # is_stale_meta, finalize it, retry once. Without this the IM
            # worker loops forever on "already has an active run". HITL stays
            # untouched — paused_hitl is a real state, not a leak.
            if existing and existing.status == "running":
                from cubeplex.config import config as _cfg

                threshold = int(_cfg.get("lifecycle.stale_run_threshold_seconds", 180))
                if is_stale_meta(existing, threshold_seconds=threshold):
                    marked = await mark_run_stale(
                        self._redis,
                        prefix=self._key_prefix,
                        run_id=existing.run_id,
                        conversation_id=conversation_id,
                        observed_last_event_at=existing.last_event_at or existing.started_at,
                    )
                    if marked:
                        created_run = await _try_create_run()
            if created_run is None:
                existing = await get_active_run(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                )
                if ctx.execution is not None and existing and existing.run_id == run_id:
                    return run_id
                if existing and existing.status in ("running", "paused_hitl"):
                    raise RuntimeError(f"Conversation {conversation_id} already has an active run")
                raise RuntimeError(f"Conversation {conversation_id} could not claim an active run")

        # Admission is externally visible as soon as create_run succeeds, so
        # buffer steers before any later await can yield to a control handler.
        self._preparing_runs.add(run_id)
        initial_claim = ctx.execution.attempt_id if ctx.execution is not None else None
        self._set_preparing_claim(run_id, initial_claim)
        if initial_claim is not None:
            self._resume_claim_tokens[run_id] = initial_claim

        if ctx.execution is not None:
            try:
                async with async_session_maker() as admission_session:
                    claimed = await ConversationExecutionService(
                        admission_session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                    ).claim_run_start(
                        admission_id=ctx.execution.admission_id,
                        attempt_id=ctx.execution.attempt_id,
                        now=datetime.now(UTC),
                    )
                    if claimed and background_notice_id is not None:
                        from cubeplex.services.background_task_delivery import (
                            BackgroundTaskDeliveryService,
                        )

                        bound = await BackgroundTaskDeliveryService(
                            admission_session,
                            org_id=ctx.org_id,
                            workspace_id=ctx.workspace_id,
                        ).bind_initial_attempt(
                            notice_id=background_notice_id,
                            owner_token=background_notice_owner_token or "",
                            run_id=run_id,
                            attempt_id=ctx.execution.attempt_id,
                        )
                        if not bound:
                            raise ExecutionRevokedError("background notice lost delivery authority")
                    await admission_session.commit()
                if not claimed:
                    await clear_active_run(
                        self._redis,
                        prefix=self._key_prefix,
                        conversation_id=conversation_id,
                        run_id=run_id,
                        claim_token=initial_claim,
                    )
                    self._preparing_runs.discard(run_id)
                    self._preparing_claim_tokens.pop(run_id, None)
                    self._resume_claim_tokens.pop(run_id, None)
                    return run_id
            except BaseException:
                self._preparing_runs.discard(run_id)
                self._preparing_claim_tokens.pop(run_id, None)
                self._resume_claim_tokens.pop(run_id, None)
                await clear_active_run(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    run_id=run_id,
                    claim_token=initial_claim,
                )
                raise

        # Clear the per-conversation last-error pointer so subsequent reloads
        # after a successful new run don't keep showing the previous failure.
        with suppress(Exception):
            await clear_conversation_last_error(
                self._redis,
                prefix=self._key_prefix,
                conversation_id=conversation_id,
                **({"run_id": run_id, "claim_token": initial_claim} if initial_claim else {}),
            )
        task = asyncio.create_task(
            self._execute_run(
                run_id=run_id,
                conversation_id=conversation_id,
                content=content,
                attachments=list(attachments or []),
                ctx=ctx,
                model_key=model_key,
                reasoning=reasoning,
                llm_snapshot=llm_snapshot,
                input_metadata=input_metadata,
            ),
            name=f"run:{run_id}",
        )
        self._tasks_empty.clear()
        self._tasks[run_id] = task
        self._observe_task(task, trigger=ctx.trigger, phase="start")
        task.add_done_callback(lambda completed: self._on_task_done(run_id, completed))
        return run_id

    async def drain_durable_steering(self, run_id: str) -> None:
        """Prompt immediate delivery after an internal durable steer enqueue."""
        await self._steering_delivery.drain(run_id)

    async def _acknowledge_background_notice_checkpoint(
        self,
        *,
        ctx: RunContext,
        conversation_id: str,
        run_id: str,
        attempt_id: str,
        notice_id: str,
        input_id: str,
        content: str,
    ) -> bool:
        """Acknowledge initial notice checkpoint and atomically enqueue IM tailer handoff."""
        from cubeplex.db.engine import async_session_maker as _notice_session_maker
        from cubeplex.im.run_handoff import (
            complete_im_background_notice_handoff,
            prepare_im_background_notice_handoff,
        )
        from cubeplex.services.background_task_delivery import BackgroundTaskDeliveryService

        async with _notice_session_maker() as _notice_session:
            prepared = await prepare_im_background_notice_handoff(
                _notice_session,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                conversation_id=conversation_id,
                actor_user_id=ctx.user_id,
                notice_id=notice_id,
            )
            committed = await BackgroundTaskDeliveryService(
                _notice_session,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
            ).acknowledge_checkpoint(
                notice_id=notice_id,
                run_id=run_id,
                attempt_id=attempt_id,
                input_id=input_id,
                now=datetime.now(UTC),
            )
            if committed and prepared is not None:
                target, account = prepared
                await complete_im_background_notice_handoff(
                    _notice_session,
                    target=target,
                    account=account,
                    conversation_id=conversation_id,
                    actor_user_id=ctx.user_id,
                    notice_id=notice_id,
                    content=content,
                )
            await _notice_session.commit()
            return committed

    async def start_background_notice(
        self,
        *,
        notice_id: str,
        owner_token: str,
        org_id: str,
        workspace_id: str,
    ) -> bool:
        """Start an idle conversation from one claimed internal notice."""
        from sqlalchemy import select
        from sqlmodel import col

        from cubeplex.db.engine import async_session_maker
        from cubeplex.llm.snapshot import load_llm_snapshot
        from cubeplex.models import BackgroundTask, BackgroundTaskEvent, Conversation, Topic
        from cubeplex.services.background_task_delivery import (
            render_background_task_notice,
        )
        from cubeplex.services.conversation_execution import (
            ConversationExecutionService,
            UserMessageIntent,
        )

        async with async_session_maker() as session:
            row = (
                await session.execute(
                    select(BackgroundTaskEvent, BackgroundTask, Conversation)
                    .join(
                        BackgroundTask,
                        col(BackgroundTask.id) == col(BackgroundTaskEvent.task_id),
                    )
                    .join(
                        Conversation,
                        col(Conversation.id) == col(BackgroundTaskEvent.conversation_id),
                    )
                    .where(
                        col(BackgroundTaskEvent.id) == notice_id,
                        col(BackgroundTaskEvent.org_id) == org_id,
                        col(BackgroundTaskEvent.workspace_id) == workspace_id,
                    )
                )
            ).one_or_none()
            if row is None:
                return False
            event, task, conversation = row
            if event.state != "claimed" or event.owner_token != owner_token:
                return False
            notice = BackgroundTaskNotice(
                notice_id=event.id,
                task_id=task.id,
                task_kind=task.kind,
                originating_run_id=task.originating_run_id,
                execution_generation=event.execution_generation,
                reason=event.reason,
                summary=event.summary,
                result_ref=event.result_ref,
            )
            content = render_background_task_notice(notice)
            snapshot = await load_llm_snapshot(session, org_id, self._app.state.encryption_backend)
            admitted = await ConversationExecutionService(
                session, org_id=org_id, workspace_id=workspace_id
            ).admit_background_notice(
                conversation_id=conversation.id,
                actor_user_id=task.started_by_user_id,
                notice_id=event.id,
                owner_token=owner_token,
                execution_generation=event.execution_generation,
                intent=UserMessageIntent(content=content),
                snapshot=snapshot,
                now=datetime.now(UTC),
            )
            topic = (
                await session.get(Topic, conversation.topic_id)
                if conversation.topic_id is not None
                else None
            )
            await session.commit()

        assert admitted.admission.run_id is not None
        await self.start_run(
            conversation_id=conversation.id,
            content=content,
            attachments=[],
            ctx=RunContext(
                user_id=task.started_by_user_id,
                org_id=org_id,
                workspace_id=workspace_id,
                conversation_id=conversation.id,
                trigger="automated",
                topic_id=conversation.topic_id,
                topic_title=topic.title if topic is not None else None,
                is_group_chat=conversation.is_group_chat,
                sender_display_name=None,
                sandbox_mode=topic.sandbox_mode if topic is not None else None,
                topic_creator_user_id=topic.creator_user_id if topic is not None else None,
                conversation_creator_user_id=conversation.creator_user_id,
            ),
            run_id=admitted.admission.run_id,
            model_key=None,
            reasoning=None,
            llm_snapshot=snapshot,
            input_metadata={
                **notice.model_dump(mode="json"),
                "input_id": event.delivery_input_id or event.id,
            },
            admission_id=admitted.admission.id,
            background_notice_id=event.id,
            background_notice_owner_token=owner_token,
        )
        return True

    async def cancel_all(self) -> None:
        """Cancel every in-flight run task. Forced shutdown path."""
        tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel()
        if not tasks:
            return

        # A run can be stuck in a third-party await or accidentally swallow
        # CancelledError. Awaiting each task directly here would make the
        # graceful-shutdown timeout ineffective and keep the process alive
        # forever. Give cancellation a bounded window, then let the event loop
        # finish tearing down the remaining tasks.
        _, pending = await asyncio.wait(
            tasks,
            timeout=self._FORCED_CANCEL_WAIT_SECONDS,
        )
        if pending:
            logger.error(
                "Forced run cancellation timed out; {} task(s) still pending",
                len(pending),
            )

    async def cancel_run(self, run_id: str) -> bool:
        """Cancel a single in-flight run and wait for cleanup to finish.

        Awaiting the task keeps the caller blocked until ``_execute_run``'s
        finally block has cleared the Redis active-run key. Without this, a
        client that clicks Stop and immediately re-sends would race against
        cleanup and get a 409 from ``start_run``.
        """
        task = self._tasks.get(run_id)
        if task is None or task.done():
            return False
        self._signal_local_stop(run_id)
        try:
            # A request timeout must not send a second cancellation into teardown.
            await asyncio.shield(task)
        except asyncio.CancelledError:
            caller = asyncio.current_task()
            if caller is not None and caller.cancelling():
                raise
        return True

    def _signal_local_stop(self, run_id: str) -> bool:
        task = self._tasks.get(run_id)
        if task is None:
            return False
        if not task.done() and task not in self._cleanup_tasks and not task.cancelling():
            task.cancel()
        return True

    def _protect_cleanup(self, run_id: str) -> None:
        task = self._tasks.get(run_id)
        if task is asyncio.current_task() and task is not None:
            self._cleanup_tasks.add(task)

    async def steer_run(self, run_id: str, content: str) -> bool:
        """Inject a steering message into a live run's agent.

        Returns False when the run has no live agent in this process (already
        finished, or running in a different worker — the same single-process
        limitation as cancel_run). The agent's loop drains the message at its
        next safe point; we do not block on delivery.
        """
        agent = self._agents.get(run_id)
        if agent is None or not await self._agent_owns_current_resume_claim(run_id, agent):
            return False

        from cubeloop.providers.base import TextContent, UserMessage
        from cubeloop.session.input import InputEnvelope

        input_id = str(uuid7())
        receipt = agent.session.submit_input(
            InputEnvelope(
                input_id=input_id,
                message=UserMessage(content=[TextContent(text=content)]),
                mode="steer",
            )
        )
        if receipt.status in ("queued", "committed"):
            return True
        return self._buffer_pre_execution_input(
            run_id,
            content=content,
            steer_id=input_id,
            metadata=None,
        )

    def _buffer_pre_execution_input(
        self,
        run_id: str,
        *,
        content: str,
        steer_id: str,
        metadata: dict[str, Any] | None,
    ) -> bool:
        """Bound one steer while the owned Session has not opened admission yet."""
        if run_id not in getattr(self, "_preparing_runs", set()):
            return False
        if self._consume_pre_execution_cancellation(run_id, steer_id):
            return True
        pending_by_run = getattr(self, "_pending_session_inputs", None)
        if pending_by_run is None:
            pending_by_run = {}
            self._pending_session_inputs = pending_by_run
        pending = pending_by_run.setdefault(run_id, {})
        if steer_id not in pending and len(pending) >= SESSION_EVENT_CAPACITY:
            return False
        pending.setdefault(steer_id, (content, dict(metadata or {})))
        return True

    def _cancel_pre_execution_input(
        self,
        run_id: str,
        steer_id: str,
        *,
        retain_unmatched: bool = False,
    ) -> bool:
        pending = getattr(self, "_pending_session_inputs", {}).get(run_id)
        if pending is not None and pending.pop(steer_id, None) is not None:
            return True
        if not retain_unmatched and run_id not in getattr(self, "_preparing_runs", set()):
            return False
        cancelled_by_run = getattr(self, "_cancelled_pre_execution_inputs", None)
        if cancelled_by_run is None:
            cancelled_by_run = {}
            self._cancelled_pre_execution_inputs = cancelled_by_run
        cancelled = cancelled_by_run.setdefault(run_id, set())
        if steer_id not in cancelled and len(cancelled) >= SESSION_EVENT_CAPACITY:
            return False
        cancelled.add(steer_id)
        return True

    def _consume_pre_execution_cancellation(self, run_id: str, steer_id: str) -> bool:
        cancelled_by_run = getattr(self, "_cancelled_pre_execution_inputs", {})
        cancelled = cancelled_by_run.get(run_id)
        if cancelled is None or steer_id not in cancelled:
            return False
        cancelled.discard(steer_id)
        if not cancelled:
            cancelled_by_run.pop(run_id, None)
        return True

    async def _drain_pre_execution_inputs(self, run_id: str, session: Any) -> None:
        """Submit buffered steers once AgentStart proves Session admission is open."""
        from cubeloop.providers.base import TextContent, UserMessage
        from cubeloop.session.input import InputEnvelope

        agent = self._agents.get(run_id)
        if agent is None or agent.session is not session:
            return
        if not await self._agent_owns_current_resume_claim(run_id, agent):
            return
        self._preparing_runs.discard(run_id)
        getattr(self, "_preparing_claim_tokens", {}).pop(run_id, None)
        pending = self._pending_session_inputs.pop(run_id, {})
        for steer_id, (content, metadata) in pending.items():
            msg_metadata = dict(metadata)
            msg_metadata["steer_id"] = steer_id
            receipt = session.submit_input(
                InputEnvelope(
                    input_id=steer_id,
                    message=UserMessage(
                        content=[TextContent(text=content)],
                        metadata=msg_metadata,
                    ),
                    mode="steer",
                )
            )
            if receipt.status not in ("queued", "committed"):
                raise CubeloopAgentRunError(
                    f"Session rejected buffered steer {steer_id} after admission opened"
                )

    async def _publish_control(
        self,
        run_id: str,
        type_: str,
        content: str | None = None,
        steer_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        import json

        payload: dict[str, Any] = {"run_id": run_id, "type": type_}
        if content is not None:
            payload["content"] = content
        if steer_id is not None:
            payload["steer_id"] = steer_id
        if extra:
            payload.update(extra)
        await self._redis.publish(self._control_channel, json.dumps(payload))

    async def _publish_ack(
        self,
        run_id: str,
        *,
        ack_id: str | None = None,
        accepted: bool = True,
    ) -> None:
        import json

        payload: dict[str, Any] = {"run_id": run_id, "accepted": accepted}
        if ack_id is not None:
            payload["ack_id"] = ack_id
        await self._redis.publish(self._ack_channel, json.dumps(payload))

    async def dispatch_steer(
        self,
        run_id: str,
        content: str,
        steer_id: str,
        metadata: dict[str, Any] | None = None,
        ack_timeout: float = 1.0,
    ) -> str:
        agent = self._agents.get(run_id)
        agent_owns_claim = agent is not None and await self._agent_owns_current_resume_claim(
            run_id, agent
        )
        if agent_owns_claim:
            if self._consume_pre_execution_cancellation(run_id, steer_id):
                return "steered"
            assert agent is not None
            from cubeloop.providers.base import TextContent, UserMessage
            from cubeloop.session.input import InputEnvelope

            msg_metadata: dict[str, Any] = {}
            if metadata:
                msg_metadata.update(metadata)
            msg_metadata["steer_id"] = steer_id
            receipt = agent.session.submit_input(
                InputEnvelope(
                    input_id=steer_id,
                    message=UserMessage(
                        content=[TextContent(text=content)],
                        metadata=msg_metadata,
                    ),
                    mode="steer",
                )
            )
            if receipt.status in ("queued", "committed"):
                return "steered"
            # Admission may have moved to a replacement worker that owns the
            # same resumed run_id. Fall through to correlated pub/sub so the
            # distributed claim owner can accept or reject authoritatively.
        if await self._preparation_owns_current_resume_claim(run_id):
            if self._buffer_pre_execution_input(
                run_id,
                content=content,
                steer_id=steer_id,
                metadata=metadata,
            ):
                return "steered"
        ack_id = f"{run_id}:steer:{steer_id}"
        extra: dict[str, Any] = {"ack_id": ack_id}
        if metadata:
            extra["metadata"] = metadata
        fut: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        self._ack_waiters.setdefault(ack_id, []).append(fut)
        try:
            await self._publish_control(
                run_id,
                "steer",
                content,
                steer_id=steer_id,
                extra=extra,
            )
            accepted = await asyncio.wait_for(fut, timeout=ack_timeout)
            return "published" if accepted else "no_active_run"
        except TimeoutError:
            return "published"
        finally:
            waiters = self._ack_waiters.get(ack_id)
            if waiters and fut in waiters:
                waiters.remove(fut)
                if not waiters:
                    self._ack_waiters.pop(ack_id, None)

    async def notify_durable_steer(self, run_id: str, queue_item_id: str) -> None:
        """Wake the run owner without putting user-authored content on Redis."""
        await self._publish_control(
            run_id,
            "steer_available",
            extra={"queue_item_id": queue_item_id},
        )
        await self._steering_delivery.drain(run_id)

    async def notify_durable_cancel(self, run_id: str, steer_id: str) -> None:
        await self._steering_delivery.cancel_dispatched(run_id, steer_id)
        await self._publish_control(run_id, "cancel_durable_steer", steer_id=steer_id)

    async def resume_run_with_answer(
        self,
        *,
        conversation_id: str,
        run_id: str,
        question_id: str,
        answer: Any,
        ctx: RunContext,
        llm_snapshot: Any | None = None,
    ) -> str:
        """Resume a paused HITL conversation. Reuses the original run_id;
        events stream into the same Redis stream key. See spec §5.

        Returns the run_id (echoed back so the route response carries it).
        """
        from cubeplex.agents.checkpointer import shared_checkpointer
        from cubeplex.streams.hitl_resume import ClaimResumeOutcome, claim_resume

        if ctx.conversation_id != conversation_id:
            raise ResumeConflict("resume context belongs to another conversation")
        # The question and its run are one durable identity, even without Redis.
        async with shared_checkpointer() as cp:
            loaded_pending = await cp.load_pending(conversation_id)
        if loaded_pending is None:
            raise ResumeNoPending(f"no pending for {conversation_id}")
        pending, pending_run_id = loaded_pending
        if pending_run_id != run_id:
            raise ResumeConflict("question belongs to another run")
        if pending.question_id != question_id:
            raise ResumeStaleAnswer(f"answer for {question_id}; pending is {pending.question_id}")
        started_at_iso = datetime.fromtimestamp(pending.created_at, UTC).isoformat()
        ctx = await self._resolve_resume_context(ctx=ctx, run_id=run_id)

        # 2. Single-flight claim — pass started_at so the long-pause rebuild
        #    branch in claim_resume's Lua can repopulate the meta hash.
        claim = await claim_resume(
            self._redis,
            prefix=self._key_prefix,
            conversation_id=conversation_id,
            expected_run_id=run_id,
            started_at=started_at_iso,
            ttl_seconds=self._run_event_ttl_seconds,
        )
        if claim.outcome == ClaimResumeOutcome.ALREADY_RUNNING:
            raise ResumeInFlight("another resume/cancel is in flight")
        if claim.outcome == ClaimResumeOutcome.CONFLICT:
            raise ResumeConflict("conversation has moved on")
        assert claim.claim_token is not None  # OK outcome guarantees a token
        if ctx.execution is not None:
            ctx = replace(ctx, execution=replace(ctx.execution, attempt_id=claim.claim_token))

        # 3. Spawn the respond task. Reuse the original run_id.
        self._resume_claim_tokens[run_id] = claim.claim_token
        self._preparing_runs.add(run_id)
        self._set_preparing_claim(run_id, claim.claim_token)
        task = asyncio.create_task(
            self._execute_respond_run(
                run_id=run_id,
                conversation_id=conversation_id,
                question_id=question_id,
                answer=answer,
                claim_token=claim.claim_token,
                ctx=ctx,
                **({"llm_snapshot": llm_snapshot} if llm_snapshot is not None else {}),
            ),
            name=f"respond:{run_id}",
        )
        self._tasks_empty.clear()
        self._tasks[run_id] = task
        self._observe_task(task, trigger=ctx.trigger, phase="resume")
        task.add_done_callback(lambda completed: self._on_task_done(run_id, completed))
        return run_id

    async def cancel_paused_run(
        self,
        *,
        conversation_id: str,
        run_id: str,
        reason: str = "cancelled by user",
        ctx: RunContext,
    ) -> str:
        """Stop a paused run without interpreting Stop as another model input."""
        from cubeplex.agents.checkpointer import shared_checkpointer

        if ctx.conversation_id != conversation_id:
            raise ResumeConflict("resume context belongs to another conversation")
        async with shared_checkpointer() as cp:
            loaded_pending = await cp.load_pending(conversation_id)
        if loaded_pending is None:
            raise ResumeNoPending(f"no pending for {conversation_id}")
        pending, pending_run_id = loaded_pending
        if pending_run_id != run_id:
            raise ResumeConflict("question belongs to another run")
        admission = await self._stop_paused_execution(ctx=ctx, run_id=run_id)
        preserved_terminal_status = admission.run_terminal_status if admission is not None else None
        rebuild_missing_meta = False
        if preserved_terminal_status is not None:
            meta = await get_run_meta(self._redis, prefix=self._key_prefix, run_id=run_id)
            rebuild_missing_meta = meta is None
        return await self._start_paused_cleanup(
            ctx=ctx,
            run_id=run_id,
            question_id=pending.question_id,
            started_at=datetime.fromtimestamp(pending.created_at, UTC).isoformat(),
            admission=admission,
            reason=reason,
            preserved_terminal_status=preserved_terminal_status,
            rebuild_missing_meta=rebuild_missing_meta,
        )

    async def _start_paused_cleanup(
        self,
        *,
        ctx: RunContext,
        run_id: str,
        question_id: str | None,
        started_at: str,
        admission: ConversationExecutionAdmission | None,
        reason: str,
        preserved_terminal_status: str | None = None,
        rebuild_missing_meta: bool = False,
    ) -> str:
        from cubeplex.streams.hitl_resume import ClaimResumeOutcome, claim_resume

        conversation_id = ctx.conversation_id
        terminal_cleanup = preserved_terminal_status is not None
        claim = await claim_resume(
            self._redis,
            prefix=self._key_prefix,
            conversation_id=conversation_id,
            expected_run_id=run_id,
            started_at=started_at,
            ttl_seconds=self._run_event_ttl_seconds,
            cleanup_only=(question_id is None or terminal_cleanup) and not rebuild_missing_meta,
        )
        if (
            claim.outcome == ClaimResumeOutcome.CONFLICT
            and admission is None
            and preserved_terminal_status is None
            and question_id is not None
        ):
            meta = await get_run_meta(self._redis, prefix=self._key_prefix, run_id=run_id)
            if (
                meta is not None
                and meta.conversation_id == conversation_id
                and meta.status in ("errored", "failed")
            ):
                preserved_terminal_status = meta.status
                claim = await claim_resume(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    expected_run_id=run_id,
                    started_at=started_at,
                    ttl_seconds=self._run_event_ttl_seconds,
                    cleanup_only=True,
                )
        if claim.outcome == ClaimResumeOutcome.ALREADY_RUNNING:
            await self.notify_run_stop(run_id)
            return run_id
        if claim.outcome == ClaimResumeOutcome.CONFLICT:
            raise ResumeConflict("conversation has moved on")
        assert claim.claim_token is not None  # OK outcome guarantees a token
        if question_id is None or preserved_terminal_status is not None:
            meta = await get_run_meta(self._redis, prefix=self._key_prefix, run_id=run_id)
            if meta is not None and meta.status in (
                "completed",
                "cancelled",
                "errored",
                "failed",
            ):
                if (
                    preserved_terminal_status is not None
                    and preserved_terminal_status != meta.status
                ):
                    raise ResumeConflict("durable and Redis terminal outcomes disagree")
                preserved_terminal_status = meta.status
            elif meta is not None and preserved_terminal_status is not None:
                restored = await update_run_meta(
                    self._redis,
                    prefix=self._key_prefix,
                    run_id=run_id,
                    conversation_id=conversation_id,
                    status=preserved_terminal_status,
                    claim_token=claim.claim_token,
                )
                if restored is None or restored.status != preserved_terminal_status:
                    raise ResumeConflict("could not restore the durable terminal outcome")
        self._resume_claim_tokens[run_id] = claim.claim_token
        task = asyncio.create_task(
            self._execute_cancel_paused_run(
                run_id=run_id,
                conversation_id=conversation_id,
                question_id=question_id,
                claim_token=claim.claim_token,
                ctx=ctx,
                admission=admission,
                reason=reason,
                preserved_terminal_status=preserved_terminal_status,
            ),
            name=f"cancel_paused:{run_id}",
        )
        self._cleanup_tasks.add(task)
        self._tasks_empty.clear()
        self._tasks[run_id] = task
        self._observe_task(task, trigger=ctx.trigger, phase="cancel_cleanup")
        task.add_done_callback(lambda completed: self._on_task_done(run_id, completed))
        return run_id

    async def await_run_teardown(self, run_id: str, *, timeout: float = 3.0) -> str:
        """Await an in-flight local task for ``run_id`` up to ``timeout`` seconds.

        Returns ``"not_local"`` if no local task is registered, ``"completed"``
        if the local task finished within ``timeout``, or ``"timed_out"`` if it
        is still running.
        """
        task = self._tasks.get(run_id)
        if task is None:
            return "not_local"
        if not task.done():
            try:
                async with asyncio.timeout(timeout):
                    await asyncio.shield(task)
            except Exception:
                pass
        return "completed" if task.done() else "timed_out"

    async def recover_stopped_run(self, admission_id: str) -> bool:
        """Wake no-model cleanup of a stopped pause or checkpoint-completed run."""
        from cubeloop.checkpointer.postgres.models import CubeloopRun
        from sqlalchemy import select

        from cubeplex.agents.checkpointer import shared_checkpointer
        from cubeplex.config import config
        from cubeplex.db.engine import async_session_maker
        from cubeplex.models.conversation_execution import ConversationExecutionAdmission

        async with async_session_maker() as session:
            admission = await session.get(ConversationExecutionAdmission, admission_id)
            if (
                admission is None
                or admission.run_id is None
                or admission.run_finished_at is not None
                or (admission.run_stop_requested_at is None and admission.revoked_at is None)
            ):
                return False
            ctx = RunContext(
                user_id=admission.actor_user_id,
                org_id=admission.org_id,
                workspace_id=admission.workspace_id,
                conversation_id=admission.conversation_id,
            )
            run_id = admission.run_id
        unstarted = admission.run_started_at is None
        durable_terminal_status = admission.run_terminal_status
        takeover_proven = unstarted or durable_terminal_status is not None
        meta = await get_run_meta(self._redis, prefix=self._key_prefix, run_id=run_id)
        if meta is not None:
            if meta.conversation_id != ctx.conversation_id:
                return False
            threshold = int(config.get("lifecycle.stale_run_threshold_seconds", 180))
            if meta.status == "running":
                if takeover_proven:
                    if not await mark_run_stale(
                        self._redis,
                        prefix=self._key_prefix,
                        run_id=run_id,
                        conversation_id=ctx.conversation_id,
                        observed_last_event_at=meta.last_event_at or meta.started_at,
                    ):
                        await self.notify_run_stop(run_id)
                        return False
                    meta = await get_run_meta(self._redis, prefix=self._key_prefix, run_id=run_id)
                elif not is_stale_meta(meta, threshold_seconds=threshold):
                    await self.notify_run_stop(run_id)
                    return False
        # Stop is immutable authorization to clean up, not to act as the former user.
        async with shared_checkpointer() as cp:
            loaded_pending = await cp.load_pending(ctx.conversation_id)
        if loaded_pending is not None and loaded_pending[1] != run_id:
            return False
        pending = loaded_pending[0] if loaded_pending is not None else None
        if pending is None and not unstarted:
            async with async_session_maker() as session:
                completed = await session.scalar(
                    select(CubeloopRun.completed_at).where(
                        CubeloopRun.thread_id == ctx.conversation_id, CubeloopRun.run_id == run_id
                    )
                )
            if completed is None:
                return False
        preserved_terminal_status = durable_terminal_status
        if meta is not None:
            if meta.status == "running":
                if not await mark_run_stale(
                    self._redis,
                    prefix=self._key_prefix,
                    run_id=run_id,
                    conversation_id=ctx.conversation_id,
                    observed_last_event_at=meta.last_event_at or meta.started_at,
                ):
                    return False
            elif meta.status in (
                "completed",
                "cancelled",
                "errored",
                "failed",
            ):
                if pending is not None and durable_terminal_status is None:
                    return False
                if (
                    preserved_terminal_status is not None
                    and preserved_terminal_status != meta.status
                ):
                    return False
                preserved_terminal_status = meta.status
            elif meta.status not in ("paused_hitl", "stale"):
                return False
        elif pending is None and not unstarted and preserved_terminal_status is None:
            # A completed checkpoint has no outcome field; don't invent a cancelled result.
            return False
        try:
            await self._start_paused_cleanup(
                ctx=ctx,
                run_id=run_id,
                question_id=pending.question_id if pending is not None else None,
                started_at=(
                    datetime.fromtimestamp(pending.created_at, UTC).isoformat()
                    if pending is not None
                    else (admission.run_started_at or admission.created_at).isoformat()
                ),
                admission=admission,
                reason="recovering persisted Stop",
                preserved_terminal_status=preserved_terminal_status,
                rebuild_missing_meta=(unstarted or preserved_terminal_status is not None)
                and meta is None,
            )
        except ResumeConflict:
            return False
        return True

    async def _stop_paused_execution(
        self, *, ctx: RunContext, run_id: str
    ) -> ConversationExecutionAdmission | None:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.conversation_execution import (
            ConversationExecutionService,
            ExecutionConflictError,
        )

        try:
            async with async_session_maker() as session:
                stopped = await ConversationExecutionService(
                    session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                ).stop_run(
                    conversation_id=ctx.conversation_id,
                    run_id=run_id,
                    actor_user_id=ctx.user_id,
                    now=datetime.now(UTC),
                )
                await session.commit()
                return stopped.admission
        except (ExecutionConflictError, LookupError) as exc:
            raise ResumeConflict("original execution cannot be stopped") from exc

    async def _execute_cancel_paused_run(
        self,
        *,
        run_id: str,
        conversation_id: str,
        question_id: str | None,
        claim_token: str,
        ctx: RunContext,
        admission: ConversationExecutionAdmission | None,
        reason: str,
        preserved_terminal_status: str | None = None,
    ) -> None:
        from sqlalchemy import select
        from sqlmodel import col

        from cubeplex.agents.checkpointer import shared_checkpointer
        from cubeplex.config import config
        from cubeplex.db.engine import async_session_maker
        from cubeplex.models.conversation import Conversation
        from cubeplex.schedules.completion_hook import record_scheduled_run_terminal_state
        from cubeplex.services.conversation_execution import (
            RUN_TERMINAL_STATUSES,
            ConversationExecutionService,
        )
        from cubeplex.streams.hitl_resume import begin_resume_finalization
        from cubeplex.streams.steering_delivery import SteeringRunScope

        terminal_status = preserved_terminal_status or "cancelled"
        worker_never_started = admission is not None and admission.run_started_at is None
        cleanup_ready = False

        async def require_claim() -> None:
            if not await run_claim_matches(
                self._redis,
                prefix=self._key_prefix,
                conversation_id=conversation_id,
                run_id=run_id,
                claim_token=claim_token,
                cleanup_only=preserved_terminal_status is not None,
            ):
                raise RunClaimLost("paused cleanup lost its execution slot")

        async def finish_cancelled() -> None:
            await require_claim()
            async with shared_checkpointer() as cp:
                if await cp.load_pending(conversation_id) is not None:
                    raise RuntimeError("paused cleanup still has a pending question")
            if admission is not None and admission.run_started_at is not None:
                if terminal_status not in RUN_TERMINAL_STATUSES:
                    raise RuntimeError("cleanup has no durable terminal outcome")
                async with async_session_maker() as outcome_session:
                    recorded = await ConversationExecutionService(
                        outcome_session,
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                    ).record_run_terminal_outcome(
                        admission_id=admission.id,
                        attempt_id=admission.run_start_token or "",
                        status=terminal_status,
                        now=datetime.now(UTC),
                    )
                    if not recorded:
                        raise RunClaimLost("cleanup terminal outcome belongs to another attempt")
                    await outcome_session.commit()
                    if admission.run_terminal_status is None:
                        AGENT_RUNS_FINISHED.labels(outcome=terminal_status).inc()
            released = await clear_active_run(
                self._redis,
                prefix=self._key_prefix,
                conversation_id=conversation_id,
                run_id=run_id,
                claim_token=claim_token,
            )
            expired = await expire_run_data(
                self._redis,
                prefix=self._key_prefix,
                run_id=run_id,
                ttl_seconds=self._run_event_ttl_seconds,
                claim_token=claim_token,
            )
            if not released or not expired:
                raise RunClaimLost("cleanup release or expiry belongs to another attempt")
            if admission is not None:
                async with async_session_maker() as session:
                    execution_service = ConversationExecutionService(
                        session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                    )
                    if admission.run_start_token is None:
                        await execution_service.record_unclaimed_run_finished(
                            admission_id=admission.id,
                            now=datetime.now(UTC),
                        )
                    else:
                        await execution_service.record_run_finished(
                            admission_id=admission.id,
                            attempt_id=admission.run_start_token,
                            worker_started=admission.run_started_at is not None,
                            now=datetime.now(UTC),
                        )
                    await session.commit()
            with suppress(Exception):
                await record_scheduled_run_terminal_state(run_id=run_id, run_status=terminal_status)

        try:
            # New admitted work locks the same conversation before claiming a slot.
            async with async_session_maker() as session:
                conversation = await session.scalar(
                    select(Conversation)
                    .where(
                        col(Conversation.id) == conversation_id,
                        col(Conversation.org_id) == ctx.org_id,
                        col(Conversation.workspace_id) == ctx.workspace_id,
                    )
                    .with_for_update()
                )
                if conversation is None:
                    return
                await require_claim()
                if not await begin_resume_finalization(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    run_id=run_id,
                    claim_token=claim_token,
                    ttl_seconds=self._run_event_ttl_seconds,
                    lease_seconds=max(
                        1, int(config.get("lifecycle.stale_run_threshold_seconds", 180))
                    ),
                    cleanup_only=question_id is None or preserved_terminal_status is not None,
                ):
                    raise RunClaimLost("paused cleanup could not reserve finalization")
                async with shared_checkpointer() as cp:
                    pending = await cp.load_pending(conversation_id)
                    if pending is not None and (
                        pending[1] != run_id or pending[0].question_id != question_id
                    ):
                        raise RunClaimLost("paused cleanup does not own the current question")
                    await require_claim()
                    if not worker_never_started:
                        await _repair_dangling_tool_calls(conversation_id, expected_run_id=run_id)
                        await require_claim()
                    # Only a user cancel stamps aborted. A preserved completed
                    # or failed recovery must keep the outcome it already had.
                    # The marker has to land before mark_run_complete: append
                    # rejects a run whose completed_at is set.
                    if terminal_status == "cancelled":
                        await _record_user_stop_marker(conversation_id, run_id)
                    if not worker_never_started:
                        await require_claim()
                        await cp.mark_run_complete(conversation_id, run_id)
                        await require_claim()
                    if pending is not None:
                        assert question_id is not None
                        if not await cp.clear_pending_request_if_matches(
                            conversation_id, question_id=question_id, run_id=run_id
                        ):
                            raise RunClaimLost("paused question changed during cleanup")
                await require_claim()
                await self._steering_delivery.finalize_run(
                    run_id,
                    scope=SteeringRunScope(ctx.org_id, ctx.workspace_id, conversation_id),
                    cancel_uncommitted=True,
                )
                cleanup_ready = True
                if preserved_terminal_status is None:
                    await self._append_event(
                        run_id,
                        conversation_id,
                        DoneEvent(
                            timestamp=utc_isoformat(datetime.now(UTC)),
                            data={"cancelled": True, "reason": reason},
                        ),
                        claim_token=claim_token,
                    )
                    await update_run_meta(
                        self._redis,
                        prefix=self._key_prefix,
                        conversation_id=conversation_id,
                        run_id=run_id,
                        status="cancelled",
                        claim_token=claim_token,
                    )
                await session.commit()
            await finish_cancelled()
        except RunClaimLost:
            logger.warning(
                "Paused cleanup {} lost ownership; leaving reconciliation pending", run_id
            )
        except (Exception, asyncio.CancelledError):
            # A lost terminal reply must not turn completed cleanup into a 12-hour lock.
            with suppress(Exception, RunClaimLost):
                await require_claim()
                meta = await get_run_meta(self._redis, prefix=self._key_prefix, run_id=run_id)
                if cleanup_ready and meta is not None and meta.status == terminal_status:
                    await finish_cancelled()
                    return
            logger.exception("Paused cleanup {} failed; leaving reconciliation pending", run_id)

    async def _resolve_resume_context(self, *, ctx: RunContext, run_id: str) -> RunContext:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.conversation_execution import (
            ConversationExecutionService,
            ExecutionActorMismatchError,
            ExecutionConflictError,
            ExecutionRevokedError,
            RunExecutionBinding,
        )

        try:
            async with async_session_maker() as session:
                admitted = await ConversationExecutionService(
                    session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                ).resolve_run_continuation(
                    conversation_id=ctx.conversation_id,
                    run_id=run_id,
                    responding_user_id=ctx.user_id,
                )
                await session.commit()
        except ExecutionActorMismatchError as exc:
            raise ResumeActorMismatch("only the original execution actor may answer") from exc
        except (ExecutionConflictError, ExecutionRevokedError, LookupError) as exc:
            raise ResumeConflict("original execution cannot be resumed") from exc
        if admitted is None:
            return ctx
        start_token = admitted.admission.run_start_token
        assert start_token is not None
        return replace(
            ctx,
            user_id=admitted.admission.actor_user_id,
            trigger=admitted.execution.trigger,
            execution_ownership_lost=False,
            execution_finalization_acquired=False,
            execution=RunExecutionBinding(
                admission_id=admitted.admission.id,
                attempt_id=start_token,
                start_token=start_token,
                execution_generation=admitted.admission.execution_generation,
                execution=admitted.execution,
            ),
        )

    async def _force_cancel_hitl(
        self,
        conversation_id: str,
        old_run_id: str | None,
        *,
        scope: SteeringRunScope,
    ) -> None:
        """Silently cancel a paused HITL so a new run can start.

        Clears the DB pending request, backfills synthetic tool_results for
        the dangling tool_use, and tears down the Redis active-run lock.
        Emits a terminal DoneEvent so any live OutboundRunTailer exits
        cleanly instead of polling until TTL expiry.
        """
        from cubeplex.agents.checkpointer import shared_checkpointer

        async with shared_checkpointer() as cp:
            await cp.save_pending_request(conversation_id, None)

        await _repair_dangling_tool_calls(conversation_id)

        if old_run_id is not None:
            await self._steering_delivery.finalize_run(old_run_id, scope=scope)
            await update_run_meta(
                self._redis,
                prefix=self._key_prefix,
                run_id=old_run_id,
                status="cancelled",
            )
            await self._append_event(
                old_run_id,
                conversation_id,
                DoneEvent(
                    timestamp=datetime.now(UTC).isoformat(),
                    data={},
                ),
            )
            await clear_active_run(
                self._redis,
                prefix=self._key_prefix,
                conversation_id=conversation_id,
                run_id=old_run_id,
            )
            await expire_run_data(
                self._redis,
                prefix=self._key_prefix,
                run_id=old_run_id,
                ttl_seconds=self._run_event_ttl_seconds,
            )
        logger.info(
            "[RunManager] force-cancelled paused HITL for conversation {} (old run {})",
            conversation_id,
            old_run_id,
        )

    async def dispatch_cancel_steer(self, run_id: str, steer_id: str) -> str:
        agent = self._agents.get(run_id)
        agent_owns_claim = agent is not None and await self._agent_owns_current_resume_claim(
            run_id, agent
        )
        if agent_owns_claim:
            assert agent is not None
            receipt = agent.session.cancel_input(steer_id)
            buffered_cancelled = self._cancel_pre_execution_input(
                run_id,
                steer_id,
                retain_unmatched=receipt.status == "closed",
            )
            if receipt.status == "cancelled" or buffered_cancelled:
                return "cancelled"
            if receipt.status != "closed":
                return "not_found"
        elif await self._preparation_owns_current_resume_claim(
            run_id
        ) and self._cancel_pre_execution_input(run_id, steer_id):
            return "cancelled"
        await self._publish_control(run_id, "cancel_steer", steer_id=steer_id)
        return "published"

    async def notify_run_stop(self, run_id: str) -> None:
        """Wake cleanup after durable Stop; acceptance does not await worker teardown."""
        if self._signal_local_stop(run_id):
            return
        await self._publish_control(run_id, "cancel")

    async def dispatch_cancel(self, run_id: str, ack_timeout: float = 3.0) -> str:
        if run_id in self._tasks:
            await self.cancel_run(run_id)
            return "cancelled"

        fut: asyncio.Future[bool] = asyncio.get_running_loop().create_future()
        self._ack_waiters.setdefault(run_id, []).append(fut)
        try:
            await self._publish_control(run_id, "cancel")
            await asyncio.wait_for(fut, timeout=ack_timeout)
            return "cancelled"
        except TimeoutError:
            return "published"
        finally:
            waiters = self._ack_waiters.get(run_id)
            if waiters and fut in waiters:
                waiters.remove(fut)
                if not waiters:
                    self._ack_waiters.pop(run_id, None)

    async def _handle_control(self, data: dict[str, Any]) -> None:
        run_id = data.get("run_id")
        type_ = data.get("type")
        if not isinstance(run_id, str):
            return
        if type_ == "cancel":
            if run_id in self._tasks:
                await self.cancel_run(run_id)
                await self._publish_ack(run_id)
        elif type_ == "steer":
            agent = self._agents.get(run_id)
            agent_owns_claim = agent is not None and await self._agent_owns_current_resume_claim(
                run_id, agent
            )
            preparation_owns_claim = await self._preparation_owns_current_resume_claim(run_id)
            if not agent_owns_claim and not preparation_owns_claim:
                if run_id not in self._tasks or not await self._owns_current_resume_claim(run_id):
                    return
                ack_id = data.get("ack_id")
                if isinstance(ack_id, str):
                    await self._publish_ack(run_id, ack_id=ack_id, accepted=False)
                return
            input_id = data.get("steer_id") or str(uuid7())
            extra_metadata = data.get("metadata")
            msg_metadata = extra_metadata if isinstance(extra_metadata, dict) else None
            if (
                agent_owns_claim or preparation_owns_claim
            ) and self._consume_pre_execution_cancellation(run_id, input_id):
                accepted = True
            elif agent_owns_claim:
                assert agent is not None
                from cubeloop.providers.base import TextContent, UserMessage
                from cubeloop.session.input import InputEnvelope

                envelope_metadata = dict(msg_metadata or {})
                envelope_metadata["steer_id"] = input_id
                receipt = agent.session.submit_input(
                    InputEnvelope(
                        input_id=input_id,
                        message=UserMessage(
                            content=[TextContent(text=data.get("content") or "")],
                            metadata=envelope_metadata,
                        ),
                        mode="steer",
                    )
                )
                accepted = receipt.status in ("queued", "committed")
            else:
                accepted = False
            if not accepted and preparation_owns_claim:
                accepted = self._buffer_pre_execution_input(
                    run_id,
                    content=data.get("content") or "",
                    steer_id=input_id,
                    metadata=msg_metadata,
                )
            ack_id = data.get("ack_id")
            if isinstance(ack_id, str):
                await self._publish_ack(run_id, ack_id=ack_id, accepted=accepted)
        elif type_ == "cancel_steer":
            agent = self._agents.get(run_id)
            if agent is not None and await self._agent_owns_current_resume_claim(run_id, agent):
                steer_id = data.get("steer_id") or ""
                receipt = agent.session.cancel_input(steer_id)
                buffered_cancelled = self._cancel_pre_execution_input(
                    run_id,
                    steer_id,
                    retain_unmatched=receipt.status == "closed",
                )
                if receipt.status == "cancelled" or buffered_cancelled:
                    return
            if await self._preparation_owns_current_resume_claim(run_id):
                self._cancel_pre_execution_input(run_id, data.get("steer_id") or "")
        elif type_ == "steer_available":
            await self._steering_delivery.drain(run_id)
        elif type_ == "cancel_durable_steer":
            await self._steering_delivery.cancel_dispatched(
                run_id,
                data.get("steer_id") or "",
            )

    async def _owns_current_resume_claim(self, run_id: str) -> bool:
        local_claim = getattr(self, "_resume_claim_tokens", {}).get(run_id)
        return await self._claim_token_is_current(run_id, local_claim)

    def _register_agent_for_attempt(
        self,
        run_id: str,
        agent: Any,
        claim_token: str | None,
    ) -> None:
        self._agents[run_id] = agent
        registrations = getattr(self, "_agent_claim_tokens", None)
        if registrations is None:
            registrations = {}
            self._agent_claim_tokens = registrations
        registrations[run_id] = (agent, claim_token)

    def _set_preparing_claim(self, run_id: str, claim_token: str | None) -> None:
        preparing_claims = getattr(self, "_preparing_claim_tokens", None)
        if preparing_claims is None:
            preparing_claims = {}
            self._preparing_claim_tokens = preparing_claims
        preparing_claims[run_id] = claim_token

    def _remove_agent_for_attempt(self, run_id: str, agent: Any) -> None:
        if self._agents.get(run_id) is not agent:
            return
        self._agents.pop(run_id, None)
        getattr(self, "_agent_claim_tokens", {}).pop(run_id, None)
        getattr(self, "_hitl_channels", {}).pop(run_id, None)

    async def _agent_owns_current_resume_claim(self, run_id: str, agent: Any) -> bool:
        registration = getattr(self, "_agent_claim_tokens", {}).get(run_id)
        if registration is None:
            if run_id in getattr(self, "_resume_claim_tokens", {}):
                return False
            local_claim = None
        else:
            registered_agent, local_claim = registration
            if registered_agent is not agent:
                return False
        return await self._claim_token_is_current(run_id, local_claim)

    async def _preparation_owns_current_resume_claim(self, run_id: str) -> bool:
        if run_id not in getattr(self, "_preparing_runs", set()):
            return False
        preparing_claims = getattr(self, "_preparing_claim_tokens", {})
        if run_id in preparing_claims:
            local_claim = preparing_claims[run_id]
        else:
            local_claim = getattr(self, "_resume_claim_tokens", {}).get(run_id)
        return await self._claim_token_is_current(run_id, local_claim)

    async def _claim_token_is_current(self, run_id: str, local_claim: str | None) -> bool:
        from cubeplex.streams.hitl_resume import get_resume_claim_token

        distributed_claim = await get_resume_claim_token(
            self._redis,
            prefix=self._key_prefix,
            run_id=run_id,
        )
        return distributed_claim == local_claim

    async def _handle_ack(self, data: dict[str, Any]) -> None:
        run_id = data.get("run_id")
        if not isinstance(run_id, str):
            return
        ack_id = data.get("ack_id")
        waiter_key = ack_id if isinstance(ack_id, str) else run_id
        accepted = data.get("accepted") is not False
        for fut in self._ack_waiters.get(waiter_key, []):
            if not fut.done():
                fut.set_result(accepted)

    async def _subscribe_loop(self, channel: str, handler: Any, ready: asyncio.Event) -> None:
        import json

        backoff = 0.5
        while not self._control_stopping:
            pubsub = self._redis.pubsub()
            try:
                await pubsub.subscribe(channel)
                ready.set()
                backoff = 0.5
                async for msg in pubsub.listen():
                    if self._control_stopping:
                        break
                    if msg.get("type") != "message":
                        continue
                    try:
                        await handler(json.loads(msg["data"]))
                    except Exception:
                        logger.opt(exception=True).warning("control handler error on {}", channel)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.opt(exception=True).warning(
                    "control listener {} dropped; reconnecting", channel
                )
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 5.0)
            finally:
                with suppress(Exception):
                    await pubsub.aclose()  # type: ignore[no-untyped-call]

    async def start_control_listeners(self, ready_timeout: float = 5.0) -> None:
        self._control_stopping = False
        steering_delivery = getattr(self, "_steering_delivery", None)
        if steering_delivery is not None:
            steering_delivery.start()
        ctrl_ready = asyncio.Event()
        ack_ready = asyncio.Event()
        self._control_tasks = [
            asyncio.create_task(
                self._subscribe_loop(self._control_channel, self._handle_control, ctrl_ready),
                name="run-control-listener",
            ),
            asyncio.create_task(
                self._subscribe_loop(self._ack_channel, self._handle_ack, ack_ready),
                name="run-control-ack-listener",
            ),
        ]
        try:
            await asyncio.wait_for(
                asyncio.gather(ctrl_ready.wait(), ack_ready.wait()), timeout=ready_timeout
            )
        except TimeoutError:
            # Don't fail startup: single-instance deployments don't need pub/sub
            # at all (control runs via the local fast-path), and a transient Redis
            # blip shouldn't block boot. But don't fail *silently* either — the
            # listeners keep retrying in the background (_subscribe_loop), so a
            # persistent failure here (e.g. Redis ACL/connectivity) means
            # cross-instance cancel/steer is degraded until they connect.
            logger.warning(
                "Run-control pub/sub listeners not subscribed within {}s; "
                "cross-instance cancel/steer degraded until they connect "
                "(listeners keep retrying in the background)",
                ready_timeout,
            )

    def start_stop_recovery(self) -> None:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.streams.recovery import StoppedRunRecovery

        if self._stop_recovery_task is not None and not self._stop_recovery_task.done():
            return
        self._stop_recovery_task = asyncio.create_task(
            StoppedRunRecovery(async_session_maker, self.recover_stopped_run).run(),
            name="persisted-stop-recovery",
        )

    async def stop_stop_recovery(self) -> None:
        if self._stop_recovery_task is not None:
            self._stop_recovery_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._stop_recovery_task
            self._stop_recovery_task = None

    async def stop_control_listeners(self) -> None:
        await self.stop_stop_recovery()
        self._control_stopping = True
        for t in self._control_tasks:
            t.cancel()
        for t in self._control_tasks:
            with suppress(asyncio.CancelledError):
                await t
        self._control_tasks = []
        steering_delivery = getattr(self, "_steering_delivery", None)
        if steering_delivery is not None:
            await steering_delivery.stop()

    async def drain(self, timeout_seconds: float) -> None:
        """Wait for in-flight runs to finish, then return.

        On timeout, cancels residual tasks via ``cancel_all`` (which lets
        the per-task cancel path mark status=cancelled and write an
        ``error`` event before the lock is released).

        Logs a status line on entry when there's anything to wait for, plus
        a progress line every 30 seconds while waiting.
        """
        # Best-effort: stop background consolidation and reflection tasks first,
        # regardless of whether any run tasks remain (drain returns early below
        # when _tasks is empty).
        for t in list(self._consolidation_tasks) + list(self._reflection_tasks):
            t.cancel()
        for t in list(self._consolidation_tasks) + list(self._reflection_tasks):
            with suppress(asyncio.CancelledError, asyncio.TimeoutError):
                await asyncio.wait_for(t, timeout=2.0)

        if self._tasks_empty.is_set():
            return

        logger.info(
            "Draining {} in-flight run(s) (timeout {}s)",
            len(self._tasks),
            timeout_seconds,
        )
        progress_task = asyncio.create_task(self._log_drain_progress())
        try:
            await asyncio.wait_for(self._tasks_empty.wait(), timeout=timeout_seconds)
        except TimeoutError:
            logger.warning(
                "Drain timeout after {}s, cancelling {} residual run(s): {}",
                timeout_seconds,
                len(self._tasks),
                sorted(self._tasks),
            )
            await self.cancel_all()
        finally:
            progress_task.cancel()
            with suppress(asyncio.CancelledError):
                await progress_task

    async def _log_drain_progress(self) -> None:
        try:
            while True:
                await asyncio.sleep(30)
                if self._tasks:
                    logger.info("Still draining: {} run(s) remaining", len(self._tasks))
        except asyncio.CancelledError:
            return

    async def _require_execution_slot(self, ctx: RunContext, run_id: str) -> None:
        if ctx.execution is None:
            return
        if ctx.execution_ownership_lost or not await run_claim_matches(
            self._redis,
            prefix=self._key_prefix,
            conversation_id=ctx.conversation_id,
            run_id=run_id,
            claim_token=ctx.execution.attempt_id,
        ):
            ctx.execution_ownership_lost = True
            raise RunClaimLost("execution slot belongs to another attempt")

    async def _begin_execution_finalization(self, ctx: RunContext, run_id: str) -> None:
        self._protect_cleanup(run_id)
        if ctx.execution is None:
            return
        from cubeplex.config import config
        from cubeplex.streams.hitl_resume import begin_resume_finalization

        await self._require_execution_slot(ctx, run_id)
        if ctx.execution_finalization_acquired:
            return
        if not await begin_resume_finalization(
            self._redis,
            prefix=self._key_prefix,
            conversation_id=ctx.conversation_id,
            run_id=run_id,
            claim_token=ctx.execution.attempt_id,
            ttl_seconds=self._run_event_ttl_seconds,
            lease_seconds=max(1, int(config.get("lifecycle.stale_run_threshold_seconds", 180))),
        ):
            ctx.execution_ownership_lost = True
            raise RunClaimLost("execution finalization claim was replaced")
        ctx.execution_finalization_acquired = True

    async def _require_execution_authority(self, ctx: RunContext, run_id: str) -> None:
        if ctx.execution is None:
            return
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.conversation_execution import (
            ConversationExecutionService,
            ExecutionRevokedError,
        )

        await self._require_execution_slot(ctx, run_id)
        try:
            async with async_session_maker() as session:
                await ConversationExecutionService(
                    session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                ).require_run_authority(
                    admission_id=ctx.execution.admission_id,
                    attempt_id=ctx.execution.start_token,
                )
        except (ExecutionRevokedError, LookupError) as exc:
            raise asyncio.CancelledError("execution was revoked before finalization") from exc

    async def _owned_terminal_status(self, ctx: RunContext, run_id: str) -> str | None:
        if ctx.execution is None:
            return None
        await self._require_execution_slot(ctx, run_id)
        meta = await get_run_meta(self._redis, prefix=self._key_prefix, run_id=run_id)
        if meta is not None and meta.status != "running":
            return meta.status
        return None

    async def _record_execution_terminal_outcome(self, ctx: RunContext, status: str) -> bool:
        if ctx.execution is None:
            return True
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.conversation_execution import (
            RUN_TERMINAL_STATUSES,
            ConversationExecutionService,
        )

        if status not in RUN_TERMINAL_STATUSES:
            return False
        async with async_session_maker() as session:
            recorded = await ConversationExecutionService(
                session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
            ).record_run_terminal_outcome(
                admission_id=ctx.execution.admission_id,
                attempt_id=ctx.execution.start_token,
                status=status,
                now=datetime.now(UTC),
            )
            if recorded:
                await session.commit()
                AGENT_RUNS_FINISHED.labels(outcome=status).inc()
            return recorded

    async def _require_reflection_authority(
        self, ctx: RunContext, run_id: str, *, session: AsyncSession | None = None
    ) -> None:
        if ctx.execution is None:
            return
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.conversation_execution import (
            ConversationExecutionService,
            ExecutionRevokedError,
        )

        if session is None:
            async with async_session_maker() as owned_session:
                await self._require_reflection_authority(ctx, run_id, session=owned_session)
            return
        if ctx.execution_ownership_lost or not await completed_run_claim_matches(
            self._redis,
            prefix=self._key_prefix,
            conversation_id=ctx.conversation_id,
            run_id=run_id,
            claim_token=ctx.execution.attempt_id,
        ):
            raise asyncio.CancelledError("reflection completion proof was lost")
        try:
            await ConversationExecutionService(
                session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
            ).require_reflection_authority(
                admission_id=ctx.execution.admission_id,
                attempt_id=ctx.execution.start_token,
            )
        except (ExecutionRevokedError, LookupError) as exc:
            raise asyncio.CancelledError("reflection authority was revoked") from exc

    async def _record_user_cancel(
        self, *, run_id: str, conversation_id: str, ctx: RunContext | None = None
    ) -> None:
        """Mark a user-stopped run cancelled. Do not publish an ErrorEvent.

        Cancel is a status. The transcript marker (an empty assistant with
        ``stop_reason=aborted``) is what the chat chip reads after refresh.
        An ``internal_error`` here is what the chat UI used to render as
        "Reply failed / Run cancelled".
        """
        from cubeplex.schedules.completion_hook import record_scheduled_run_terminal_state

        claim_token = ctx.execution.attempt_id if ctx is not None and ctx.execution else None
        claim_kwargs: _RunMetaClaimKwargs = (
            {"conversation_id": conversation_id, "claim_token": claim_token}
            if claim_token is not None
            else {}
        )
        if claim_token is not None:
            assert ctx is not None
            owned = await self._owned_terminal_status(ctx, run_id)
            # failed (or any other finished status) must not be relabeled as a
            # user stop. cancelled still gets a marker: the first attempt may
            # have stored the status and lost the transcript write.
            if owned not in (None, "cancelled"):
                return
            if owned is None:
                await self._begin_execution_finalization(ctx, run_id)
                with suppress(Exception):
                    await _repair_dangling_tool_calls(conversation_id)
            await _record_user_stop_marker(conversation_id, run_id)
            if owned == "cancelled":
                return
        await update_run_meta(
            self._redis,
            prefix=self._key_prefix,
            run_id=run_id,
            status="cancelled",
            **claim_kwargs,
        )
        await record_scheduled_run_terminal_state(run_id=run_id, run_status="cancelled")
        if claim_token is None:
            with suppress(Exception):
                await _repair_dangling_tool_calls(conversation_id)
            await _record_user_stop_marker(conversation_id, run_id)

    async def _append_event(
        self,
        run_id: str,
        conversation_id: str,
        event: AgentEvent,
        *,
        claim_token: str | None = None,
    ) -> str:
        payload = event.model_dump()
        ensure_event_fits(payload)
        return await append_run_event(
            self._redis,
            prefix=self._key_prefix,
            run_id=run_id,
            conversation_id=conversation_id,
            payload=payload,
            ttl_seconds=self._run_event_ttl_seconds,
            maxlen=self._run_stream_max_events,
            **({"claim_token": claim_token} if claim_token is not None else {}),
        )

    async def _append_error(
        self,
        run_id: str,
        conversation_id: str,
        message: str | None = None,
        details: str | None = None,
        *,
        exc: BaseException | None = None,
        error_code: ErrorCode | None = None,
        params: dict[str, Any] | None = None,
        claim_token: str | None = None,
    ) -> None:
        """Publish a classified ErrorEvent on the run's SSE stream.

        Callers can pass:
          - ``exc``: classify the exception and emit code/params/details.
          - ``error_code`` + ``params``: emit a known code with explicit params
            (used by paths that already know what went wrong).
          - Legacy positional ``message`` / ``details``: emit an
            ``internal_error`` event with the literal message.
        """

        if exc is not None:
            code, classified_params = classify_exception(exc, **(params or {}))
            final_params = classified_params
            final_message = message or english_fallback(code, final_params)
            final_details = details or str(exc)
        elif error_code is not None:
            code = error_code
            final_params = params or {}
            final_message = message or english_fallback(code, final_params)
            final_details = details or final_message
        else:
            code = ErrorCode.internal_error
            final_params = params or {}
            final_message = message or english_fallback(code, final_params)
            final_details = details or final_message

        error_event = ErrorEvent(
            timestamp=datetime.now(UTC).isoformat(),
            data={
                "error_code": code.value,
                "params": final_params,
                "message": final_message,
                "details": final_details,
            },
        )
        await self._append_event(
            run_id,
            conversation_id,
            error_event,
            **({"claim_token": claim_token} if claim_token is not None else {}),
        )

    async def _run_cubeloop_path(
        self,
        *,
        ctx: RunContext,
        run_id: str,
        conversation_id: str,
        content: str,
        attachments: list[str],
        effective_system_prompt: str,
        publish_stream_event: Any,
        flush_citation_buffer: Any,
        citation_buffers: dict[str | None, str],
        sandbox: Any | None = None,
        skill_catalog: Any | None = None,
        catalog_session: Any | None = None,
        trigger: str = "interactive",
        extra_ref_holder: dict[str, Any] | None = None,
        model_key: str | None = None,
        reasoning: ReasoningControl | None = None,
        input_metadata: dict[str, Any] | None = None,
        memory_enabled: bool = True,
    ) -> str:
        """Execute a single user turn through the cubeloop runtime.

        Builds a cubeloop.Provider + cubeloop.Agent, attaches the host Session
        consumer, then executes a prompt request. Each AgentEvent is translated
        into a cubeplex AgentEvent schema object and forwarded to
        ``publish_stream_event``; the rest of _execute_run (DoneEvent,
        update_run_meta, etc.) consumes the resulting turn_usage and citation
        buffers.

        Tools wired (M2.5):
          - no-DI builtin tools (calculator, datetime)
          - view_images (per-request DI: org_id, workspace_id, objectstore, capabilities)
          - memory CRUD tools (service factory per-request)
          - load_skill (catalog + workspace/org)
          - MCP tools (workspace-enabled HTTP MCP servers)
        """
        from cubeplex.agents.checkpointer import shared_checkpointer
        from cubeplex.agents.stream import StreamConverter
        from cubeplex.middleware.citations.counter import citation_counter_var

        # extra_ref late-binding: compaction and todo both need access to the
        # Session's state context, which is only available after agent build.
        # The holder is passed in from _execute_run so the outer except block
        # can read model/provider/context_window when we raise from here.
        if extra_ref_holder is None:
            extra_ref_holder = {}
        extra_ref_holder.setdefault("extra", None)
        claim_kwargs: _ClaimTokenKwargs = (
            {"claim_token": ctx.execution.attempt_id} if ctx.execution else {}
        )

        async with shared_checkpointer() as cp:
            with suppress(Exception):
                await self._append_event(
                    run_id,
                    conversation_id,
                    StatusEvent(
                        timestamp=datetime.now(UTC).isoformat(),
                        data={"phase": "loading_tools"},
                    ),
                    **claim_kwargs,
                )
            # all_tools is part of the factory contract for future callers
            # (e.g. T8/T10) but the prompt path doesn't need it directly —
            # the agent already has the tools bound at construction time.
            agent, _all_tools, sandbox_hitl_channel = await self._build_agent_for_conversation(
                ctx=ctx,
                conversation_id=conversation_id,
                run_id=run_id,
                cp=cp,
                sandbox=sandbox,
                skill_catalog=skill_catalog,
                catalog_session=catalog_session,
                effective_system_prompt=effective_system_prompt,
                extra_ref_holder=extra_ref_holder,
                publish_stream_event=publish_stream_event,
                trigger=trigger,
                model_key=model_key,
                reasoning=reasoning,
                memory_enabled=memory_enabled,
            )
            extra_ref_holder["steering_agent"] = agent
            # Register as soon as the Agent exists so steers received during
            # checkpoint, memory, or attachment preparation enter its pending
            # input queue instead of being dropped by the control listener.
            self._register_agent_for_attempt(
                run_id, agent, ctx.execution.attempt_id if ctx.execution is not None else None
            )
            if sandbox_hitl_channel is not None:
                self._hitl_channels[run_id] = sandbox_hitl_channel
            checkpoint = await agent.session.load_checkpoint()
            if checkpoint is not None and checkpoint.messages:
                _counter = citation_counter_var.get()
                if _counter is not None:
                    await _counter.seed_from_messages(checkpoint.messages)

            # Middleware keeps one stable reference while Session restores
            # messages and extra together through its public checkpoint API.
            extra_ref_holder["extra"] = agent.session.state_context

            from cubeloop.agent.types import AgentStartEvent as _AgentStartEvent
            from cubeloop.agent.types import MessageEndEvent as _MsgEndEvent
            from cubeloop.providers.base import UserMessage as _UserMsg

            _user_msg_seen = 0
            _background_initial = bool(
                input_metadata is not None and input_metadata.get("source") == "background_task"
            )
            from cubeplex.streams.steering_delivery import SteeringRunScope

            steering_scope = SteeringRunScope(
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                conversation_id=conversation_id,
            )

            async def _on_checkpoint_input(input_id: str) -> None:
                await self._steering_delivery.acknowledge_injected(
                    run_id,
                    input_id,
                    scope=steering_scope,
                )

            await self._steering_delivery.register_and_drain(
                run_id=run_id,
                scope=steering_scope,
                session=agent.session,
                claim_token=ctx.execution.attempt_id if ctx.execution is not None else None,
                input_gate_open=not _background_initial,
            )
            auto_detach = _build_auto_detach_listener(agent)
            # One per-run StreamConverter so progressive `deferred_tool_call`
            # unwrap can stitch deltas across events; without persistent state
            # we couldn't peel the wrapper JSON as it streams.
            stream_converter = StreamConverter()
            tool_heartbeat = _InFlightToolHeartbeat(
                self._redis,
                prefix=self._key_prefix,
                run_id=run_id,
                conversation_id=conversation_id,
                ttl_seconds=self._run_event_ttl_seconds,
                claim_token=ctx.execution.attempt_id if ctx.execution is not None else None,
            )

            async def _on_event(evt: Any, _signal: Any = None) -> None:
                await self._require_execution_slot(ctx, run_id)
                # auto_detach must run FIRST so HitlRequestEvent triggers
                # detach before the SSE conversion below.
                _log_tool_start(run_id, evt)
                tool_heartbeat.observe(evt)
                if isinstance(evt, _AgentStartEvent):
                    if not _background_initial:
                        await self._drain_pre_execution_inputs(run_id, agent.session)
                        await self._steering_delivery.drain(run_id)
                auto_detach(evt, _signal)
                nonlocal _user_msg_seen
                if isinstance(evt, _MsgEndEvent) and isinstance(evt.message, _UserMsg):
                    _user_msg_seen += 1
                    notice_id = (evt.message.metadata or {}).get("notice_id")
                    if isinstance(notice_id, str) and notice_id.startswith("scmw-"):
                        await _mark_sandbox_wake_delivered(notice_id)
                    if _user_msg_seen == 1:
                        if _background_initial and ctx.execution is not None:
                            _initial_input_id = (evt.message.metadata or {}).get("input_id")
                            if isinstance(notice_id, str) and isinstance(_initial_input_id, str):
                                committed = await self._acknowledge_background_notice_checkpoint(
                                    ctx=ctx,
                                    conversation_id=conversation_id,
                                    run_id=run_id,
                                    attempt_id=ctx.execution.attempt_id,
                                    notice_id=notice_id,
                                    input_id=_initial_input_id,
                                    content=content,
                                )
                                if committed:
                                    await self._drain_pre_execution_inputs(run_id, agent.session)
                                    await self._steering_delivery.open_input_gate(run_id)
                        return  # seed prompt — already shown optimistically
                    if isinstance(notice_id, str) and notice_id.startswith("scmd-"):
                        await _mark_sandbox_notice_delivered(notice_id)
                for d in stream_converter.convert_agent_event(evt):
                    sse_event = cubeloop_dict_to_agent_event(
                        d,
                        datetime.now(UTC).isoformat(),
                        actor_user_id=ctx.user_id,
                        actor_display_name=ctx.sender_display_name,
                    )
                    if sse_event is not None:
                        await publish_stream_event(sse_event, None)

            # Compute relevance-memory snapshot before the agent loop starts
            # and bake it into the UserMessage metadata so MemoryMiddleware
            # can prepend the rendered snapshot text during transform_context.
            # Baking the snapshot at append-time (rather than re-deriving it
            # on replay) is what keeps the historical prefix byte-stable for
            # prompt caching — see backend/docs/prompt-cache-discipline.md.
            import time as _time

            from cubeloop.providers.base import TextContent as _TextContent
            from cubeloop.providers.base import UserMessage as _UserMessage

            from cubeplex.middleware.memory import compute_relevance_snapshot as _compute_snap

            _user_msg_metadata: dict[str, Any] = dict(input_metadata or {})
            if memory_enabled and not ctx.is_group_chat:
                try:
                    _mem_repo_factory = extra_ref_holder.get("mem_repo_factory")
                    if _mem_repo_factory is not None:
                        async with _mem_repo_factory() as _snap_repo:
                            _snapshot = await _compute_snap(_snap_repo)
                        if _snapshot is not None:
                            _user_msg_metadata["memory_snapshot"] = _snapshot
                except Exception as _snap_exc:
                    logger.warning("Failed to compute relevance snapshot: {}", _snap_exc)

            # Build attachment metadata blocks and inject into user message so
            # AttachmentHintMiddleware can render the [Attachments] hint.
            if attachments:
                await _stage_run_attachments(
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    conversation_id=conversation_id,
                    attachment_ids=attachments,
                    sandbox=sandbox,
                )

                try:
                    _att_blocks = await _build_attachment_content_blocks(
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                        conversation_id=conversation_id,
                        attachment_ids=attachments,
                        sandbox_available=sandbox is not None,
                    )
                    if _att_blocks:
                        _user_msg_metadata["attachments"] = _att_blocks
                except Exception as _att_exc:
                    logger.warning(
                        "Failed to build attachment blocks for cubeloop run: {}", _att_exc
                    )

            # Stamp on every message (1:1 included) so a later 1:1→group
            # conversion attributes past messages; UI gates display on group.
            if ctx.sender_display_name:
                _user_msg_metadata["sender_user_id"] = ctx.user_id
                _user_msg_metadata["sender_display_name"] = ctx.sender_display_name

            effective_topic_id = ctx.topic_id
            topic_title = ctx.topic_title

            if not effective_topic_id or not topic_title:
                try:
                    from cubeplex.db.engine import async_session_maker
                    from cubeplex.models.conversation import Conversation
                    from cubeplex.models.topic import Topic

                    async with async_session_maker() as _t_session:
                        if not effective_topic_id:
                            _conv_obj = await _t_session.get(Conversation, conversation_id)
                            if _conv_obj and _conv_obj.topic_id:
                                effective_topic_id = _conv_obj.topic_id
                        if effective_topic_id and not topic_title:
                            _t_obj = await _t_session.get(Topic, effective_topic_id)
                            topic_title = _t_obj.title if _t_obj else None
                except Exception as _t_exc:
                    logger.warning("Failed to lazily resolve topic context: {}", _t_exc)

            if effective_topic_id and topic_title:
                _user_msg_metadata["topic_context"] = {
                    "topic_id": effective_topic_id,
                    "topic_title": topic_title,
                }

            _user_msg = _UserMessage(
                content=[_TextContent(text=content)],
                timestamp=_time.time(),
                metadata=_user_msg_metadata,
            )

            await self._bump_topic_activity(ctx)
            # Attach the process-level Tracer to this run via cubeloop's
            # best-effort scope: it swallows every tracing fault (attach,
            # detach, flush) so tracing can never break the run, and is a
            # no-op when tracing is disabled (tracer is None).
            from cubeloop.tracing import trace, tracing_context

            tracer = getattr(self._app.state, "tracer", None)
            # Stamp the run's identity onto the trace spans (recorder writes
            # these as cubeloop.metadata.* on the invoke_agent span). Skip None
            # and stringify so OTel attribute typing is always satisfied.
            _trace_meta = {
                k: str(v)
                for k, v in (
                    ("conversation_id", conversation_id),
                    ("user_id", ctx.user_id),
                    ("org_id", ctx.org_id),
                    ("workspace_id", ctx.workspace_id),
                )
                if v is not None
            }
            final_status: str = "completed"
            projection_error: BaseException | None = None
            with suppress(Exception):
                await self._append_event(
                    run_id,
                    conversation_id,
                    StatusEvent(
                        timestamp=datetime.now(UTC).isoformat(),
                        data={"phase": "starting"},
                    ),
                    **claim_kwargs,
                )
            try:
                with tracing_context(metadata=_trace_meta):
                    # flush="background": span export must not gate the
                    # turn's DoneEvent (it added seconds to the tail against
                    # a slow OTLP collector); lifespan's tracer.shutdown()
                    # settles pending flushes.
                    async with trace(tracer, agent, flush="background"):
                        # Pass cubeplex's run_id so cubeloop stamps it onto
                        # cubepi_messages.run_id (instead of generating its own).
                        # Aligns the cubeloop message ledger with cubeplex's redis
                        # run-meta, SSE streams, and billing_llm_events.
                        from cubeloop.session.types import PromptExecutionRequest

                        from cubeplex.streams.execution_adapter import (
                            execute_session,
                            host_projection_error,
                            require_host_success,
                        )

                        result = await execute_session(
                            session=agent.session,
                            request=PromptExecutionRequest(
                                run_id=run_id,
                                attempt_id=ctx.execution.attempt_id
                                if ctx.execution is not None
                                else str(uuid7()),
                                message=_user_msg,
                            ),
                            on_agent_event=_on_event,
                            on_checkpoint_input=_on_checkpoint_input,
                        )
                        projection_error = host_projection_error(result)
                        if projection_error is not None:
                            logger.warning(
                                "host event projection failed for run {}: {}",
                                run_id,
                                projection_error,
                            )
                        final_status = require_host_success(result)
                        if (
                            input_metadata is not None
                            and input_metadata.get("source") == "background_task"
                            and ctx.execution is not None
                        ):
                            _notice_id = input_metadata.get("notice_id")
                            _input_id = input_metadata.get("input_id")
                            if isinstance(_notice_id, str) and isinstance(_input_id, str):
                                await self._acknowledge_background_notice_checkpoint(
                                    ctx=ctx,
                                    conversation_id=conversation_id,
                                    run_id=run_id,
                                    attempt_id=ctx.execution.attempt_id,
                                    notice_id=_notice_id,
                                    input_id=_input_id,
                                    content=content,
                                )
                        await self._require_execution_authority(ctx, run_id)
                        await self._begin_execution_finalization(ctx, run_id)
            except BaseException as _run_exc:
                raise
            else:
                # --- Out-of-band reflection trigger ---
                # Spawn a detached task that runs a small reflection agent
                # to decide whether memory_save / memory_update calls are
                # warranted for this turn. Fire-and-forget — never blocks
                # or raises into the main run path. Provider / factory /
                # memory_service_factory are stashed by the agent factory
                # via extra_ref_holder (T7); reuse them rather than
                # re-resolving.
                def _last_assistant_text(messages: list[Any]) -> str | None:
                    from cubeloop.providers.base import AssistantMessage, TextContent

                    for msg in reversed(messages):
                        if isinstance(msg, AssistantMessage):
                            parts: list[str] = []
                            for c in msg.content:
                                if isinstance(c, TextContent):
                                    parts.append(c.text)
                            return "\n".join(parts).strip() or None
                    return None

                def _stringify_user_msg(msg: Any) -> str:
                    if isinstance(msg, str):
                        return msg
                    from cubeloop.providers.base import TextContent

                    content = getattr(msg, "content", None)
                    if isinstance(content, str):
                        return content
                    if isinstance(content, list):
                        parts_s = [c.text for c in content if isinstance(c, TextContent)]
                        return "\n".join(parts_s).strip()
                    return ""

                try:
                    from cubeplex.db.engine import (
                        async_session_maker as _ue_session_maker,
                    )
                    from cubeplex.repositories.user_event import UserEventRepository
                    from cubeplex.services.reflection_runner import (
                        ReflectionInput,
                        ReflectionRunner,
                        ReflectionTurn,
                        turn_contains_background_notice,
                    )
                    from cubeplex.services.user_event import UserEventService
                    from cubeplex.tools.builtin.memory import create_memory_tools

                    _bus = getattr(self._app.state, "user_event_bus", None)
                    _memory_service_factory = extra_ref_holder.get("memory_service_factory")
                    _provider_ref = extra_ref_holder.get("provider")
                    _snap_ref = extra_ref_holder.get("llm_snapshot")
                    if not memory_enabled:
                        logger.debug(
                            "skipping reflection for run_id={}: workspace memory disabled",
                            run_id,
                        )
                    elif (
                        _memory_service_factory is None
                        or _provider_ref is None
                        or _snap_ref is None
                    ):
                        logger.debug(
                            "skipping reflection for run_id={}: memory tools not available",
                            run_id,
                        )
                    elif turn_contains_background_notice(
                        agent.state.messages,
                        run_id,
                    ):
                        logger.debug(
                            "skipping reflection for run_id={}: background task input",
                            run_id,
                        )
                    elif _bus is not None:
                        _owner_task = asyncio.current_task()

                        def _make_reflection_agent(_inp: ReflectionInput) -> Any:
                            from cubeloop import Agent

                            from cubeplex.llm.config import ModelCost
                            from cubeplex.middleware.cost import (
                                CostMiddleware as _ReflCostMw,
                            )
                            from cubeplex.prompts.reflection_system import (
                                REFLECTION_SYSTEM_PROMPT,
                            )
                            from cubeplex.services.reflection_model import (
                                resolve_reflection_model,
                            )

                            _refl_memory_factory = _memory_service_factory
                            if ctx.execution is not None:
                                _refl_memory_factory = partial(
                                    _memory_service_factory,
                                    authorize_transaction=lambda session: (
                                        self._require_reflection_authority(
                                            ctx, run_id, session=session
                                        )
                                    ),
                                )
                            _mem_tools = create_memory_tools(
                                service_factory=_refl_memory_factory,
                                conversation_id=_inp.conversation_id,
                                run_id=_inp.run_id,
                                max_creates=2,
                            )

                            def _refl_price_lookup(
                                provider_name_: str, model_id_: str
                            ) -> ModelCost | None:
                                assert _snap_ref is not None  # narrowed above
                                pcfg = _snap_ref.providers.get(provider_name_)
                                if pcfg is None:
                                    return None
                                for m in pcfg.models:
                                    if m.id == model_id_:
                                        cost: ModelCost | None = m.cost
                                        return cost
                                return None

                            # Prefer task_routing["memory"] (admin presets page);
                            # falls back to summarize routing, then org default.
                            # Only if snapshot resolution fails use the chat model.
                            assert _snap_ref is not None
                            from cubeplex.llm.builder import build_bound_model

                            _refl_model = resolve_reflection_model(
                                _snap_ref,
                                fallback_model=build_bound_model(
                                    _snap_ref,
                                    f"{extra_ref_holder['provider_name']}/{extra_ref_holder['model_id']}",
                                ),
                                run_id=run_id,
                            )

                            _refl_mw: list[Any] = [
                                _ReflCostMw(
                                    org_id=ctx.org_id,
                                    workspace_id=ctx.workspace_id,
                                    user_id=ctx.user_id,
                                    conversation_id=_inp.conversation_id,
                                    price_lookup=_refl_price_lookup,
                                )
                            ]
                            if ctx.execution is not None:
                                from cubeplex.middleware.execution_authority import (
                                    ExecutionAuthorityMiddleware,
                                )

                                _refl_mw.insert(
                                    0,
                                    ExecutionAuthorityMiddleware(
                                        require_authority=lambda: (
                                            self._require_reflection_authority(ctx, run_id)
                                        ),
                                    ),
                                )

                            return Agent(
                                model=_refl_model,
                                system_prompt=REFLECTION_SYSTEM_PROMPT,
                                tools=_mem_tools,
                                middleware=_refl_mw,
                            )

                        async def _run_reflection(
                            agent_ref: Any = agent,
                            user_msg_ref: Any = _user_msg,
                            bus: Any = _bus,
                            agent_factory: Any = _make_reflection_agent,
                        ) -> None:
                            if ctx.execution is not None:
                                # Reflection is postprocessing, not a reason to hold a run open.
                                assert _owner_task is not None
                                try:
                                    await asyncio.shield(_owner_task)
                                    await self._require_reflection_authority(ctx, run_id)
                                except Exception:
                                    logger.opt(exception=True).warning(
                                        "reflection: completion could not be verified for {}",
                                        run_id,
                                    )
                                    return
                            try:
                                await asyncio.wait_for(agent_ref.wait_for_idle(), timeout=10.0)
                            except (TimeoutError, Exception):
                                logger.warning(
                                    "reflection: agent not idle within 10s, skipping run_id={}",
                                    run_id,
                                )
                                return
                            last_assistant = _last_assistant_text(agent_ref.state.messages)
                            if not last_assistant:
                                return
                            user_msg_text = _stringify_user_msg(user_msg_ref)
                            # Load the user's active personal memory so the reflection agent
                            # knows what's already stored before deciding what to save.
                            _existing_items: list[tuple[str, str, str]] = []
                            try:
                                from cubeplex.models.memory import MemoryScope, MemoryStatus
                                from cubeplex.repositories.memory import MemoryRepository

                                async with _ue_session_maker() as _mem_session:
                                    _mem_repo = MemoryRepository(
                                        _mem_session,
                                        user_id=ctx.user_id,
                                        org_id=ctx.org_id,
                                        workspace_id=ctx.workspace_id,
                                    )
                                    _personal = await _mem_repo.list(
                                        scope=MemoryScope.PERSONAL,
                                        status=MemoryStatus.ACTIVE,
                                        order_by_recent=True,
                                        limit=40,
                                    )
                                _existing_items = [
                                    (m.id, m.type.value, m.content) for m in _personal
                                ]
                            except Exception:
                                logger.opt(exception=True).warning(
                                    "reflection: failed to load existing memory for run_id={}",
                                    run_id,
                                )

                            # Locate the original user message by identity so
                            # tool summaries include calls before mid-run steers.
                            _user_start: int | None = None
                            for _mi, _mm in enumerate(agent_ref.state.messages):
                                if _mm is user_msg_ref:
                                    _user_start = _mi
                                    break

                            inp = ReflectionInput(
                                conversation_id=conversation_id,
                                run_id=run_id,
                                user_id=ctx.user_id,
                                workspace_id=ctx.workspace_id,
                                turn=ReflectionTurn(
                                    user_message=user_msg_text,
                                    assistant_message=last_assistant,
                                    tool_summaries=_extract_tool_summaries(
                                        agent_ref.state.messages,
                                        from_idx=_user_start,
                                    ),
                                ),
                                existing_memory_items=_existing_items,
                            )
                            async with _ue_session_maker() as _session:
                                _repo = UserEventRepository(_session)
                                _svc = UserEventService(repo=_repo, bus=bus)
                                _runner = ReflectionRunner(
                                    user_event_service=_svc,
                                    agent_factory=agent_factory,
                                )
                                await _runner.reflect(inp)

                        _refl_task = asyncio.create_task(
                            _run_reflection(), name=f"reflection:{run_id}"
                        )
                        self._reflection_tasks.add(_refl_task)
                        _refl_task.add_done_callback(self._reflection_tasks.discard)
                except Exception:
                    logger.opt(exception=True).warning(
                        "failed to schedule reflection for run_id={}", run_id
                    )

                # Only this completed run's request is stale; never erase a replacement.
                if final_status == "completed":
                    pending = await cp.load_pending(conversation_id)
                    if pending is not None and pending[1] == run_id:
                        await cp.clear_pending_request_if_matches(
                            conversation_id,
                            question_id=pending[0].question_id,
                            run_id=run_id,
                        )
            finally:
                # Stop accepting steers for this run before tearing down.
                tool_heartbeat.stop()
                self._remove_agent_for_attempt(run_id, agent)

        for agent_key in list(citation_buffers):
            await flush_citation_buffer(agent_key, agent_key)
        if projection_error is not None and final_status != "paused_hitl":
            raise projection_error
        return final_status

    async def _run_cubeloop_respond_path(
        self,
        *,
        ctx: RunContext,
        run_id: str,
        conversation_id: str,
        question_id: str,
        answer: Any,
        claim_token: str,
        effective_system_prompt: str,
        publish_stream_event: Any,
        flush_citation_buffer: Any,
        citation_buffers: dict[str | None, str],
        sandbox: Any | None = None,
        skill_catalog: Any | None = None,
        catalog_session: Any | None = None,
        extra_ref_holder: dict[str, Any] | None = None,
        before_terminal_commit: Callable[[], Awaitable[None]] | None = None,
        emit_done_before_terminal_commit: Callable[[str], Awaitable[None]] | None = None,
        memory_enabled: bool = True,
    ) -> str:
        """Resume a paused HITL conversation by delivering ``answer`` to a
        cubeloop agent via a public Session respond request.

        Mirrors :meth:`_run_cubeloop_path` but:

        * executes a respond request instead of a prompt request — no new user
          message, no memory snapshot, no attachments;
        * reuses the existing ``run_id`` so events stream into the same Redis
          key the SSE consumer is still tailing;
        * classifies the terminal state with ``answered_question_id`` set so
          a stale dangling pending matching the answer we just delivered is
          treated as ``completed`` rather than ``paused_hitl``;
        * writes the terminal status via
          :func:`finalize_run_meta_if_claim_matches` so we only clobber the
          meta row while our claim still owns it.
        """
        from cubeplex.agents.checkpointer import shared_checkpointer
        from cubeplex.agents.stream import StreamConverter
        from cubeplex.config import config as runtime_config
        from cubeplex.middleware.citations.counter import citation_counter_var
        from cubeplex.streams.hitl_resume import (
            begin_resume_finalization,
            finalize_run_meta_if_claim_matches,
        )

        # Late-binding holder for middleware closures (provider_name,
        # model_id, mem_repo_factory, extra). Passed in from
        # _execute_respond_run so the outer except block can read
        # model/provider/context_window when we raise from here.
        if extra_ref_holder is None:
            extra_ref_holder = {}
        extra_ref_holder.setdefault("extra", None)

        async with shared_checkpointer() as cp:
            agent, _all_tools, sandbox_hitl_channel = await self._build_agent_for_conversation(
                ctx=ctx,
                conversation_id=conversation_id,
                run_id=run_id,
                cp=cp,
                sandbox=sandbox,
                skill_catalog=skill_catalog,
                catalog_session=catalog_session,
                effective_system_prompt=effective_system_prompt,
                extra_ref_holder=extra_ref_holder,
                publish_stream_event=publish_stream_event,
                # Preserve original run trigger so resume does not re-enable
                # interactive/IM-only writes (e.g. persona_update) for scheduled runs.
                trigger=ctx.trigger,
                memory_enabled=memory_enabled,
            )
            extra_ref_holder["steering_agent"] = agent
            try:
                checkpoint = await agent.session.load_checkpoint()
                if checkpoint is not None and checkpoint.messages:
                    _counter = citation_counter_var.get()
                    if _counter is not None:
                        await _counter.seed_from_messages(checkpoint.messages)
            except Exception as checkpoint_exc:
                if ctx.execution is not None:
                    await self._require_execution_slot(ctx, run_id)
                    finalized = True  # The outer owner leases and records the failure.
                else:
                    finalized = await finalize_run_meta_if_claim_matches(
                        self._redis,
                        prefix=self._key_prefix,
                        run_id=run_id,
                        claim_token=claim_token,
                        status="errored",
                    )
                if not finalized:
                    raise ResumeConflict(
                        "resume claim was replaced during checkpoint restoration"
                    ) from checkpoint_exc
                raise
            extra_ref_holder["extra"] = agent.session.state_context

            async def _quiesce_steering_before_detach() -> None:
                await self._steering_delivery.unregister(
                    run_id,
                    session=agent.session,
                    requeue_owned=True,
                )

            auto_detach = _build_auto_detach_listener(
                agent,
                before_detach=_quiesce_steering_before_detach,
            )
            # One per-run StreamConverter — see comment on the prompt path
            # variant above; the deferred-call unwrap needs persistent state
            # across deltas inside a single run.
            stream_converter = StreamConverter()
            from cubeloop.agent.types import AgentStartEvent as _AgentStartEvent

            tool_heartbeat = _InFlightToolHeartbeat(
                self._redis,
                prefix=self._key_prefix,
                run_id=run_id,
                conversation_id=conversation_id,
                ttl_seconds=self._run_event_ttl_seconds,
                claim_token=claim_token if ctx.execution is not None else None,
            )

            async def _on_event(evt: Any, _signal: Any = None) -> None:
                await self._require_execution_slot(ctx, run_id)
                # Stop durable drains before scheduling detach so no steer can
                # land in an Agent after its state has been persisted.
                from cubeloop.agent.types import MessageEndEvent as _HitlMsgEnd
                from cubeloop.providers.base import UserMessage as _HitlUserMsg

                _log_tool_start(run_id, evt)
                tool_heartbeat.observe(evt)
                if isinstance(evt, _AgentStartEvent):
                    # register_and_drain runs while Session is still idle and
                    # therefore only claims/requeues. AgentStart is the first
                    # point at which public input admission is open.
                    await self._drain_pre_execution_inputs(run_id, agent.session)
                    await self._steering_delivery.drain(run_id)
                if isinstance(evt, _HitlMsgEnd) and isinstance(evt.message, _HitlUserMsg):
                    notice_id = (evt.message.metadata or {}).get("notice_id")
                    if isinstance(notice_id, str) and notice_id.startswith("scmd-"):
                        await _mark_sandbox_notice_delivered(notice_id)
                    elif isinstance(notice_id, str) and notice_id.startswith("scmw-"):
                        await _mark_sandbox_wake_delivered(notice_id)
                await auto_detach.quiesce_then_schedule(evt)
                for d in stream_converter.convert_agent_event(evt):
                    sse_event = cubeloop_dict_to_agent_event(
                        d,
                        datetime.now(UTC).isoformat(),
                        actor_user_id=ctx.user_id,
                        actor_display_name=ctx.sender_display_name,
                    )
                    if sse_event is not None:
                        await publish_stream_event(sse_event, None)

            if sandbox_hitl_channel is not None:
                self._hitl_channels[run_id] = sandbox_hitl_channel
            from cubeplex.streams.steering_delivery import SteeringRunScope

            steering_scope = SteeringRunScope(
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                conversation_id=conversation_id,
            )

            async def _on_checkpoint_input(input_id: str) -> None:
                await self._steering_delivery.acknowledge_injected(
                    run_id,
                    input_id,
                    scope=steering_scope,
                )

            await self._steering_delivery.register_and_drain(
                run_id=run_id,
                scope=steering_scope,
                session=agent.session,
                claim_token=claim_token,
            )

            from cubeloop.tracing import trace, tracing_context

            tracer = getattr(self._app.state, "tracer", None)
            # turn_kind=respond distinguishes resume spans from the original
            # prompt span when grouped by conversation_id in the trace store.
            _trace_meta = {
                k: str(v)
                for k, v in (
                    ("run_id", run_id),
                    ("conversation_id", conversation_id),
                    ("user_id", ctx.user_id),
                    ("org_id", ctx.org_id),
                    ("workspace_id", ctx.workspace_id),
                    ("turn_kind", "respond"),
                )
                if v is not None
            }
            # Default to "errored" so an exception path (provider failure,
            # tool body raising, DB error mid-respond, etc.) doesn't write
            # "completed" via the CAS-guarded finalize. The DB pending row
            # is intentionally NOT cleared on exception — the user retries;
            # status=errored leaves the meta in a state claim_resume rejects
            # cleanly (we'd need a separate recovery path to retry), which
            # matches the existing crash story.
            final_status: str = "errored"
            finalized_with_claim = False
            defer_terminal_to_owner = False
            claim_conflict_reason: str | None = None
            stale_pending = None
            projection_error: BaseException | None = None
            try:
                with tracing_context(metadata=_trace_meta):
                    async with trace(tracer, agent, flush="background"):
                        from cubeloop.session.types import RespondExecutionRequest

                        from cubeplex.streams.execution_adapter import (
                            execute_session,
                            host_projection_error,
                            require_host_success,
                        )

                        self._register_agent_for_attempt(run_id, agent, claim_token)
                        result = await execute_session(
                            session=agent.session,
                            request=RespondExecutionRequest(
                                run_id=run_id,
                                attempt_id=claim_token,
                                question_id=question_id,
                                answer=answer,
                            ),
                            on_agent_event=_on_event,
                            on_checkpoint_input=_on_checkpoint_input,
                        )
                        projection_error = host_projection_error(result)
                        if projection_error is not None:
                            logger.warning(
                                "host event projection failed for run {}: {}",
                                run_id,
                                projection_error,
                            )
                        final_status = require_host_success(
                            result,
                            answered_question_id=question_id,
                        )
                await self._require_execution_authority(ctx, run_id)
                self._protect_cleanup(run_id)
                if not await begin_resume_finalization(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    run_id=run_id,
                    claim_token=claim_token,
                    ttl_seconds=self._run_event_ttl_seconds,
                    lease_seconds=max(
                        1,
                        int(
                            runtime_config.get(
                                "lifecycle.stale_run_threshold_seconds",
                                180,
                            )
                        ),
                    ),
                ):
                    claim_conflict_reason = "resume claim was replaced before cleanup"
                    raise ResumeConflict(claim_conflict_reason)
                if final_status == "completed":
                    from cubeplex.streams.hitl_resume import stale_answered_pending

                    loaded_pending = await cp.load_pending(conversation_id)
                    stale_pending = stale_answered_pending(
                        final_status=final_status,
                        loaded_pending=loaded_pending,
                        answered_question_id=question_id,
                        answered_run_id=run_id,
                    )
                if stale_pending is not None:
                    cleared = await cp.clear_pending_request_if_matches(
                        conversation_id,
                        question_id=question_id,
                        run_id=run_id,
                    )
                    if cleared:
                        await _emit_synthetic_resolved(
                            publish_stream_event,
                            stale_pending,
                            question_id,
                        )
                for agent_key in list(citation_buffers):
                    await flush_citation_buffer(agent_key, agent_key)
                if before_terminal_commit is not None:
                    await before_terminal_commit()
                if projection_error is not None and final_status != "paused_hitl":
                    raise projection_error
                if emit_done_before_terminal_commit is not None:
                    await emit_done_before_terminal_commit(final_status)
            except BaseException as _run_exc:
                final_status = "errored"
                defer_terminal_to_owner = ctx.execution is not None
                raise
            finally:
                # Heartbeat / registration teardown must not depend on Redis
                # finalize succeeding — a timeout there would leave the
                # in-flight loop refreshing a dead resume.
                self._protect_cleanup(run_id)
                try:
                    if defer_terminal_to_owner:
                        # Keep running until the outer cancel/error owner leases
                        # checkpoint cleanup; an early terminal stamp loses that lease.
                        await self._require_execution_slot(ctx, run_id)
                        finalized_with_claim = True
                    else:
                        finalized_with_claim = await finalize_run_meta_if_claim_matches(
                            self._redis,
                            prefix=self._key_prefix,
                            run_id=run_id,
                            claim_token=claim_token,
                            status=final_status,
                            **({"conversation_id": conversation_id} if ctx.execution else {}),
                        )
                finally:
                    tool_heartbeat.stop()
                    self._remove_agent_for_attempt(run_id, agent)
                if not finalized_with_claim:
                    raise ResumeConflict(
                        claim_conflict_reason or "resume claim was replaced before finalization"
                    )

        return final_status

    async def _build_agent_for_conversation(
        self,
        *,
        ctx: RunContext,
        conversation_id: str,
        run_id: str,
        cp: Any,
        sandbox: Any | None,
        skill_catalog: Any | None,
        catalog_session: Any | None,
        effective_system_prompt: str,
        extra_ref_holder: dict[str, Any],
        publish_stream_event: Any,
        trigger: str = "interactive",
        model_key: str | None = None,
        reasoning: ReasoningControl | None = None,
        memory_enabled: bool = True,
    ) -> tuple[Any, list[Any], Any]:
        """Build provider + middleware + tools + channel + agent for a conversation.

        Shared by the prompt path (:meth:`_run_cubeloop_path`), the future respond
        path (T8), and the cancel-paused-run path (T10). Returns
        ``(agent, all_tools, sandbox_hitl_channel)``.

        The HITL channel is a :class:`cubeloop.hitl.CheckpointedChannel` wired
        with ``run_id`` so every pause writes ``pending_request`` and
        ``pending_run_id`` to the cubepi_threads row in a single atomic
        statement — which is what lets a different worker pick up the answer
        and resume without losing the request identity.

        ``cp`` (the checkpointer) is owned by the CALLER so the same
        checkpointer instance drives both the channel and the agent. Pass
        ``sandbox=None`` / ``skill_catalog=None`` / ``catalog_session=None``
        when building from a context that has none (e.g. the cancel path
        opens the agent only to drive a final SSE emission).

        ``extra_ref_holder`` is the late-binding dict that middleware closures
        read at request time. The caller populates it from the Session's stable
        public ``state_context`` before the first execution attempt.
        """
        from collections.abc import AsyncIterator as _AsyncIterator
        from contextlib import asynccontextmanager as _asynccontextmanager

        from cubeplex.agents.graph import create_cubeplex_agent
        from cubeplex.db.engine import async_session_maker
        from cubeplex.llm.builder import build_chain_model
        from cubeplex.llm.cache_markers import CubeplexCacheMarkerPolicy
        from cubeplex.llm.resolver import resolve_model_preset
        from cubeplex.llm.snapshot import LLMSnapshot, load_llm_snapshot

        # Reuse the snapshot the caller (e.g. _execute_run pre-resolving
        # context_window for the DoneEvent) already loaded into
        # extra_ref_holder, instead of issuing another _load_providers
        # cascade per send_message. Falls back to a fresh load when the
        # caller didn't seed it (e.g. cancel-paused-run path).
        _cached_snap = extra_ref_holder.get("llm_snapshot")
        snap: LLMSnapshot
        if isinstance(_cached_snap, LLMSnapshot):
            snap = _cached_snap
        else:
            async with async_session_maker() as llm_session:
                snap = await load_llm_snapshot(
                    llm_session, ctx.org_id, self._app.state.encryption_backend
                )
                await llm_session.commit()

        preset = (
            ctx.execution.execution.model_preset()
            if ctx.execution is not None
            else resolve_model_preset(snap, model_key)
        )

        async def _publish_failover_dict(rid: str, data_payload: dict[str, Any]) -> None:
            event = FailoverEvent(
                timestamp=datetime.now(UTC).isoformat(),
                data=data_payload,
            )
            await publish_stream_event(event, None)  # None agent_key = main agent

        async def _publish_retry_dict(rid: str, data_payload: dict[str, Any]) -> None:
            event = RetryEvent(
                timestamp=datetime.now(UTC).isoformat(),
                data=data_payload,
            )
            await publish_stream_event(event, None)

        on_failover_cb = _make_failover_publisher(run_id, _publish_failover_dict)
        on_retry_cb = _make_retry_publisher(run_id, _publish_retry_dict)

        # chain_model is a BoundModel (single leg) or FallbackBoundModel (chain >1).
        this_run_model = build_chain_model(
            snap,
            preset,
            cache_policy_factory=lambda slug: (
                CubeplexCacheMarkerPolicy()
                if snap.providers[slug].api == "anthropic-messages"
                else None
            ),
            on_failover=on_failover_cb,
            on_retry=on_retry_cb,
            reasoning=ctx.execution.execution.reasoning if ctx.execution is not None else reasoning,
        )

        creation_run = bool(extra_ref_holder.get("creation"))
        revising = extra_ref_holder.get("creation") == "revise"
        if creation_run:
            from cubeplex.middleware.cost import track_model

            meter_scope = {
                "conversation_id": conversation_id,
                "run_id": run_id,
                "org_id": ctx.org_id,
                "workspace_id": ctx.workspace_id,
                "attempt_id": ctx.execution.attempt_id if ctx.execution else "",
            }
            model_heartbeat = _model_heartbeat(
                self._redis,
                ctx=ctx,
                prefix=self._key_prefix,
                run_id=run_id,
                ttl_seconds=self._run_event_ttl_seconds,
            )
            this_run_model = track_model(this_run_model, heartbeat=model_heartbeat, **meter_scope)

        # Extract downstream-required vars from the bound model so middleware,
        # subagent setup, and cost attribution continue working unchanged.
        provider_name = this_run_model.spec.provider_id
        model_id = this_run_model.spec.id
        provider = this_run_model.provider
        provider_config = snap.providers[provider_name]
        _model_config = next(m for m in provider_config.models if m.id == model_id)

        # --- Compose tool list ---
        # Tool registration order is deliberately stable — changes invalidate
        # the prompt cache prefix. The intended order is:
        #   sandbox(execute/write/edit/read)
        #   → save_artifact
        #   → write_todos
        #   → subagent
        #   → calculator/datetime
        #   → memory_*
        #   → load_skill
        #   → find_skills
        #   → view_images
        #   → generate_image  (sandbox-gated)
        #   → mcp_tools
        #
        # Middleware that contributes tools writes to _sandbox_tools,
        # _artifact_tools, _todo_tools, _subagent_tools rather than all_tools.
        # All other tools accumulate in _builtin_tools.  At the end we merge
        # them in the correct order.

        from cubeplex.tools.registry import list_builtin_tools

        _sandbox_tools: list[Any] = []
        _subagent_sandbox_tools: list[Any] = []
        _artifact_tools: list[Any] = []
        _todo_tools: list[Any] = []
        _subagent_tools: list[Any] = []
        _builtin_tools: list[Any] = list(list_builtin_tools())

        # Memory tools — service factory opened per tool call.
        # Placed before view_images and load_skill to keep the cache-prefix
        # tool order: calculator → datetime → memory_save → memory_search
        # → memory_update → load_skill → view_images → mcp_tools
        _memory_service_factory: Any = None
        if memory_enabled:
            try:
                from cubeplex.db.engine import async_session_maker as _mem_session_maker
                from cubeplex.repositories.memory import MemoryRepository as _MemoryRepository
                from cubeplex.services.memory import MemoryService as _MemoryService
                from cubeplex.tools.builtin.memory import create_memory_tools

                @_asynccontextmanager
                async def _memory_service_factory(
                    *,
                    authorize_transaction: Callable[[AsyncSession], Awaitable[None]] | None = None,
                ) -> _AsyncIterator[_MemoryService]:
                    async with _mem_session_maker() as _session:
                        if authorize_transaction is not None:
                            await authorize_transaction(_session)
                        _repo = _MemoryRepository(
                            _session,
                            user_id=ctx.user_id,
                            org_id=ctx.org_id,
                            workspace_id=ctx.workspace_id,
                            auto_commit=authorize_transaction is None,
                        )
                        yield _MemoryService(
                            _repo,
                            user_id=ctx.user_id,
                            org_id=ctx.org_id,
                            workspace_id=ctx.workspace_id,
                        )
                        if authorize_transaction is not None:
                            await _session.commit()

                _builtin_tools.extend(
                    create_memory_tools(
                        service_factory=_memory_service_factory,
                        conversation_id=conversation_id,
                        run_id=run_id,
                    )
                )
            except Exception as _exc:
                logger.warning("memory tools unavailable for cubeloop run: {}", _exc)

        # load_skill — requires a non-None catalog (may be absent if DB is down)
        if skill_catalog is not None:
            try:
                from cubeplex.tools.builtin.load_skill import create_load_skill_tool

                _builtin_tools.append(
                    create_load_skill_tool(
                        catalog=skill_catalog,
                        workspace_id=ctx.workspace_id,
                        org_id=ctx.org_id,
                        sandbox=sandbox,
                    )
                )
            except Exception as _exc:
                logger.warning("load_skill unavailable for cubeloop run: {}", _exc)

        # Compute model input capabilities once so view_images and desktop
        # screenshot tools share the same primary + fallback capability view.
        _llm_capabilities = None
        try:
            from cubeplex.llm.capabilities import LLMCapabilities
            from cubeplex.llm.config import LLMConfig

            _fallback_refs: list[str] = []
            if isinstance(this_run_model, FallbackBoundModel):
                _fallback_refs = [
                    f"{bm.spec.provider_id}/{bm.spec.id}" for bm in this_run_model.chain[1:]
                ]
            _caps_cfg = LLMConfig.model_validate(
                {
                    "default_model": f"{provider_name}/{model_id}",
                    "fallback_models": _fallback_refs,
                    "providers": {slug: cfg.model_dump() for slug, cfg in snap.providers.items()},
                }
            )
            _llm_capabilities = LLMCapabilities(_caps_cfg)
        except Exception as _exc:
            logger.warning("LLMCapabilities unavailable for cubeloop run: {}", _exc)

        # view_images — per-request DI: objectstore + LLM capabilities.
        # Must come after memory tools and load_skill to preserve the
        # cache-prefix tool order.
        if _llm_capabilities is not None:
            try:
                from cubeplex.objectstore import get_objectstore_client
                from cubeplex.tools.builtin.view_images import make_view_images_tool

                _builtin_tools.append(
                    make_view_images_tool(
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                        objectstore=get_objectstore_client(),
                        capabilities=_llm_capabilities,
                        sandbox=sandbox,
                    )
                )
            except Exception as _exc:
                logger.warning("view_images unavailable for cubeloop run: {}", _exc)

        # show_widget — UI-only tool; no DI. Fixed position in the builtin tool
        # order to keep the prompt-cache prefix stable.
        try:
            from cubeplex.tools.builtin.show_widget import make_show_widget_tool

            _builtin_tools.append(make_show_widget_tool())
        except Exception as _exc:
            logger.warning("show_widget unavailable for cubeloop run: {}", _exc)

        # desktop_browser_* & desktop_gui_* — statically attached when this turn
        # targets a paired Desktop device so the tool prefix stays prompt-cache stable.
        if ctx.execution_target_type == "desktop_device" and ctx.execution_device_id:
            _bridge_router = getattr(self._app.state, "desktop_device_router", None)
            if _bridge_router is not None:
                from cubeplex.tools.builtin.desktop_browser import make_desktop_browser_tools
                from cubeplex.tools.builtin.desktop_gui import make_desktop_gui_tools

                _builtin_tools.extend(
                    make_desktop_browser_tools(
                        router=_bridge_router,
                        device_id=ctx.execution_device_id,
                        run_id=run_id,
                        conversation_id=conversation_id,
                        capabilities=_llm_capabilities,
                    )
                )
                _builtin_tools.extend(
                    make_desktop_gui_tools(
                        router=_bridge_router,
                        device_id=ctx.execution_device_id,
                        run_id=run_id,
                        conversation_id=conversation_id,
                        capabilities=_llm_capabilities,
                    )
                )

        # create_scheduled_task — per-run DI: org/workspace/user/conversation.
        # Detect IM origin via IMThreadLink on the current conversation so
        # "remind me every morning" inside an IM thread defaults to posting
        # back to that IM channel. Always registered (no trigger gate): IM
        # users expect the same scheduling powers as the web, and a schedule
        # that fires must be able to reschedule or cancel itself. The same
        # always-on policy is mirrored on the `scheduled_tasks` capability via
        # `always_mutable=True`.
        try:
            from cubeplex.tools.builtin.create_scheduled_task import (
                make_create_scheduled_task_tool,
            )

            _builtin_tools.append(
                make_create_scheduled_task_tool(
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    user_id=ctx.user_id,
                    conversation_id=conversation_id,
                )
            )
        except Exception as _exc:
            logger.warning("create_scheduled_task unavailable for cubeloop run: {}", _exc)

        # create_trigger — still gated to interactive. Triggers expose a
        # public webhook URL with a secret; a prompt-injected scheduled fire
        # or IM ingest must NOT be able to mint one.
        if trigger == "interactive":
            try:
                from cubeplex.tools.builtin.create_trigger import make_create_trigger_tool

                _builtin_tools.append(
                    make_create_trigger_tool(
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                        user_id=ctx.user_id,
                        conversation_id=conversation_id,
                        encryption_backend=self._app.state.encryption_backend,
                    )
                )
            except Exception as _exc:
                logger.warning("create_trigger unavailable for cubeloop run: {}", _exc)

        # generate_image — sandbox-gated; enabled only when image_generation config is active.
        if sandbox is not None:
            try:
                from cubeloop.providers.images import OpenAIImagesProvider

                from cubeplex.llm.config import get_image_generation_config
                from cubeplex.llm.images import build_image_capability
                from cubeplex.tools.builtin.generate_image import make_generate_image_tool

                _img_cfg = get_image_generation_config()
                if not _img_cfg.enabled or not _img_cfg.api_key:
                    logger.info(
                        "generate_image unavailable: image_generation not enabled or api_key absent"
                    )
                else:
                    _capability, _default_base = build_image_capability(_img_cfg.api)
                    # _img_cfg.base_url wins when set, so per-env overrides
                    # keep working. The capability map's _default_base is
                    # only used when the user did not set base_url.
                    _images_provider = OpenAIImagesProvider(
                        provider_id=_img_cfg.api.removesuffix("-images"),
                        api_key=_img_cfg.api_key,
                        base_url=_img_cfg.base_url or _default_base,
                        capability=_capability,
                    )
                    _images_model = _images_provider.model(_img_cfg.model)
                    _builtin_tools.append(
                        make_generate_image_tool(
                            org_id=ctx.org_id,
                            workspace_id=ctx.workspace_id,
                            conversation_id=conversation_id,
                            sandbox=sandbox,
                            images_provider=_images_provider,
                            images_model=_images_model,
                        )
                    )
            except Exception as _exc:
                logger.warning("generate_image unavailable for cubeloop run: {}", _exc)

        # MCP tools — per-workspace enabled HTTP MCP connectors. Reads from
        # ``mcp_connectors`` / ``mcp_workspace_connector_states`` /
        # ``mcp_credential_grants`` via :class:`MCPEffectiveConnectorService`.
        mcp_citation_configs: dict[str, Any] = {}
        _deferred_groups: list[Any] = []

        try:
            from cubeplex.credentials.dependencies import build_credential_service
            from cubeplex.mcp.cubeloop_runtime import _load_tools_for_specs
            from cubeplex.mcp.disclosure import (
                build_deferred_groups,
                disclosure_active,
                load_disclosure_settings,
            )
            from cubeplex.mcp.effective import MCPEffectiveConnectorService
            from cubeplex.mcp.oauth.metadata import OAuthMetadataDiscovery
            from cubeplex.mcp.oauth.token_manager import OAuthTokenManager
            from cubeplex.repositories.credential import CredentialRepository
            from cubeplex.repositories.mcp import (
                MCPConnectorRepository,
                MCPConnectorTemplateRepository,
                MCPCredentialGrantRepository,
                MCPTemplateSettingsRepository,
                MCPWorkspaceConnectorStateRepository,
            )

            _http_client = getattr(self._app.state, "_mcp_oauth_http_client", None)
            if _http_client is None:
                import httpx as _httpx

                _http_client = _httpx.AsyncClient(timeout=30.0)
                self._app.state._mcp_oauth_http_client = _http_client
            _metadata = getattr(self._app.state, "_mcp_oauth_metadata_discovery", None)
            if _metadata is None:
                _metadata = OAuthMetadataDiscovery(_http_client)
                self._app.state._mcp_oauth_metadata_discovery = _metadata

            async with async_session_maker() as effective_session:
                effective_cred_service = build_credential_service(
                    effective_session,
                    self._app.state.encryption_backend,
                    org_id=ctx.org_id,
                    actor_user_id=ctx.user_id,
                )
                _token_manager = OAuthTokenManager(
                    http_client=_http_client,
                    redis=self._redis,
                    encryption_backend=self._app.state.encryption_backend,
                    credential_repo=CredentialRepository(effective_session, org_id=ctx.org_id),
                    metadata=_metadata,
                )
                _grant_repo = MCPCredentialGrantRepository(effective_session, org_id=ctx.org_id)
                _effective_service = MCPEffectiveConnectorService(
                    template_repo=MCPConnectorTemplateRepository(effective_session),
                    settings_repo=MCPTemplateSettingsRepository(
                        effective_session, org_id=ctx.org_id
                    ),
                    install_repo=MCPConnectorRepository(effective_session, org_id=ctx.org_id),
                    state_repo=MCPWorkspaceConnectorStateRepository(
                        effective_session, org_id=ctx.org_id
                    ),
                    grant_repo=_grant_repo,
                    org_id=ctx.org_id,
                    token_manager=_token_manager,
                )

                _disclosure_settings = load_disclosure_settings()
                _mcp_specs = await _effective_service.list_runtime_specs(
                    ctx.workspace_id,
                    ctx.user_id,
                )

                # Detached TTL re-discovery for stale tools_cache entries so
                # the cache-first loader below never serves a permanently
                # stale schema. Fire-and-forget; never blocks the send.
                from cubeplex.mcp.cubeloop_runtime import schedule_tools_cache_refresh

                schedule_tools_cache_refresh(
                    specs=_mcp_specs,
                    actor_user_id=ctx.user_id,
                    encryption_backend=self._app.state.encryption_backend,
                    http_client=_http_client,
                    metadata_discovery=_metadata,
                    redis=self._redis,
                    signer=self._app.state.mcp_user_token_signer,
                )

                from cubeplex.utils.tokens import approx_tokens_of as _approx_tokens_of

                _total_tool_tokens = sum(_approx_tokens_of(s.tools_cache) for s in _mcp_specs)
                _mcp_ctx_window = int(_model_config.context_window or 0)

                if disclosure_active(
                    _disclosure_settings,
                    server_count=len(_mcp_specs),
                    total_tool_tokens=_total_tool_tokens,
                    context_window=_mcp_ctx_window,
                ):
                    _deferred_groups, _deferred_citations = build_deferred_groups(
                        specs=_mcp_specs,
                        all_specs=_mcp_specs,
                        loader_kwargs={
                            "workspace_id": ctx.workspace_id,
                            "org_id": ctx.org_id,
                            "user_id": ctx.user_id,
                            "encryption_backend": self._app.state.encryption_backend,
                            "http_client": _http_client,
                            "metadata_discovery": _metadata,
                            "redis": self._redis,
                            "signer": self._app.state.mcp_user_token_signer,
                        },
                    )
                    mcp_citation_configs = _deferred_citations
                    logger.info(
                        "MCP progressive disclosure: {} servers deferred ({} tools)",
                        len(_deferred_groups),
                        sum(len(g.tool_names) for g in _deferred_groups),
                    )
                else:
                    (
                        _new_tools,
                        _new_citations,
                    ) = await _load_tools_for_specs(
                        specs=_mcp_specs,
                        all_specs=_mcp_specs,
                        workspace_id=ctx.workspace_id,
                        org_id=ctx.org_id,
                        user_id=ctx.user_id,
                        cred_service=effective_cred_service,
                        signer=self._app.state.mcp_user_token_signer,
                        token_manager=_token_manager,
                        grant_repo=_grant_repo,
                    )
                    _builtin_tools.extend(_new_tools)
                    mcp_citation_configs.update(_new_citations)
        except Exception as _exc:
            logger.warning("MCP tools unavailable for cubeloop run: {}", _exc)

        # Platform action tools (scheduled_tasks, skills, etc.) — via the
        # capability registry. Automated runs get read-only tools (mutation gate).
        # Initialized to [] so a setup failure leaves SubagentMiddleware able
        # to build (just without action tools).
        _action_flat_tools: list[Any] = []
        try:
            from cubeplex.agents.actions.capabilities.conversation_history import (
                ConversationHistoryDeps,
            )
            from cubeplex.agents.actions.capabilities.skills import SkillDeps
            from cubeplex.agents.actions.registry import (
                tools_for_run as _action_tools_for_run,
            )
            from cubeplex.repositories.membership import MembershipRepository
            from cubeplex.repositories.organization import OrganizationRepository
            from cubeplex.skills.sources.registry import SkillsAdapterManager

            async with async_session_maker() as _action_session:
                _role = await MembershipRepository(_action_session).get_role(
                    user_id=ctx.user_id,
                    workspace_id=ctx.workspace_id,
                )

            if _role is not None:
                from collections.abc import (
                    AsyncIterator as _ActionsAsyncIterator,
                )
                from contextlib import (
                    asynccontextmanager as _actions_acm,
                )

                from cubeplex.agents.actions.context import (
                    ScopeContext as _ScopeContext,
                )

                @_actions_acm
                async def _action_ctx_factory() -> _ActionsAsyncIterator[tuple[_ScopeContext, Any]]:
                    async with async_session_maker() as _sess:
                        yield (
                            _ScopeContext(
                                org_id=ctx.org_id,
                                workspace_id=ctx.workspace_id,
                                user_id=ctx.user_id,
                                role=_role,
                                conversation_id=conversation_id,
                            ),
                            _sess,
                        )

                # Construct SkillDeps only when the skill catalog session is
                # available. Mirrors today's guard: if the catalog DB is
                # unreachable, the skills capability is silently skipped
                # (same as load_skill). The inner try isolates skill-deps
                # setup failures so the rest of the action tools
                # (e.g. scheduled_tasks) still register.
                _skill_deps: SkillDeps | None = None
                if skill_catalog is not None and catalog_session is not None:
                    try:
                        _org = await OrganizationRepository(catalog_session).get(ctx.org_id)
                        if _org is not None:
                            _registry = await SkillsAdapterManager.build(
                                session=catalog_session,
                                catalog=skill_catalog,
                                org_id=ctx.org_id,
                                org_slug=_org.slug,
                                workspace_id=ctx.workspace_id,
                            )
                            _skill_deps = SkillDeps(
                                catalog=skill_catalog,
                                catalog_session=catalog_session,
                                registry=_registry,
                                org_id=ctx.org_id,
                                org_slug=_org.slug,
                                workspace_id=ctx.workspace_id,
                                on_skills_changed=getattr(sandbox, "refresh_skills", None),
                            )
                    except Exception as _skill_exc:  # noqa: BLE001
                        logger.warning(
                            "skills capability unavailable for cubeloop run: {}",
                            _skill_exc,
                        )

                _history_lexical_backend = getattr(self._app.state, "lexical_backend", None)
                _history_deps = (
                    ConversationHistoryDeps(
                        provider=getattr(self._app.state, "embedding_provider", None),
                        lexical_backend=_history_lexical_backend,
                    )
                    if _history_lexical_backend is not None
                    else None
                )
                _action_toolset = _action_tools_for_run(
                    _action_ctx_factory,
                    allow_mutations=(trigger == "interactive"),
                    skill_deps=_skill_deps,
                    history_deps=_history_deps,
                )
                _deferred_groups.extend(_action_toolset.groups)
                # Subagents (built below) need the per-op tools eagerly —
                # SubagentMiddleware takes shared_tools, not deferred groups,
                # and the catalog round-trip would dominate a child run.
                _action_flat_tools.extend(_action_toolset.flat_tools)
        except Exception as _exc:
            logger.warning(
                "platform action tools unavailable for cubeloop run: {}",
                _exc,
            )

        # Code Mode stub. The system prompt stays byte-stable; names and
        # schemas go to /workspace/.codemode/tools.pyi once the sandbox exists.
        # Deferred MCP groups only contribute names — their schemas arrive
        # through tools.describe after the group loads.
        from types import SimpleNamespace as _StubNamespace

        from cubeplex.config import config as _codemode_cfg

        _set_codemode_sync = getattr(sandbox, "set_codemode_sync", None)
        if _codemode_cfg.get("codemode.enabled", True) and callable(_set_codemode_sync):
            from cubeplex.services.codemode_sync import (
                deferred_tool_entries,
                make_stub_sync,
                tools_from_registry,
            )

            _stub_registry = _StubNamespace(
                flat_tools=list(_builtin_tools) + list(_sandbox_tools) + list(_action_flat_tools)
            )
            _stub_deferred = deferred_tool_entries(_deferred_groups)

            def _stub_catalog() -> list[dict[str, Any]]:
                return tools_from_registry(_stub_registry) + list(_stub_deferred)

            _set_codemode_sync(make_stub_sync(_stub_catalog))

        # --- Build the cubeloop middleware (M3.f) ---
        # The caller owns ``extra_ref_holder`` and populates ``["extra"]`` from
        # Session state_context after this factory returns; this closure reads
        # the holder at request time, well after the agent build.
        def _extra_ref() -> dict[str, Any]:
            ref: dict[str, Any] | None = extra_ref_holder["extra"]
            if ref is None:
                return {}
            return ref

        cubeloop_middleware: list[Any] = []
        authority_middleware: list[Any] = []
        if ctx.execution is not None:
            from cubeplex.middleware.execution_authority import ExecutionAuthorityMiddleware

            authority_middleware.append(
                ExecutionAuthorityMiddleware(
                    require_authority=lambda: self._require_execution_authority(ctx, run_id),
                )
            )
        from cubeplex.services.creation_skill import creation_skill_for_run

        creation_guard = creation_skill_for_run(ctx, skill_catalog, sandbox)
        authority_middleware.append(creation_guard)
        cubeloop_middleware.extend(authority_middleware)

        # Cap tool-result text before ToolExecutionEndEvent so a runaway
        # execute/fetch/MCP payload cannot blow the 1 MiB projection budget.
        # load_skill is excluded: the full SKILL.md is load-bearing history.
        from cubeloop.middleware import ToolResultLimitMiddleware

        tool_result_limit_mw = ToolResultLimitMiddleware(
            exclude_tool_names={"load_skill"},
        )

        # 0. TopicContextMiddleware — no deps
        try:
            from cubeplex.middleware.topic_context import TopicContextMiddleware

            cubeloop_middleware.append(TopicContextMiddleware())
        except Exception as _exc:
            logger.warning("TopicContextMiddleware unavailable: {}", _exc)

        # 1. AttachmentHintMiddleware — no deps
        try:
            from cubeplex.middleware.attachments import AttachmentHintMiddleware

            cubeloop_middleware.append(AttachmentHintMiddleware())
        except Exception as _exc:
            logger.warning("AttachmentHintMiddleware unavailable: {}", _exc)

        # 2. ArtifactMiddleware — needs sandbox
        if sandbox is not None:
            try:
                from cubeplex.middleware.artifacts import ArtifactMiddleware
                from cubeplex.services.creation_delivery import DeliveryActor

                save_actor = (
                    DeliveryActor(
                        conversation_id,
                        ctx.org_id,
                        ctx.workspace_id,
                        ctx.user_id,
                        run_id,
                        ctx.execution.admission_id,
                        ctx.execution.start_token,
                    )
                    if creation_run and ctx.execution is not None
                    else None
                )
                artifact_mw = ArtifactMiddleware(
                    actor=save_actor,
                    sandbox=sandbox,
                    conversation_id=conversation_id,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    run_id=run_id,
                )
                cubeloop_middleware.append(artifact_mw)
                # Middleware tools (save_artifact) collected for ordered merge below
                _artifact_tools.extend(artifact_mw.tools)
            except Exception as _exc:
                logger.warning("ArtifactMiddleware unavailable: {}", _exc)

        # 3. CitationMiddleware — needs citation_configs (empty dict = pass-through)
        try:
            from cubeplex.middleware.citation import CitationMiddleware
            from cubeplex.middleware.citations.counter import citation_event_queue

            cubeloop_middleware.append(
                CitationMiddleware(
                    citation_configs=mcp_citation_configs,
                    event_queue=citation_event_queue.get(None),
                )
            )
        except Exception as _exc:
            logger.warning("CitationMiddleware unavailable: {}", _exc)

        # 4. MemoryMiddleware — needs repo_factory.
        # The factory is defined unconditionally (outside the try) so the
        # caller can reuse it for the per-turn relevance-snapshot pass even
        # if the MemoryMiddleware build below fails. It is also stashed on
        # ``extra_ref_holder`` for the caller to pick up after the factory
        # returns — the agent doesn't expose it.
        _mem_repo_factory: Any = None
        if memory_enabled:
            from collections.abc import AsyncIterator as _AsyncIterator2
            from contextlib import asynccontextmanager as _asynccontextmanager2

            from cubeplex.db.engine import async_session_maker as _mem2_session_maker
            from cubeplex.repositories.memory import MemoryRepository as _MemRepo2

            @_asynccontextmanager2
            async def _mem_repo_factory() -> _AsyncIterator2[_MemRepo2]:
                async with _mem2_session_maker() as _s:
                    yield _MemRepo2(
                        _s,
                        user_id=ctx.user_id,
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                    )

            try:
                from cubeplex.middleware.memory import MemoryMiddleware

                # Group chat: skip personal pinned injection (shared conversation
                # must not see the sender's private preferences). Relevance
                # snapshot is already gated earlier via ``not ctx.is_group_chat``.
                cubeloop_middleware.append(
                    MemoryMiddleware(
                        repo_factory=_mem_repo_factory,
                        extra_ref=_extra_ref,
                        include_personal=not ctx.is_group_chat,
                    )
                )
            except Exception as _exc:
                logger.warning("MemoryMiddleware unavailable: {}", _exc)

        # 5. CompactionMiddleware — cubeloop built-in; state persists in ctx.extra.
        try:
            from cubeloop.middleware.compaction import CompactionMiddleware

            from cubeplex.config import config as _comp_cfg
            from cubeplex.middleware.compaction import preserve_tool_result_for_compaction

            if _comp_cfg.get("compaction.enabled", False):
                # Summarizer model comes from the admin model-settings
                # "compaction" task routing (falls back to the org default
                # preset), not config.yaml. Reuse the snapshot loaded above so
                # admin-managed providers/presets are visible without a second
                # DB read; a >1 chain gives the summarizer fallback resilience.
                from cubeplex.llm.builder import build_chain_model
                from cubeplex.llm.resolver import resolve_task_preset

                _summary_preset = resolve_task_preset(snap, "compaction")
                _summary_bound_model = build_chain_model(snap, _summary_preset)
                if creation_run:
                    _summary_bound_model = track_model(
                        _summary_bound_model,
                        source="summary",
                        heartbeat=model_heartbeat,
                        **meter_scope,
                    )
                _fallback_window = int(_comp_cfg.get("compaction.fallback_context_window", 128000))
                _model_window = int(_model_config.context_window or 0)
                _model_max_out = int(_model_config.max_tokens or 0)
                # Reserve max_tokens for the response so the threshold caps INPUT only.
                # Without this, ratio*window could exceed (window - max_tokens) on
                # high-output models (e.g. MiniMax ctx=204800 / max_tokens=131072).
                _usable_window = max(0, _model_window - _model_max_out) if _model_window else 0
                _ctx_window: int = _usable_window or _fallback_window
                _ratio = float(_comp_cfg.get("compaction.threshold_ratio", 0.7))
                # cubeloop 0.x+ replaced ``keep_recent_messages`` (a message
                # count) with ``keep_tail_tokens`` (a token budget). The new
                # default 8 000 tokens ≈ the old 8 messages for short text,
                # but adapts when recent turns contain large tool outputs.
                # ``max_summary_tokens`` now accepts None → cubeloop computes
                # a dynamic budget (clamp(content*0.15, 1024, 4096)). We
                # pass through the configured value if set, otherwise None
                # so long conversations get more headroom than the old 1024.
                _max_summary_cfg = _comp_cfg.get("compaction.max_summary_tokens")
                _max_summary_tokens = (
                    int(_max_summary_cfg) if _max_summary_cfg is not None else None
                )
                compaction_class = CompactionMiddleware
                compaction_options: dict[str, Any] = {}
                if creation_run:
                    from cubeplex.middleware.creation_compaction import (
                        CreationCompactionMiddleware,
                        summary_timeout,
                    )

                    compaction_class = CreationCompactionMiddleware
                    compaction_options["revising"] = revising
                    compaction_options["summary_timeout_seconds"] = summary_timeout(_comp_cfg)
                cubeloop_middleware.append(
                    compaction_class(
                        summary_model=_summary_bound_model,
                        max_tokens_before_compact=int(_ctx_window * _ratio),
                        keep_tail_tokens=int(_comp_cfg.get("compaction.keep_tail_tokens", 8_000)),
                        max_summary_tokens=_max_summary_tokens,
                        min_compact_messages=int(
                            _comp_cfg.get("compaction.min_compact_messages", 4)
                        ),
                        tool_result_compressor=preserve_tool_result_for_compaction,
                        **compaction_options,
                    )
                )
                logger.info(
                    "CompactionMiddleware enabled (preset={}, threshold={} tokens, "
                    "model_window={}, model_max_out={}, fallback={})",
                    _summary_preset.key,
                    int(_ctx_window * _ratio),
                    _model_window,
                    _model_max_out,
                    _fallback_window,
                )
        except Exception as _exc:
            logger.warning("CompactionMiddleware not loaded: {}", _exc)

        if revising:
            from cubeplex.middleware.creation_view import RevisionModeMiddleware

            # Keep the mode out of summaries and checkpoints. Children inherit
            # authority middleware, but do not use the parent's compactor.
            revision_mode = RevisionModeMiddleware()
            cubeloop_middleware.append(revision_mode)
            authority_middleware.append(revision_mode)

        # 6a. HITL channel — always built. The channel is what gives the agent
        # ask_user / sandbox-confirm capability AND the cross-process pause
        # state (pending_request + pending_run_id written atomically via
        # ``cp``). cancel_paused_run also needs the channel: ``agent
        # .abort_pending`` short-circuits with HitlError when no channel is
        # bound, which would skip the final ``save_pending_request(None)``
        # and leave the DB pending row behind. Building it unconditionally
        # keeps every code path that touches HITL on the same Channel.
        from cubeloop.hitl import CheckpointedChannel, ask_user_tool

        sandbox_hitl_channel: Any = CheckpointedChannel(
            checkpointer=cp,
            thread_id=conversation_id,
            run_id=run_id,
            default_timeout=None,
        )
        _builtin_tools.append(ask_user_tool(sandbox_hitl_channel))

        # persona tools: always registered (stable tool schema / prompt cache).
        # Writes gated by trigger at execute time — interactive and IM only.
        # Same HITL channel as ask_user so overwrite confirms are durable.
        try:
            from cubeplex.tools.builtin.persona import create_persona_tools

            _builtin_tools.extend(
                create_persona_tools(
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    channel=sandbox_hitl_channel,
                    allow_write=(trigger in ("interactive", "im")),
                    memory_enabled=memory_enabled,
                )
            )
        except Exception as _exc:
            logger.warning("persona tools unavailable for cubeloop run: {}", _exc)

        from cubeplex.services.background_task_wait import BackgroundTaskWaitValidator

        validate_task_wait = (
            BackgroundTaskWaitValidator(
                async_session_maker,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                conversation_id=conversation_id,
                execution_generation=ctx.execution.execution_generation,
                run_id=run_id,
            )
            if ctx.execution is not None
            else None
        )

        # 6b. SandboxMiddleware — needs sandbox. Shares the channel built above
        # so the confirm-gate writes to the same pending row the agent sees.
        if sandbox is not None:
            try:
                from cubeplex.middleware.sandbox import SandboxMiddleware
                from cubeplex.sandbox.manager import get_sandbox_manager

                # Resolve the org's command_rules via the manager so DB access
                # stays behind the manager and the middleware only sees its
                # slice of policy.
                #
                # Fail-CLOSED on resolution failure: if we can't read the org's
                # rules (DB transient, malformed persisted policy, …) we MUST
                # NOT pass an empty list — empty means allow-all, which would
                # silently bypass any deny/confirm rules the admin configured.
                # Install a single deny-all rule instead so every execute call
                # blocks with the standard "blocked by org policy" message
                # until the next request resolves cleanly.
                _command_rules: list[dict[str, Any]]
                try:
                    _command_rules = await get_sandbox_manager().resolve_command_rules(ctx.org_id)
                except Exception as _exc:
                    logger.error(
                        "Failed to resolve sandbox command_rules for org {}; "
                        "failing CLOSED with deny-all until next request "
                        "resolves: {}",
                        ctx.org_id,
                        _exc,
                    )
                    _command_rules = [
                        {"action": "deny", "pattern": "*"},
                    ]

                from cubeplex.config import config as _sb_cfg
                from cubeplex.sandbox.lazy import LazySandbox as _LazySandbox
                from cubeplex.sandbox.provider import resolve_default_image
                from cubeplex.sandbox.registry import (
                    UnknownSandboxProviderError,
                    get_provider_registry,
                )
                from cubeplex.tools.builtin.sandbox_config import make_session_loader

                _sandbox_provider_name = getattr(sandbox, "provider_name", None)
                if _sandbox_provider_name == "desktop_bridge":
                    _sb_default_image = ""
                    _sb_egress_ok = False
                else:
                    try:
                        _sb_provider = get_provider_registry().get(_sandbox_provider_name)
                    except UnknownSandboxProviderError:
                        _sb_provider = get_provider_registry().default()
                    _sb_default_image = resolve_default_image(_sb_provider)
                    _sb_egress_ok = (
                        bool(str(_sb_cfg.get("sandbox.egress_exchange_host", "") or "").strip())
                        and _sb_provider.capabilities.egress_proxy
                    )
                _sb_env_user_id = (
                    sandbox.owner_user_id if isinstance(sandbox, _LazySandbox) else ctx.user_id
                )
                _sb_config_loader = make_session_loader(
                    session_factory=async_session_maker,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    user_id=_sb_env_user_id,
                    default_image=_sb_default_image,
                    egress_proxy_supported=_sb_egress_ok,
                )

                from cubeplex.cache import RedisHandle

                _sandbox_redis = None
                try:
                    _sandbox_redis = RedisHandle(
                        client=self._redis,
                        key_prefix=self._key_prefix,
                    )
                except Exception:
                    logger.warning("command nonce store unavailable; context bridge disabled")

                sandbox_mw = SandboxMiddleware(
                    sandbox=sandbox,
                    studio_exit_codes=creation_run,
                    conversation_id=conversation_id,
                    workspace_id=ctx.workspace_id,
                    command_rules=_command_rules,
                    channel=sandbox_hitl_channel,
                    config_loader=_sb_config_loader,
                    org_id=ctx.org_id,
                    user_id=ctx.user_id,
                    run_id=run_id,
                    admission_id=(
                        ctx.execution.admission_id if ctx.execution is not None else None
                    ),
                    owner_token=(ctx.execution.attempt_id if ctx.execution is not None else None),
                    session_factory=async_session_maker,
                    validate_task_wait=validate_task_wait,
                    redis=_sandbox_redis,
                )
                extra_ref_holder["sandbox_middleware"] = sandbox_mw
                cubeloop_middleware.append(sandbox_mw)
                # Middleware tools (execute, write, edit, read) collected for
                # ordered merge below
                _sandbox_tools.extend(sandbox_mw.tools)
                _subagent_sandbox_tools.extend(sandbox_mw.subagent_tools)
            except Exception as _exc:
                logger.warning("SandboxMiddleware unavailable: {}", _exc)

        # 7. SubagentMiddleware — cubeloop built-in; cubeplex only maps events to SSE.
        from cubeplex.middleware.metrics import ToolMetricsMiddleware

        tool_metrics_mw = ToolMetricsMiddleware()
        try:
            from cubeloop.middleware.subagents import SubagentMiddleware

            from cubeplex.streams.subagent_events import (
                forward_subagent_event,
                map_subagent_event,
            )

            # Cost middleware (if present) is passed as inherited_middleware
            # for subagent attribution.
            _cost_mw_for_inherit: list[Any] = []
            try:
                from cubeplex.middleware.cost import CostMiddleware as _CostMwPi

                _cost_mw_for_inherit = [
                    _CostMwPi(
                        creation_run=creation_run,
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                        user_id=ctx.user_id,
                        conversation_id=conversation_id,
                        subagent_depth=1,
                    )
                ]
            except Exception:
                pass

            subagent_model = _subagent_model_for(this_run_model)

            subagent_mw = SubagentMiddleware(
                subagents={},
                default_model=subagent_model,
                # Pass all tools (sandbox + artifact + builtin + per-op action)
                # collected so far as shared tools for subagent spawning, minus
                # show_widget (top-level only in v1). Action tools live in the
                # main agent's deferred groups; subagents get them eagerly
                # because catalog round-trips would dominate a child run.
                shared_tools=_subagent_shared_tools(
                    _subagent_sandbox_tools + _artifact_tools + _builtin_tools + _action_flat_tools
                ),
                inherited_middleware=[
                    *authority_middleware,
                    *_cost_mw_for_inherit,
                    tool_result_limit_mw,
                    tool_metrics_mw,
                ],
                excluded_tool_names={"subagent", "load_skill"},
                event_mapper=map_subagent_event,
                event_handler=forward_subagent_event,
                tracer=getattr(self._app.state, "tracer", None),
            )
            cubeloop_middleware.append(subagent_mw)
            _subagent_tools.extend(subagent_mw.tools)
        except Exception as _exc:
            logger.warning("SubagentMiddleware unavailable: {}", _exc)

        # 8. CostMiddleware — needs org/workspace/user/conversation IDs
        try:
            from cubeplex.llm.config import ModelCost
            from cubeplex.middleware.cost import CostMiddleware

            # Resolve ModelCost for any (provider, model_id) the agent reports.
            # The snapshot holds the merged system + per-org provider config so
            # this lookup honors per-org overrides.
            def _price_lookup(provider: str, model_id: str) -> ModelCost | None:
                pcfg = snap.providers.get(provider)
                if pcfg is None:
                    return None
                for m in pcfg.models:
                    if m.id == model_id:
                        return m.cost
                return None

            cubeloop_middleware.append(
                CostMiddleware(
                    creation_run=creation_run,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    user_id=ctx.user_id,
                    conversation_id=conversation_id,
                    price_lookup=_price_lookup,
                )
            )
        except Exception as _exc:
            logger.warning("CostMiddleware unavailable: {}", _exc)

        # 9. TimestampMiddleware — no deps
        try:
            from cubeplex.middleware.timestamps import TimestampMiddleware

            cubeloop_middleware.append(TimestampMiddleware())
        except Exception as _exc:
            logger.warning("TimestampMiddleware unavailable: {}", _exc)

        # 10. TodoListMiddleware — needs extra_ref
        try:
            from cubeloop.middleware.todo import TodoListMiddleware

            todo_mw = TodoListMiddleware(
                extra_ref=_extra_ref,
                validate_task_wait=validate_task_wait,
            )
            cubeloop_middleware.append(todo_mw)
            _todo_tools.extend(todo_mw.tools)
        except Exception as _exc:
            logger.warning("TodoListMiddleware unavailable: {}", _exc)

        # Last after_tool_call rewriter so truncated content is what
        # ToolExecutionEndEvent (and the model) see.
        cubeloop_middleware.append(tool_result_limit_mw)
        cubeloop_middleware.append(tool_metrics_mw)

        # --- Final tool merge ---
        # Stable composition order — changes invalidate the prompt cache prefix:
        #   sandbox tools → artifact tools → todo tools → subagent tools
        #   → builtin tools (calculator/datetime/view_images/memory/load_skill/mcp)
        all_tools: list[Any] = (
            _sandbox_tools + _artifact_tools + _todo_tools + _subagent_tools + _builtin_tools
        )
        if sandbox is not None and ctx.execution is not None:
            from cubeplex.services.creation_delivery import DeliveryActor, delivery_tool

            actor = DeliveryActor(
                conversation_id=conversation_id,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                user_id=ctx.user_id,
                run_id=run_id,
                admission_id=ctx.execution.admission_id,
                start_token=ctx.execution.start_token,
            )
            delivery = await delivery_tool(actor, sandbox)
            if delivery is not None:
                all_tools.append(delivery)
                if creation_run:
                    from cubeplex.services.creation_stage import Controller

                    controller = Controller(actor, sandbox, first=not revising)
                    creation_guard.controller = controller
                    all_tools.append(controller.tool())
                    from cubeplex.services.storyboard_runtime import production_tools

                    extra_tools = await production_tools(actor, controller)
                    creation_guard.review_required = bool(extra_tools)
                    all_tools.extend(extra_tools)

        logger.info(
            "cubeloop middleware stack: {} layers, {} total tools",
            len(cubeloop_middleware),
            len(all_tools),
        )
        # cubeloop.Agent.__init__ auto-appends each middleware's own `.tools`
        # to the caller-provided list (cubeloop/agent/agent.py:165-169). cubeplex
        # also extracts middleware-contributed tools into the matching
        # `_sandbox_tools` / `_artifact_tools` / `_todo_tools` /
        # `_subagent_tools` lists so they sit at a specific position relative
        # to the builtins for cache-prefix stability. Without this strip,
        # those tools land on the wire twice and shape-compatible providers
        # reject the request with "Tool names must be unique."
        # (deepseek-anthropic-shape). Drop them from the caller list so the
        # only copy reaching the wire is the one cubeloop appends from the
        # middleware itself — order becomes "all_tools (sans middleware
        # contributions) then middleware tools in middleware order".
        _mw_tool_names: set[str] = set()
        for _mw in cubeloop_middleware:
            for _t in getattr(_mw, "tools", []) or []:
                _mw_tool_names.add(getattr(_t, "name", repr(_t)))
        if _mw_tool_names:
            all_tools = [
                _t for _t in all_tools if getattr(_t, "name", repr(_t)) not in _mw_tool_names
            ]

        from cubeplex.middleware.user_stop import UserStopMiddleware

        # First, so later transforms never see the marker. An empty assistant
        # would be an Anthropic prefill or OpenAI null content, and dropping
        # it keeps the cacheable history prefix byte-identical.
        cubeloop_middleware.insert(0, UserStopMiddleware())

        agent = create_cubeplex_agent(
            # Pre-built chain model so a FallbackBoundModel (chain len > 1)
            # drives the agent end-to-end — the factory no longer has a
            # legacy fallback that would collapse the chain to chain[0].
            bound_model=this_run_model,
            system_prompt=effective_system_prompt,
            tools=all_tools,
            checkpointer=cp,
            thread_id=conversation_id,
            middleware=cubeloop_middleware,
            reasoning=(
                ctx.execution.execution.reasoning if ctx.execution is not None else reasoning
            ),
            channel=sandbox_hitl_channel,
            deferred_tool_groups=_deferred_groups or None,
        )

        # Stash provider_name / model_id / memory-repo factory on the bridge
        # dict so the caller doesn't have to re-resolve them (a second
        # snapshot load + preset resolve would double the DB load). The
        # caller's runtime-status writeback and per-turn relevance-snapshot
        # pass both read from here.
        extra_ref_holder["provider_name"] = provider_name
        extra_ref_holder["model_id"] = model_id
        extra_ref_holder["mem_repo_factory"] = _mem_repo_factory
        # Reflection trigger in _run_cubeloop_path needs these to build its
        # own short-lived agent for end-of-turn memory self-review.
        extra_ref_holder["memory_service_factory"] = _memory_service_factory
        extra_ref_holder["provider"] = provider
        extra_ref_holder["llm_snapshot"] = snap
        extra_ref_holder["model_context_window"] = int(_model_config.context_window or 0)

        return agent, all_tools, sandbox_hitl_channel

    async def _load_agent_config_for_run(
        self,
        ctx: RunContext,
        catalog_session: Any | None = None,
    ) -> tuple[str, bool]:
        """Load workspace AgentConfig -> (effective_system_prompt, memory_enabled).

        Defaults ``memory_enabled`` to True when no AgentConfig row exists yet,
        but fails closed (False) on DB error so a disabled workspace cannot
        unexpectedly leak or save memories.
        """
        from sqlmodel import select as sqlmodel_select

        from cubeplex.db.engine import async_session_maker
        from cubeplex.models.agent_config import AgentConfig
        from cubeplex.prompts.system import BASE_SYSTEM_PROMPT

        effective_system_prompt = BASE_SYSTEM_PROMPT
        memory_enabled = True
        try:
            if catalog_session is not None:
                result = await catalog_session.execute(
                    sqlmodel_select(AgentConfig).where(
                        AgentConfig.org_id == ctx.org_id,
                        AgentConfig.workspace_id == ctx.workspace_id,
                    )
                )
                agent_cfg = result.scalar_one_or_none()
            else:
                async with async_session_maker() as _cfg_session:
                    result = await _cfg_session.execute(
                        sqlmodel_select(AgentConfig).where(
                            AgentConfig.org_id == ctx.org_id,
                            AgentConfig.workspace_id == ctx.workspace_id,
                        )
                    )
                    agent_cfg = result.scalar_one_or_none()
            if agent_cfg is not None:
                memory_enabled = bool(agent_cfg.memory_enabled)
            if agent_cfg and agent_cfg.system_prompt:
                effective_system_prompt = BASE_SYSTEM_PROMPT + "\n\n" + agent_cfg.system_prompt
        except Exception as exc:
            logger.warning(
                "Failed to load AgentConfig, using base prompt with memory disabled: {}",
                exc,
            )
            memory_enabled = False
        return effective_system_prompt, memory_enabled

    async def _maybe_consolidate_memory(
        self,
        *,
        conversation_id: str,
        run_id: str,
        ctx: RunContext,
        cached_snapshot: Any | None = None,
        memory_enabled: bool = True,
    ) -> None:
        """Cheap per-run gate; spawn a tracked background consolidation task when
        due. Never raises into the run path.

        ``cached_snapshot`` lets the caller pass the LLMSnapshot it already
        loaded for the same run (Fix-8) so we avoid reissuing
        _load_providers + credential lookups just to pick the compaction model.
        """
        if not memory_enabled:
            return
        try:
            from cubeplex.config import config as _cfg
            from cubeplex.services import memory_consolidation as mc

            if not _cfg.get("memory.consolidation.enabled", True):
                return
            await mc.note_run(self._redis, self._key_prefix, conversation_id)
            min_hours = float(_cfg.get("memory.consolidation.min_hours", mc.DEFAULT_MIN_HOURS))
            min_runs = int(_cfg.get("memory.consolidation.min_runs", mc.DEFAULT_MIN_RUNS))
            if not await mc.should_consolidate(
                self._redis,
                self._key_prefix,
                conversation_id,
                min_hours=min_hours,
                min_runs=min_runs,
            ):
                return

            from cubeplex.db.engine import async_session_maker
            from cubeplex.llm.builder import build_chain_model
            from cubeplex.llm.resolver import resolve_task_preset
            from cubeplex.llm.snapshot import LLMSnapshot, load_llm_snapshot

            if isinstance(cached_snapshot, LLMSnapshot):
                snap = cached_snapshot
            else:
                async with async_session_maker() as _llm_session:
                    snap = await load_llm_snapshot(
                        _llm_session, ctx.org_id, self._app.state.encryption_backend
                    )
                    await _llm_session.commit()

            # Memory consolidation summarizes long content → the "summarize"
            # task routing. ("compaction" now routes the inline context-window
            # CompactionMiddleware, so the two background summarizers can use
            # different models.)
            preset = resolve_task_preset(snap, "summarize")
            bound_model = build_chain_model(snap, preset)
            # Tracer is optional — pass None to run_consolidation when tracing
            # is disabled, otherwise the background LLM call is wrapped in
            # tracer.oneshot() so it shows up in `cubeloop trace ls` filterable
            # by conversation_id / user_id / oneshot_operation.
            tracer = getattr(self._app.state, "tracer", None)

            owner_task = asyncio.current_task()

            async def consolidate_after_cleanup() -> None:
                if ctx.execution is not None:
                    assert owner_task is not None
                    try:
                        await asyncio.shield(owner_task)
                        await self._require_reflection_authority(ctx, run_id)
                    except Exception:
                        logger.opt(exception=True).warning(
                            "consolidation: completion could not be verified for {}", run_id
                        )
                        return
                await mc.run_consolidation(
                    redis=self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    user_id=ctx.user_id,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    model=bound_model,
                    tracer=tracer,
                    session_maker=async_session_maker,
                    min_hours=min_hours,
                    min_runs=min_runs,
                    run_id=run_id,
                    authorize_transaction=(
                        lambda session: self._require_reflection_authority(
                            ctx, run_id, session=session
                        )
                    )
                    if ctx.execution is not None
                    else None,
                )

            task = asyncio.create_task(
                consolidate_after_cleanup(),
                name=f"memcons:{conversation_id}",
            )
            self._consolidation_tasks.add(task)
            task.add_done_callback(self._consolidation_tasks.discard)
        except Exception:
            logger.opt(exception=True).warning("memory consolidation gate failed")

    async def _bump_topic_activity(self, ctx: RunContext) -> None:
        """Bump ``Topic.last_activity_at`` so the sidebar reflects new traffic.

        Drives sidebar ordering and applies to any topic — solo or group.
        Uses a fresh session so it never bleeds into a caller's transaction.
        Best-effort: any failure (DB hiccup, timeout) is swallowed with a
        warning. The 5-second timeout prevents the bump from hanging the
        run's finally path if the connection pool is exhausted.
        """
        topic_id = ctx.topic_id
        if topic_id is None:
            return

        from cubeplex.db.engine import async_session_maker
        from cubeplex.repositories.topic import TopicRepository

        bump_session = async_session_maker()

        async def _do_bump() -> None:
            bump_repo = TopicRepository(
                bump_session,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                user_id=ctx.user_id,
            )
            await bump_repo.bump_activity(topic_id)
            await bump_session.commit()

        try:
            await asyncio.wait_for(_do_bump(), timeout=5.0)
        except (TimeoutError, asyncio.CancelledError) as exc:
            # Forcibly invalidate the connection so a mid-COMMIT timeout
            # doesn't leak a half-committed connection back to the pool.
            try:
                await bump_session.invalidate()
            except Exception:
                pass
            logger.warning("Topic activity bump timed out / cancelled: {}", exc)
        except Exception as exc:
            logger.warning("Failed to bump topic activity: {}", exc)
        finally:
            try:
                await bump_session.close()
            except Exception:
                pass

    @staticmethod
    def _resolve_sandbox_target(
        ctx: RunContext,
        workspace_sandbox_mode: Literal["per_user", "workspace"] = "per_user",
    ) -> tuple[str, str, str | None]:
        """Resolve ``(scope_type, scope_id, owner_user_id)`` for sandbox lookup.

        Delegates to ``cubeplex.sandbox.scope.resolve_sandbox_target_pure`` so
        agent runs, HTTP panels, and background task checks agree.
        """
        from cubeplex.sandbox.scope import resolve_sandbox_target_pure

        target = resolve_sandbox_target_pure(
            workspace_id=ctx.workspace_id,
            workspace_sandbox_mode=workspace_sandbox_mode,
            caller_user_id=ctx.user_id,
            conversation_id=ctx.conversation_id,
            is_group_chat=ctx.is_group_chat,
            conversation_creator_user_id=ctx.conversation_creator_user_id,
            topic_id=ctx.topic_id,
            topic_sandbox_mode=ctx.sandbox_mode,
            topic_creator_user_id=ctx.topic_creator_user_id,
        )
        return target.scope_type, target.scope_id, target.owner_user_id

    @classmethod
    async def _build_lazy_sandbox(
        cls,
        ctx: RunContext,
        *,
        skill_catalog: SkillCatalogService | None,
    ) -> LazySandbox:
        """Create a ``LazySandbox`` with provider-resolved workdir and capabilities."""
        from cubeplex.db.engine import async_session_maker as _sb_session_maker
        from cubeplex.sandbox.lazy import LazySandbox
        from cubeplex.sandbox.manager import get_sandbox_manager
        from cubeplex.sandbox.scope import resolve_sandbox_target_pure
        from cubeplex.sandbox.sync_events import UserSandboxSyncEventService

        sandbox_manager = get_sandbox_manager()
        scope_type: str
        scope_id: str
        owner_user_id: str | None
        resolve_run_fn = getattr(sandbox_manager, "resolve_run_sandbox_runtime", None)
        if callable(resolve_run_fn):
            target, provider, workdir = await sandbox_manager.resolve_run_sandbox_runtime(
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                resolve_target=lambda ws_mode: resolve_sandbox_target_pure(
                    workspace_id=ctx.workspace_id,
                    workspace_sandbox_mode=ws_mode,
                    caller_user_id=ctx.user_id,
                    conversation_id=ctx.conversation_id,
                    is_group_chat=ctx.is_group_chat,
                    conversation_creator_user_id=ctx.conversation_creator_user_id,
                    topic_id=ctx.topic_id,
                    topic_sandbox_mode=ctx.sandbox_mode,
                    topic_creator_user_id=ctx.topic_creator_user_id,
                ),
            )
            scope_type = target.scope_type
            scope_id = target.scope_id
            owner_user_id = target.owner_user_id
        else:
            scope_type, scope_id, owner_user_id = cls._resolve_sandbox_target(ctx)
            provider, workdir = await sandbox_manager.resolve_scope_runtime(
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
                scope_type=scope_type,
                scope_id=scope_id,
            )
        return LazySandbox(
            manager=sandbox_manager,
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=owner_user_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
            workdir=workdir,
            provider=provider,
            catalog=skill_catalog,
            event_service=UserSandboxSyncEventService(_sb_session_maker),
        )

    async def _build_run_sandbox(
        self,
        ctx: RunContext,
        *,
        run_id: str,
        skill_catalog: SkillCatalogService | None,
    ) -> Any:
        if ctx.execution_target_type == "desktop_device" and ctx.execution_device_id:
            router = getattr(self._app.state, "desktop_device_router", None)
            if router is None:
                raise RuntimeError("Desktop bridge router is not initialized")
            from cubeplex.sandbox.providers.desktop_bridge import DesktopBridgeSandbox

            return DesktopBridgeSandbox(
                device_id=ctx.execution_device_id,
                router=router,
                run_id=run_id,
                conversation_id=ctx.conversation_id,
            )
        from cubeplex.config import config

        if not config.get("sandbox.enabled", False):
            return None
        return await self._build_lazy_sandbox(ctx, skill_catalog=skill_catalog)

    @staticmethod
    async def _release_run_sandbox(
        sandbox: Any,
        *,
        sandbox_manager: Any,
        org_id: str,
        workspace_id: str,
    ) -> None:
        """Release the run's sandbox lease (if active) and close its client transport."""
        if not sandbox:
            return
        from cubeplex.sandbox.base import close_sandbox_handle
        from cubeplex.sandbox.lazy import LazySandbox

        if isinstance(sandbox, LazySandbox):
            if sandbox.initialized:
                with suppress(Exception):
                    await sandbox._manager.release(
                        sandbox.id,
                        org_id=org_id,
                        workspace_id=workspace_id,
                    )
        elif sandbox_manager is not None:
            with suppress(Exception):
                await sandbox_manager.release(
                    sandbox.id,
                    org_id=org_id,
                    workspace_id=workspace_id,
                )
        with suppress(Exception):
            await close_sandbox_handle(sandbox)

    async def _execute_run(
        self,
        *,
        run_id: str,
        conversation_id: str,
        content: str,
        attachments: list[str],
        ctx: RunContext,
        model_key: str | None = None,
        reasoning: ReasoningControl | None = None,
        llm_snapshot: Any | None = None,
        input_metadata: dict[str, Any] | None = None,
    ) -> None:
        from cubeplex.api.routes.v1.conversations import (
            _enqueue_search_index,
            _update_conversation_timestamp,
        )
        from cubeplex.middleware.citations.counter import (
            CitationCounter,
            citation_counter_var,
            citation_event_queue,
        )
        from cubeplex.schedules.completion_hook import record_scheduled_run_terminal_state
        from cubeplex.streams.subagent_events import subagent_event_queue

        sandbox = None
        sandbox_manager = None
        sandbox_create_task: asyncio.Task[Any] | None = None
        stream_task: asyncio.Task[None] | None = None
        usage_task: asyncio.Task[Any] | None = None
        catalog_session_ctx: Any | None = None
        catalog_session: Any | None = None
        skill_catalog: Any | None = None
        event_q: asyncio.Queue[tuple[str, Any, Any] | None] = asyncio.Queue(
            maxsize=HOST_EVENT_QUEUE_CAPACITY
        )
        cv_token = subagent_event_queue.set(event_q)

        citation_counter = CitationCounter(start=1)
        cc_token = citation_counter_var.set(citation_counter)
        ce_token = citation_event_queue.set(event_q)

        citation_buffers: dict[str | None, str] = {}
        turn_usage: dict[str, int] = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
        }
        last_context_tokens: int = 0
        # Re-enqueue the search index in `finally` on cancel/exception when
        # cubeloop may have written partial history before the failure. The
        # enqueue is idempotent (replace_for_conversation), so the flag is
        # only to skip a redundant enqueue on the happy path.
        search_index_enqueued = False
        claim_kwargs: _ClaimTokenKwargs = (
            {"claim_token": ctx.execution.attempt_id} if ctx.execution else {}
        )
        meta_claim_kwargs: _RunMetaClaimKwargs = (
            {**claim_kwargs, "conversation_id": conversation_id} if claim_kwargs else {}
        )

        async def emit_status(phase: str, detail: str | None = None) -> None:
            data: dict[str, str] = {"phase": phase}
            if detail:
                data["detail"] = detail
            await self._append_event(
                run_id,
                conversation_id,
                StatusEvent(
                    timestamp=datetime.now(UTC).isoformat(),
                    data=data,
                ),
                **claim_kwargs,
            )

        async def publish_event(event: AgentEvent) -> None:
            await self._append_event(run_id, conversation_id, event, **claim_kwargs)

        async def flush_citation_buffer(
            agent_key: str | None,
            fallback_agent_id: str | None,
        ) -> None:
            buf = citation_buffers.get(agent_key, "")
            if not buf:
                return
            from cubeplex.agents.schemas import TextDeltaEvent

            citation_buffers[agent_key] = ""
            await publish_event(
                TextDeltaEvent(
                    timestamp=datetime.now(UTC).isoformat(),
                    data={
                        "content": buf,
                        "usage": {"input_tokens": 0, "output_tokens": 0},
                    },
                    agent_id=fallback_agent_id,
                )
            )

        async def publish_stream_event(sse_event: AgentEvent, agent_key: str | None) -> None:
            if event_q_drainer is not None and event_q_drainer.done():
                # Surface auxiliary Redis publication failures through the
                # required Session consumer before the agent starts new work.
                event_q_drainer.result()
            if sse_event.type == "text_delta":
                buffered = citation_buffers.get(agent_key, "") + str(
                    sse_event.data.get("content", "")
                )
                citation_buffers[agent_key] = ""
                last_open = buffered.rfind("【")
                if last_open != -1 and "】" not in buffered[last_open:]:
                    citation_buffers[agent_key] = buffered[last_open:]
                    buffered = buffered[:last_open]
                if buffered:
                    sse_event.data["content"] = buffered
                    await publish_event(sse_event)
                return

            await flush_citation_buffer(agent_key, sse_event.agent_id)
            if sse_event.type == "usage":
                apply_last_llm_usage(turn_usage, sse_event.data)
                nonlocal last_context_tokens
                last_context_tokens = max(
                    last_context_tokens, sse_event.data.get("input_tokens", 0)
                )
            await publish_event(sse_event)

        # Drainer for the shared subagent/citation queue (see
        # _drain_subagent_citation_queue). Without this, subagent and
        # citation middleware push events that never reach the SSE
        # consumer, breaking live subagent rendering and live citations.
        # Typed `| None` so the success path can null it after the pre-Done
        # drain (see the DoneEvent block below) and the safety net in
        # `finally` skips when it already ran.
        event_q_drainer: asyncio.Task[None] | None = asyncio.create_task(
            _drain_subagent_citation_queue(
                event_q,
                publish_stream_event,
                actor_user_id=ctx.user_id,
                actor_display_name=ctx.sender_display_name,
            ),
            name=f"event_q_drainer:{run_id}",
        )

        # First sign of life on the stream: the frontend renders these
        # phases in the assistant placeholder instead of dead air while
        # snapshots / tools / MCP are prepared below.
        # Outer-scope default so `finally` can branch on terminal status.
        # The success path inside `try` overwrites this with the real
        # status returned by `_run_cubeloop_path`; on exception the default
        # "errored" applies, which keeps the existing teardown semantics.
        final_status: str = "errored"
        admission_worker_owned = False

        # Declared here so the except block can read model/provider/context_window
        # even when the exception is raised inside _run_cubeloop_path (a separate
        # call frame — locals().get() would never see it).
        extra_ref_holder: dict[str, Any] = {}

        try:
            with suppress(Exception):
                await emit_status("preparing")
            await self._require_execution_slot(ctx, run_id)
            if ctx.execution is not None:
                from cubeplex.db.engine import async_session_maker
                from cubeplex.services.conversation_execution import (
                    ConversationExecutionService,
                    ExecutionRevokedError,
                )

                try:
                    async with async_session_maker() as admission_session:
                        started = await ConversationExecutionService(
                            admission_session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                        ).record_run_started(
                            admission_id=ctx.execution.admission_id,
                            attempt_id=ctx.execution.attempt_id,
                            now=datetime.now(UTC),
                        )
                        await admission_session.commit()
                except (ExecutionRevokedError, LookupError) as exc:
                    raise asyncio.CancelledError("execution revoked before worker entry") from exc
                if not started:
                    ctx.execution_ownership_lost = True
                    raise RunClaimLost("worker did not acquire a fresh execution entry")
                admission_worker_owned = True
            # Open a long-lived session for the SkillCatalogService — used by
            # load_skill and LazySandbox (which pushes files to the sandbox on
            # first use). Same session is fine: skill reads are idempotent and
            # no writes happen here.
            try:
                from pathlib import Path

                from cubeplex.config import config as _cfg
                from cubeplex.db.engine import async_session_maker
                from cubeplex.skills.cache import SkillCache
                from cubeplex.skills.service import SkillCatalogService

                catalog_session_ctx = async_session_maker()
                catalog_session = await catalog_session_ctx.__aenter__()
                skill_catalog = SkillCatalogService(
                    session=catalog_session,
                    cache=SkillCache(
                        cache_root=Path(_cfg.get("skills.cache_root", "skills_cache"))
                    ),
                )
            except Exception as exc:
                logger.warning("Skill catalog unavailable for run: {}", exc)

            project = await project_for_run(ctx)
            sandbox_factory = getattr(self._app.state, "sandbox_factory", None)
            if project is not None:
                extra_ref_holder["creation"] = creation_mode(project)
                from cubeplex.services.creation_release import scoped

                skill_catalog = scoped(project, skill_catalog)
                sandbox = await run_sandbox(project, skill_catalog)
            elif sandbox_factory:
                sandbox = sandbox_factory()
            else:
                try:
                    sandbox = await self._build_run_sandbox(
                        ctx, run_id=run_id, skill_catalog=skill_catalog
                    )
                except Exception as exc:
                    logger.warning("Sandbox unavailable, continuing without: {}", exc)
                    await emit_status("sandbox_failed", detail=str(exc))

            # Resolve effective model + context_window for the DoneEvent. The
            # actual cubeloop.Provider construction happens inside _run_cubeloop_path.
            # Resolve current credentials/configuration when this attempt binds,
            # including queued starts and resumes. Admission freezes model refs,
            # not an old credential-bearing snapshot.
            from cubeplex.db.engine import async_session_maker
            from cubeplex.llm.resolver import parse_model_ref, resolve_model_preset
            from cubeplex.llm.snapshot import load_llm_snapshot

            context_window: int = 0
            try:
                async with async_session_maker() as ctx_session:
                    ctx_snap = await load_llm_snapshot(
                        ctx_session, ctx.org_id, self._app.state.encryption_backend
                    )
                    await ctx_session.commit()
                extra_ref_holder["llm_snapshot"] = ctx_snap
                _ctx_preset = (
                    ctx.execution.execution.model_preset()
                    if ctx.execution is not None
                    else resolve_model_preset(ctx_snap, None)
                )
                _slug, _mid = parse_model_ref(_ctx_preset.chain[0])
                _model_cfg = next(m for m in ctx_snap.providers[_slug].models if m.id == _mid)
                context_window = int(_model_cfg.context_window or 0)
            except Exception as exc:
                logger.debug("Could not resolve context_window for DoneEvent: {}", exc)

            effective_system_prompt, memory_enabled = await self._load_agent_config_for_run(
                ctx, catalog_session
            )
            if project is not None:
                memory_enabled = False

            # Inject the available-skills list so the model knows what it can
            # load via load_skill. Without this the load_skill tool exists but
            # the agent never learns which skills are available, so it never
            # uses them. Appended as a stable suffix (same enabled set across
            # turns) to preserve the prompt-cache prefix.
            try:
                if skill_catalog is not None:
                    _enabled_skills = await skill_catalog.list_enabled_for_workspace(
                        ctx.workspace_id, org_id=ctx.org_id
                    )
                    if _enabled_skills:
                        from cubeplex.prompts.skills import SKILLS_PROMPT_TEMPLATE

                        _skills_list = "\n".join(
                            f"- `{s.name}` — {s.description}"
                            for s in sorted(_enabled_skills, key=lambda s: s.name)
                        )
                        effective_system_prompt += "\n\n" + SKILLS_PROMPT_TEMPLATE.format(
                            skills_list=_skills_list
                        )
            except Exception as exc:
                logger.warning("Failed to inject available-skills list: {}", exc)

            # show_widget short stub — always-on at a fixed spot so the cache
            # prefix stays deterministic (tool is always registered). Full
            # playbook is the preinstalled `show-widget` skill. See
            # backend/docs/prompt-cache-discipline.md and prompts/widget.py.
            from cubeplex.prompts.persona import (
                PERSONA_AUTHORING_BLOCK,
                PERSONA_AUTHORING_BLOCK_NO_MEMORY,
            )
            from cubeplex.prompts.widget import WIDGET_GUIDELINES

            effective_system_prompt += "\n\n" + (
                PERSONA_AUTHORING_BLOCK if memory_enabled else PERSONA_AUTHORING_BLOCK_NO_MEMORY
            )
            effective_system_prompt += "\n\n" + WIDGET_GUIDELINES

            final_status = await self._run_cubeloop_path(
                ctx=ctx,
                run_id=run_id,
                conversation_id=conversation_id,
                content=content,
                attachments=attachments,
                effective_system_prompt=effective_system_prompt,
                publish_stream_event=publish_stream_event,
                flush_citation_buffer=flush_citation_buffer,
                citation_buffers=citation_buffers,
                sandbox=sandbox,
                skill_catalog=skill_catalog,
                catalog_session=catalog_session,
                trigger=ctx.trigger,
                extra_ref_holder=extra_ref_holder,
                model_key=model_key,
                reasoning=reasoning,
                input_metadata=input_metadata,
                memory_enabled=memory_enabled,
            )
            # Kick the session-usage aggregate NOW so it overlaps the queue
            # drain below — both must finish before DoneEvent, so running
            # them concurrently trims the last-token→done tail. The three
            # bookkeeping writes (timestamp / topic bump / search-index
            # enqueue) moved AFTER DoneEvent: nothing the frontend needs on
            # `done` depends on them.
            from cubeplex.services.usage import SessionUsage, get_session_usage

            async def _query_session_usage() -> SessionUsage:
                from cubeplex.db.engine import async_session_maker

                async with async_session_maker() as billing_session:
                    return await get_session_usage(billing_session, conversation_id)

            usage_task = asyncio.create_task(_query_session_usage(), name=f"session_usage:{run_id}")
            # Drain the subagent/citation queue BEFORE DoneEvent: SSE
            # consumers (and the frontend) close on `done`, so any event
            # still sitting in the drainer after the final tool call would
            # be dropped — leaving last-turn 【N-M】 markers without hover
            # data and last-turn subagent text missing until the
            # conversation is reloaded. Bounded wait_for so a stuck
            # consumer can't block run teardown forever (mirrors the
            # safety pattern in the `finally` block).
            if event_q_drainer is not None:
                await _finish_subagent_citation_queue(event_q, event_q_drainer)
                event_q_drainer = None
            # --- Aggregate session-level token totals (kicked pre-drain) ---
            session_usage: SessionUsage = {
                "total_input_tokens": 0,
                "total_output_tokens": 0,
                "total_cache_read_tokens": 0,
                "total_cache_write_tokens": 0,
            }
            try:
                session_usage = await usage_task
            except Exception:
                logger.warning("Failed to query session usage for done event")

            # paused_hitl is a terminal-but-not-done state from the
            # frontend's perspective: the run task is over (worker
            # released), but the conversation is still waiting on the
            # user's HITL answer. Stamp data.paused so the frontend's
            # done handler preserves pendingAsk / pendingConfirmMap
            # instead of wiping them via finalizeCompletedStream.
            done_data: dict[str, Any] = {
                "usage": {
                    "turn": dict(turn_usage),
                    "session": session_usage,
                    "context_window": context_window,
                    "context_tokens": last_context_tokens,
                }
            }
            if final_status == "paused_hitl":
                done_data["paused"] = True

            await self._append_event(
                run_id,
                conversation_id,
                DoneEvent(
                    timestamp=datetime.now(UTC).isoformat(),
                    data=done_data,
                ),
                **claim_kwargs,
            )
            # Mark the run terminal AFTER appending DoneEvent so the SSE consumer
            # cannot observe active_run=None with no more events (which would cause
            # it to exit before the DoneEvent is in the Redis stream). T6 classifies
            # the success terminal state: "completed" or "paused_hitl"; the latter
            # means the agent detached on a new pending HITL request.
            await update_run_meta(
                self._redis,
                prefix=self._key_prefix,
                run_id=run_id,
                status=final_status,
                **meta_claim_kwargs,
            )
            if final_status == "paused_hitl":
                AGENT_HITL_PAUSES.inc()
            await record_scheduled_run_terminal_state(run_id=run_id, run_status=final_status)
            # Post-done bookkeeping: the stream is closed, so failures here
            # must not surface as SSE error events — log and move on. The
            # search-index enqueue still runs after cubeloop finished writing
            # history (that happened inside agent.prompt()); `done` never
            # depended on it.
            try:
                await _update_conversation_timestamp(
                    conversation_id,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    user_id=ctx.user_id,
                )
                await self._bump_topic_activity(ctx)
            except Exception:
                logger.opt(exception=True).warning("post-done activity bookkeeping failed")
            try:
                await _enqueue_search_index(
                    conversation_id,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    user_id=ctx.user_id,
                )
                search_index_enqueued = True
            except Exception:
                logger.opt(exception=True).warning("post-done search-index enqueue failed")
            await self._maybe_consolidate_memory(
                conversation_id=conversation_id,
                run_id=run_id,
                ctx=ctx,
                cached_snapshot=extra_ref_holder.get("llm_snapshot"),
                memory_enabled=memory_enabled,
            )
        except asyncio.CancelledError:
            # Defense in depth: cubeloop backfills tool_results for tool_calls
            # left dangling by a cancel, but if that cleanup was itself cut
            # short the persisted thread would still have orphan tool_calls
            # and every later turn would 400. Repair here too — idempotent, so
            # it's a no-op when cubeloop already handled it.
            if ctx.execution is not None:
                await self._require_execution_slot(ctx, run_id)
                await self._record_user_cancel(
                    run_id=run_id, conversation_id=conversation_id, ctx=ctx
                )
                final_status = await self._owned_terminal_status(ctx, run_id) or "cancelled"
            else:
                await self._record_user_cancel(run_id=run_id, conversation_id=conversation_id)
                final_status = "cancelled"
            raise
        except Exception as exc:
            persisted_terminal = await self._owned_terminal_status(ctx, run_id)
            if persisted_terminal is not None:
                final_status = persisted_terminal
                logger.warning("Run {} terminal write survived a lost response: {}", run_id, exc)
                return
            await self._begin_execution_finalization(ctx, run_id)
            logger.opt(exception=True).error("Run {} failed: {}", run_id, exc)
            # Model/provider/context_window are fallbacks for non-cubeloop
            # exceptions. Cubeloop typed errors already carry tokens_in etc.
            _classify_params: dict[str, Any] = {
                "model": extra_ref_holder.get("model_id"),
                "provider": extra_ref_holder.get("provider_name"),
                "context_window": extra_ref_holder.get("model_context_window") or None,
            }
            _classify_params = {k: v for k, v in _classify_params.items() if v is not None}
            _err_code, _err_params = classify_exception(exc, **_classify_params)
            _err_message = _message_for_run_exception(exc, _err_code, _err_params)
            final_status = "failed"
            await update_run_meta(
                self._redis,
                prefix=self._key_prefix,
                run_id=run_id,
                status="failed",
                error_code=_err_code.value,
                error_params=json.dumps(_err_params, ensure_ascii=False),
                error_message=_err_message,
                **meta_claim_kwargs,
            )
            await record_scheduled_run_terminal_state(run_id=run_id, run_status="failed")
            with suppress(Exception):
                await set_conversation_last_error(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    run_id=run_id,
                    error_code=_err_code.value,
                    error_params=json.dumps(_err_params, ensure_ascii=False),
                    error_message=_err_message,
                    ttl_seconds=self._run_event_ttl_seconds,
                    **claim_kwargs,
                )
            with suppress(Exception):
                await self._append_error(
                    run_id,
                    conversation_id,
                    message=_err_message,
                    details=str(exc),
                    exc=exc,
                    params=_classify_params,
                    **claim_kwargs,
                )
        finally:
            self._protect_cleanup(run_id)
            if ctx.execution is not None:
                try:
                    await self._require_execution_slot(ctx, run_id)
                except (RunClaimLost, Exception):
                    ctx.execution_ownership_lost = True
            sandbox_middleware = extra_ref_holder.get("sandbox_middleware")
            if sandbox_middleware is not None:
                with suppress(Exception):
                    await sandbox_middleware.finalize_run()

            # If we got here via cancel/exception, the success path's
            # enqueue was skipped. Cubeloop may still have written partial
            # history (user message + any completed assistant/tool turns)
            # before the failure, so enqueue best-effort here. The job is
            # idempotent; the worker re-chunks whatever history exists.
            if not search_index_enqueued and not ctx.execution_ownership_lost:
                with suppress(Exception):
                    await _enqueue_search_index(
                        conversation_id,
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                        user_id=ctx.user_id,
                    )

            if stream_task is not None and not stream_task.done():
                stream_task.cancel()
                with suppress(asyncio.CancelledError):
                    await stream_task

            # Error/cancel paths can bail between kicking the usage query
            # and awaiting it — reap it so the task doesn't leak.
            if usage_task is not None and not usage_task.done():
                usage_task.cancel()
                with suppress(asyncio.CancelledError, Exception):
                    await usage_task

            # Safety net for error/cancel paths that bypassed the
            # pre-DoneEvent drain — shut the drainer down so the task
            # doesn't leak. The success path nulls `event_q_drainer` after
            # its own drain, so this block is a no-op then.
            if event_q_drainer is not None:
                with suppress(asyncio.CancelledError, Exception):
                    await _finish_subagent_citation_queue(event_q, event_q_drainer)

            if sandbox_create_task is not None and not sandbox_create_task.done():
                sandbox_create_task.cancel()
                with suppress(asyncio.CancelledError):
                    await sandbox_create_task

            try:
                subagent_event_queue.reset(cv_token)
            except ValueError:
                subagent_event_queue.set(None)
            try:
                citation_counter_var.reset(cc_token)
            except ValueError:
                citation_counter_var.set(None)
            try:
                citation_event_queue.reset(ce_token)
            except ValueError:
                citation_event_queue.set(None)

            steering_agent = extra_ref_holder.get("steering_agent")
            current_agent = self._agents.get(run_id)
            registration_replaced = _registration_was_replaced(
                current_agent=current_agent,
                originating_agent=steering_agent,
                ownership_lost=ctx.execution_ownership_lost,
            )
            if not registration_replaced:
                if final_status != "paused_hitl":
                    await self._steering_delivery.finalize_run(
                        run_id,
                        cancel_uncommitted=final_status == "cancelled",
                    )
                if steering_agent is not None:
                    await self._steering_delivery.unregister(
                        run_id,
                        session=steering_agent.session,
                    )
                    current_agent = self._agents.get(run_id)
                    if current_agent is steering_agent:
                        self._remove_agent_for_attempt(run_id, steering_agent)
                    elif current_agent is not None:
                        registration_replaced = True
            # Release the turn lock BEFORE the sandbox/session teardown below:
            # `done` has already been emitted, and holding the active-run key
            # through a (remote) sandbox release gave the next send a 409
            # window. Sandbox release is only an activity-timestamp update —
            # a new run re-acquiring the same scope sandbox is unaffected.
            #
            # paused_hitl: keep the Redis active-run key as the lock that
            # blocks `start_run` from spawning a brand-new turn while the
            # user still owes an answer. Clearing it here would let a
            # racing send pass create_run() and skip the DB-pending guard
            # in start_run (the guard only fires when create_run failed),
            # orphaning the paused turn. The respond / cancel paths clear
            # the lock when they terminate.
            if final_status != "paused_hitl" and not registration_replaced:
                outcome_recorded = not admission_worker_owned or (
                    await self._record_execution_terminal_outcome(ctx, final_status)
                )
                if not outcome_recorded:
                    logger.warning(
                        "Run {} terminal outcome was not persisted; leaving cleanup pending",
                        run_id,
                    )
                # Keep durable cleanup pending if release or expiry fails.
                released = outcome_recorded and await clear_active_run(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    run_id=run_id,
                    **claim_kwargs,
                )
                expired = outcome_recorded and await expire_run_data(
                    self._redis,
                    prefix=self._key_prefix,
                    run_id=run_id,
                    ttl_seconds=self._run_event_ttl_seconds,
                    **claim_kwargs,
                )
                if ctx.execution is not None and released and expired:
                    from cubeplex.agents.checkpointer import shared_checkpointer
                    from cubeplex.db.engine import async_session_maker
                    from cubeplex.services.conversation_execution import (
                        ConversationExecutionService,
                    )

                    async with shared_checkpointer() as receipt_cp:
                        pending = await receipt_cp.load_pending(conversation_id)
                    if pending is None or pending[1] != run_id:
                        async with async_session_maker() as admission_session:
                            admission_finished = await ConversationExecutionService(
                                admission_session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                            ).record_run_finished(
                                admission_id=ctx.execution.admission_id,
                                attempt_id=ctx.execution.attempt_id,
                                worker_started=admission_worker_owned,
                                now=datetime.now(UTC),
                            )
                            await admission_session.commit()
                        if (
                            admission_finished
                            and input_metadata is not None
                            and input_metadata.get("source") == "background_task"
                        ):
                            _notice_id = input_metadata.get("notice_id")
                            _input_id = input_metadata.get("input_id")
                            if isinstance(_notice_id, str) and isinstance(_input_id, str):
                                from cubeplex.services.background_task_delivery import (
                                    BackgroundTaskDeliveryService,
                                )

                                async with async_session_maker() as _notice_session:
                                    _notice_delivery = BackgroundTaskDeliveryService(
                                        _notice_session,
                                        org_id=ctx.org_id,
                                        workspace_id=ctx.workspace_id,
                                    )
                                    async with shared_checkpointer() as _notice_cp:
                                        _notice_checkpoint = await _notice_cp.load(conversation_id)
                                    _notice_in_history = bool(
                                        _notice_checkpoint is not None
                                        and any(
                                            getattr(message, "metadata", {}).get("notice_id")
                                            == _notice_id
                                            for message in _notice_checkpoint.messages
                                        )
                                    )
                                    if _notice_in_history:
                                        await _notice_delivery.acknowledge_history(
                                            notice_id=_notice_id,
                                            run_id=run_id,
                                            input_id=_input_id,
                                            now=datetime.now(UTC),
                                        )
                                    else:
                                        await _notice_delivery.settle_uncommitted_attempt(
                                            notice_id=_notice_id,
                                            run_id=run_id,
                                            input_id=_input_id,
                                            discard_cancelled_initial=(final_status == "cancelled"),
                                        )
                                    await _notice_session.commit()

            await self._release_run_sandbox(
                sandbox,
                sandbox_manager=sandbox_manager,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
            )

            if catalog_session_ctx is not None:
                with suppress(Exception):
                    await catalog_session_ctx.__aexit__(None, None, None)

    async def _execute_respond_run(
        self,
        *,
        run_id: str,
        conversation_id: str,
        question_id: str,
        answer: Any,
        claim_token: str,
        ctx: RunContext,
        llm_snapshot: Any | None = None,
    ) -> None:
        """Spawn-wrapper around :meth:`_run_cubeloop_respond_path`.

        Mirrors :meth:`_execute_run` for the resume path. Reuses the
        original ``run_id`` (events stream into the same Redis key the SSE
        consumer is still tailing), so this:

        * does NOT call :func:`update_run_meta` on terminal — the respond
          path's CAS-guarded :func:`finalize_run_meta_if_claim_matches`
          already wrote the terminal status. A naive ``update_run_meta``
          here would defeat the CAS;
        * still emits ``DoneEvent`` so the SSE consumer can close cleanly;
        * still clears the active-run pointer + expires run data in
          ``finally`` — exactly like the prompt path. ``claim_resume``
          handles the case where the active pointer is gone but the meta
          row still exists (paused_hitl status).

        The leading setup (citation counter, subagent/citation drainer,
        sandbox + skill catalog resolution, AgentConfig system-prompt
        merge, available-skills suffix, widget stub suffix) is
        identical to ``_execute_run``'s — keeping it byte-stable preserves
        the prompt cache prefix across pause/resume.
        """
        from cubeplex.api.routes.v1.conversations import (
            _enqueue_search_index,
            _update_conversation_timestamp,
        )
        from cubeplex.middleware.citations.counter import (
            CitationCounter,
            citation_counter_var,
            citation_event_queue,
        )
        from cubeplex.schedules.completion_hook import record_scheduled_run_terminal_state
        from cubeplex.streams.subagent_events import subagent_event_queue

        sandbox = None
        sandbox_manager = None
        sandbox_create_task: asyncio.Task[Any] | None = None
        stream_task: asyncio.Task[None] | None = None
        catalog_session_ctx: Any | None = None
        catalog_session: Any | None = None
        skill_catalog: Any | None = None
        event_q: asyncio.Queue[tuple[str, Any, Any] | None] = asyncio.Queue(
            maxsize=HOST_EVENT_QUEUE_CAPACITY
        )
        cv_token = subagent_event_queue.set(event_q)

        citation_counter = CitationCounter(start=1)
        cc_token = citation_counter_var.set(citation_counter)
        ce_token = citation_event_queue.set(event_q)

        citation_buffers: dict[str | None, str] = {}
        turn_usage: dict[str, int] = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "cache_write_tokens": 0,
        }
        last_context_tokens: int = 0
        # Re-enqueue the search index in `finally` on cancel/exception when
        # cubeloop may have written partial history before the failure. The
        # enqueue is idempotent (replace_for_conversation), so the flag is
        # only to skip a redundant enqueue on the happy path.
        search_index_enqueued = False

        async def emit_status(phase: str, detail: str | None = None) -> None:
            data: dict[str, str] = {"phase": phase}
            if detail:
                data["detail"] = detail
            await self._append_event(
                run_id,
                conversation_id,
                StatusEvent(
                    timestamp=datetime.now(UTC).isoformat(),
                    data=data,
                ),
                **claim_kwargs,
            )

        async def publish_event(event: AgentEvent) -> None:
            await self._append_event(run_id, conversation_id, event, **claim_kwargs)

        async def flush_citation_buffer(
            agent_key: str | None,
            fallback_agent_id: str | None,
        ) -> None:
            buf = citation_buffers.get(agent_key, "")
            if not buf:
                return
            from cubeplex.agents.schemas import TextDeltaEvent

            citation_buffers[agent_key] = ""
            await publish_event(
                TextDeltaEvent(
                    timestamp=datetime.now(UTC).isoformat(),
                    data={
                        "content": buf,
                        "usage": {"input_tokens": 0, "output_tokens": 0},
                    },
                    agent_id=fallback_agent_id,
                )
            )

        async def publish_stream_event(sse_event: AgentEvent, agent_key: str | None) -> None:
            if event_q_drainer is not None and event_q_drainer.done():
                event_q_drainer.result()
            if sse_event.type == "text_delta":
                buffered = citation_buffers.get(agent_key, "") + str(
                    sse_event.data.get("content", "")
                )
                citation_buffers[agent_key] = ""
                last_open = buffered.rfind("【")
                if last_open != -1 and "】" not in buffered[last_open:]:
                    citation_buffers[agent_key] = buffered[last_open:]
                    buffered = buffered[:last_open]
                if buffered:
                    sse_event.data["content"] = buffered
                    await publish_event(sse_event)
                return

            await flush_citation_buffer(agent_key, sse_event.agent_id)
            if sse_event.type == "usage":
                apply_last_llm_usage(turn_usage, sse_event.data)
                nonlocal last_context_tokens
                last_context_tokens = max(
                    last_context_tokens, sse_event.data.get("input_tokens", 0)
                )
            await publish_event(sse_event)

        event_q_drainer: asyncio.Task[None] | None = asyncio.create_task(
            _drain_subagent_citation_queue(
                event_q,
                publish_stream_event,
                actor_user_id=ctx.user_id,
                actor_display_name=ctx.sender_display_name,
            ),
            name=f"event_q_drainer_respond:{run_id}",
        )

        # Declared here so the except block can read model/provider/context_window
        # even when the exception is raised inside _run_cubeloop_respond_path (a
        # separate call frame — locals().get() would never see it).
        extra_ref_holder: dict[str, Any] = {}
        durable_final_status = "errored"
        resume_ownership_lost = False
        claim_kwargs: _ClaimTokenKwargs = {"claim_token": claim_token} if ctx.execution else {}
        meta_claim_kwargs: _RunMetaClaimKwargs = (
            {**claim_kwargs, "conversation_id": conversation_id} if claim_kwargs else {}
        )

        try:
            await self._require_execution_slot(ctx, run_id)
            if ctx.execution is not None:
                from cubeplex.db.engine import async_session_maker
                from cubeplex.services.conversation_execution import (
                    ConversationExecutionService,
                    ExecutionRevokedError,
                )

                try:
                    async with async_session_maker() as admission_session:
                        await ConversationExecutionService(
                            admission_session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
                        ).require_run_authority(
                            admission_id=ctx.execution.admission_id,
                            attempt_id=ctx.execution.start_token,
                        )
                except (ExecutionRevokedError, LookupError) as exc:
                    raise asyncio.CancelledError("resume execution was revoked") from exc
            try:
                from pathlib import Path

                from cubeplex.config import config as _cfg
                from cubeplex.db.engine import async_session_maker
                from cubeplex.skills.cache import SkillCache
                from cubeplex.skills.service import SkillCatalogService

                catalog_session_ctx = async_session_maker()
                catalog_session = await catalog_session_ctx.__aenter__()
                skill_catalog = SkillCatalogService(
                    session=catalog_session,
                    cache=SkillCache(
                        cache_root=Path(_cfg.get("skills.cache_root", "skills_cache"))
                    ),
                )
            except Exception as exc:
                logger.warning("Skill catalog unavailable for respond run: {}", exc)

            project = await project_for_run(ctx)
            sandbox_factory = getattr(self._app.state, "sandbox_factory", None)
            if project is not None:
                extra_ref_holder["creation"] = creation_mode(project)
                from cubeplex.services.creation_release import scoped

                skill_catalog = scoped(project, skill_catalog)
                sandbox = await run_sandbox(project, skill_catalog)
            elif sandbox_factory:
                sandbox = sandbox_factory()
            else:
                try:
                    sandbox = await self._build_run_sandbox(
                        ctx, run_id=run_id, skill_catalog=skill_catalog
                    )
                except Exception as exc:
                    logger.warning("Sandbox unavailable, continuing without: {}", exc)
                    await emit_status("sandbox_failed", detail=str(exc))

            # Stash snapshot in extra_ref_holder so _build_agent_for_conversation
            # reuses it via _run_cubeloop_respond_path (Fix-8).
            from cubeplex.db.engine import async_session_maker
            from cubeplex.llm.resolver import parse_model_ref, resolve_model_preset
            from cubeplex.llm.snapshot import load_llm_snapshot

            context_window: int = 0
            try:
                from cubeplex.llm.snapshot import LLMSnapshot

                if isinstance(llm_snapshot, LLMSnapshot):
                    ctx_snap = llm_snapshot
                else:
                    async with async_session_maker() as ctx_session:
                        ctx_snap = await load_llm_snapshot(
                            ctx_session, ctx.org_id, self._app.state.encryption_backend
                        )
                        await ctx_session.commit()
                extra_ref_holder["llm_snapshot"] = ctx_snap
                _ctx_preset = (
                    ctx.execution.execution.model_preset()
                    if ctx.execution is not None
                    else resolve_model_preset(ctx_snap, None)
                )
                _slug, _mid = parse_model_ref(_ctx_preset.chain[0])
                _model_cfg = next(m for m in ctx_snap.providers[_slug].models if m.id == _mid)
                context_window = int(_model_cfg.context_window or 0)
            except Exception as exc:
                logger.debug("Could not resolve context_window for respond DoneEvent: {}", exc)

            effective_system_prompt, memory_enabled = await self._load_agent_config_for_run(
                ctx, catalog_session
            )
            if project is not None:
                memory_enabled = False

            try:
                if skill_catalog is not None:
                    _enabled_skills = await skill_catalog.list_enabled_for_workspace(
                        ctx.workspace_id, org_id=ctx.org_id
                    )
                    if _enabled_skills:
                        from cubeplex.prompts.skills import SKILLS_PROMPT_TEMPLATE

                        _skills_list = "\n".join(
                            f"- `{s.name}` — {s.description}"
                            for s in sorted(_enabled_skills, key=lambda s: s.name)
                        )
                        effective_system_prompt += "\n\n" + SKILLS_PROMPT_TEMPLATE.format(
                            skills_list=_skills_list
                        )
            except Exception as exc:
                logger.warning("Failed to inject available-skills list (respond): {}", exc)

            from cubeplex.prompts.persona import (
                PERSONA_AUTHORING_BLOCK,
                PERSONA_AUTHORING_BLOCK_NO_MEMORY,
            )
            from cubeplex.prompts.widget import WIDGET_GUIDELINES

            effective_system_prompt += "\n\n" + (
                PERSONA_AUTHORING_BLOCK if memory_enabled else PERSONA_AUTHORING_BLOCK_NO_MEMORY
            )
            effective_system_prompt += "\n\n" + WIDGET_GUIDELINES

            done_emitted = False

            async def drain_projection_before_terminal_commit() -> None:
                nonlocal event_q_drainer
                if event_q_drainer is None:
                    return
                await _finish_subagent_citation_queue(event_q, event_q_drainer)
                event_q_drainer = None

            async def emit_done_before_terminal_commit(status: str) -> None:
                nonlocal done_emitted
                from cubeplex.services.usage import SessionUsage, get_session_usage

                session_usage: SessionUsage = {
                    "total_input_tokens": 0,
                    "total_output_tokens": 0,
                    "total_cache_read_tokens": 0,
                    "total_cache_write_tokens": 0,
                }
                try:
                    from cubeplex.db.engine import async_session_maker

                    async with async_session_maker() as billing_session:
                        session_usage = await get_session_usage(billing_session, conversation_id)
                except Exception:
                    logger.warning("Failed to query session usage for respond done event")

                done_data: dict[str, Any] = {
                    "usage": {
                        "turn": dict(turn_usage),
                        "session": session_usage,
                        "context_window": context_window,
                        "context_tokens": last_context_tokens,
                    }
                }
                if status == "paused_hitl":
                    done_data["paused"] = True

                await self._append_event(
                    run_id,
                    conversation_id,
                    DoneEvent(
                        timestamp=utc_isoformat(datetime.now(UTC)),
                        data=done_data,
                    ),
                    **claim_kwargs,
                )
                done_emitted = True

            final_status = await self._run_cubeloop_respond_path(
                ctx=ctx,
                run_id=run_id,
                conversation_id=conversation_id,
                question_id=question_id,
                answer=answer,
                claim_token=claim_token,
                effective_system_prompt=effective_system_prompt,
                publish_stream_event=publish_stream_event,
                flush_citation_buffer=flush_citation_buffer,
                citation_buffers=citation_buffers,
                sandbox=sandbox,
                skill_catalog=skill_catalog,
                catalog_session=catalog_session,
                extra_ref_holder=extra_ref_holder,
                before_terminal_commit=drain_projection_before_terminal_commit,
                emit_done_before_terminal_commit=emit_done_before_terminal_commit,
                memory_enabled=memory_enabled,
            )
            durable_final_status = final_status
            if not done_emitted:
                await emit_done_before_terminal_commit(final_status)
            # Post-done bookkeeping: the stream is already closed and status
            # committed, so failures here must not turn a settled turn into an
            # error (mirrors _execute_run).
            try:
                await _update_conversation_timestamp(
                    conversation_id,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    user_id=ctx.user_id,
                )
                await self._bump_topic_activity(ctx)
            except Exception:
                logger.opt(exception=True).warning("post-done respond activity bookkeeping failed")
            try:
                await _enqueue_search_index(
                    conversation_id,
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    user_id=ctx.user_id,
                )
                search_index_enqueued = True
            except Exception:
                logger.opt(exception=True).warning("post-done respond search-index enqueue failed")
            if final_status == "paused_hitl":
                AGENT_HITL_PAUSES.inc()
            await record_scheduled_run_terminal_state(run_id=run_id, run_status=final_status)
            await self._maybe_consolidate_memory(
                conversation_id=conversation_id,
                run_id=run_id,
                ctx=ctx,
                cached_snapshot=extra_ref_holder.get("llm_snapshot"),
                memory_enabled=memory_enabled,
            )
        except asyncio.CancelledError:
            # Mirror prompt-path cancel handling. We bypass the CAS guard
            # on cancel because cancel is itself the takeover signal — the
            # cancel route already set the meta state appropriately.
            if ctx.execution is not None:
                await self._record_user_cancel(
                    run_id=run_id, conversation_id=conversation_id, ctx=ctx
                )
                durable_final_status = await self._owned_terminal_status(ctx, run_id) or "cancelled"
            else:
                await self._record_user_cancel(run_id=run_id, conversation_id=conversation_id)
                durable_final_status = "cancelled"
            raise
        except ResumeConflict:
            # A newer claim owns this run. The old attempt must not append an
            # error, terminal metadata, or DoneEvent into the new owner's
            # stream after its claim-fenced finalization was rejected.
            resume_ownership_lost = True
            logger.warning("Respond run {} lost its claim before finalization", run_id)
        except Exception as exc:
            persisted_terminal = await self._owned_terminal_status(ctx, run_id)
            if persisted_terminal is not None:
                durable_final_status = persisted_terminal
                logger.warning(
                    "Respond run {} was already terminal before failure: {}", run_id, exc
                )
                return
            await self._begin_execution_finalization(ctx, run_id)
            logger.opt(exception=True).error("Respond run {} failed: {}", run_id, exc)
            # Don't clear DB pending — leaving it allows the user to retry
            # the answer. Don't finalize meta status here either: if the body
            # finally block already ran, it CAS-wrote whatever status
            # applies; if we crashed before that, the stale-run sweeper
            # picks the row up. But do persist the error fields so the
            # run list and replay can show the reason.
            # Model/provider/context_window are fallbacks for non-cubeloop
            # exceptions. Cubeloop typed errors already carry tokens_in etc.
            _classify_params: dict[str, Any] = {
                "model": extra_ref_holder.get("model_id"),
                "provider": extra_ref_holder.get("provider_name"),
                "context_window": extra_ref_holder.get("model_context_window") or None,
            }
            _classify_params = {k: v for k, v in _classify_params.items() if v is not None}
            _err_code, _err_params = classify_exception(exc, **_classify_params)
            _err_message = _message_for_run_exception(exc, _err_code, _err_params)
            with suppress(Exception):
                await update_run_meta(
                    self._redis,
                    prefix=self._key_prefix,
                    run_id=run_id,
                    status="errored" if ctx.execution else None,
                    error_code=_err_code.value,
                    error_params=json.dumps(_err_params, ensure_ascii=False),
                    error_message=_err_message,
                    **meta_claim_kwargs,
                )
            with suppress(Exception):
                await set_conversation_last_error(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    run_id=run_id,
                    error_code=_err_code.value,
                    error_params=json.dumps(_err_params, ensure_ascii=False),
                    error_message=_err_message,
                    ttl_seconds=self._run_event_ttl_seconds,
                    **claim_kwargs,
                )
            with suppress(Exception):
                await self._append_error(
                    run_id,
                    conversation_id,
                    message=_err_message,
                    details=str(exc),
                    exc=exc,
                    params=_classify_params,
                    **claim_kwargs,
                )
        finally:
            self._protect_cleanup(run_id)
            if ctx.execution is not None:
                try:
                    await self._require_execution_slot(ctx, run_id)
                except (RunClaimLost, Exception):
                    ctx.execution_ownership_lost = True
                resume_ownership_lost = resume_ownership_lost or ctx.execution_ownership_lost
            sandbox_middleware = extra_ref_holder.get("sandbox_middleware")
            if sandbox_middleware is not None:
                with suppress(Exception):
                    await sandbox_middleware.finalize_run()

            # Mirror the prompt-path safety net: cancel/exception bypassed
            # the success-path enqueue, but cubeloop may have written partial
            # history before the failure. Idempotent enqueue.
            if not search_index_enqueued and not resume_ownership_lost:
                with suppress(Exception):
                    await _enqueue_search_index(
                        conversation_id,
                        org_id=ctx.org_id,
                        workspace_id=ctx.workspace_id,
                        user_id=ctx.user_id,
                    )

            if stream_task is not None and not stream_task.done():
                stream_task.cancel()
                with suppress(asyncio.CancelledError):
                    await stream_task

            if event_q_drainer is not None:
                with suppress(asyncio.CancelledError, Exception):
                    await _finish_subagent_citation_queue(event_q, event_q_drainer)

            if sandbox_create_task is not None and not sandbox_create_task.done():
                sandbox_create_task.cancel()
                with suppress(asyncio.CancelledError):
                    await sandbox_create_task

            try:
                subagent_event_queue.reset(cv_token)
            except ValueError:
                subagent_event_queue.set(None)
            try:
                citation_counter_var.reset(cc_token)
            except ValueError:
                citation_counter_var.set(None)
            try:
                citation_event_queue.reset(ce_token)
            except ValueError:
                citation_event_queue.set(None)

            await self._release_run_sandbox(
                sandbox,
                sandbox_manager=sandbox_manager,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
            )

            if catalog_session_ctx is not None:
                with suppress(Exception):
                    await catalog_session_ctx.__aexit__(None, None, None)

            steering_agent = extra_ref_holder.get("steering_agent")
            current_agent = self._agents.get(run_id)
            registration_replaced = _registration_was_replaced(
                current_agent=current_agent,
                originating_agent=steering_agent,
                ownership_lost=resume_ownership_lost,
            )
            if not registration_replaced:
                if durable_final_status != "paused_hitl":
                    await self._steering_delivery.finalize_run(run_id)
                if steering_agent is not None:
                    await self._steering_delivery.unregister(
                        run_id,
                        session=steering_agent.session,
                    )
                    current_agent = self._agents.get(run_id)
                    if current_agent is steering_agent:
                        self._remove_agent_for_attempt(run_id, steering_agent)
                    elif current_agent is not None:
                        registration_replaced = True
            # Keep the active-run pointer while paused_hitl (mirroring
            # _execute_run) so the conversation stays occupied until the
            # follow-up HITL question is answered or cancelled. On terminal
            # statuses the pointer must be cleared so the next start_run can
            # allocate a fresh run.
            if durable_final_status != "paused_hitl" and not registration_replaced:
                outcome_recorded = await self._record_execution_terminal_outcome(
                    ctx, durable_final_status
                )
                if not outcome_recorded:
                    logger.warning(
                        "Respond run {} terminal outcome was not persisted; "
                        "leaving cleanup pending",
                        run_id,
                    )
                released = outcome_recorded and await clear_active_run(
                    self._redis,
                    prefix=self._key_prefix,
                    conversation_id=conversation_id,
                    run_id=run_id,
                    **claim_kwargs,
                )
                expired = outcome_recorded and await expire_run_data(
                    self._redis,
                    prefix=self._key_prefix,
                    run_id=run_id,
                    ttl_seconds=self._run_event_ttl_seconds,
                    **claim_kwargs,
                )
                if ctx.execution is not None and released and expired:
                    from cubeplex.agents.checkpointer import shared_checkpointer
                    from cubeplex.services.conversation_execution import (
                        ConversationExecutionService,
                    )

                    async with shared_checkpointer() as receipt_cp:
                        pending = await receipt_cp.load_pending(conversation_id)
                    if pending is None or pending[1] != run_id:
                        async with async_session_maker() as admission_session:
                            await ConversationExecutionService(
                                admission_session,
                                org_id=ctx.org_id,
                                workspace_id=ctx.workspace_id,
                            ).record_run_finished(
                                admission_id=ctx.execution.admission_id,
                                attempt_id=ctx.execution.start_token,
                                worker_started=True,
                                now=datetime.now(UTC),
                            )
                            await admission_session.commit()
