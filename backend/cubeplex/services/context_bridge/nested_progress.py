"""Nested Code Mode steps for one managed command.

A script calls tools and one-shot models from a separate HTTP request, outside
the agent process. The chat card only sees the parent ``execute`` / ``monitor``
tool call, so each step is recorded against that command and published on its
run stream. The card joins on ``tool_call_id``.

The run stream is the live view. It disappears when the run ends, so the same
steps are also kept in Redis until the command finishes. One ``step_id`` is one
row: a later phase replaces the earlier one instead of leaving a stuck
"running" line next to the finished line. The caller that builds the terminal
tool result reads them back into ``details.nested_steps``. That is what a
refresh renders.

A background command does not return that tool result to the original card.
Its completion notice is written later, after the nonce is already gone, so
the step list outlives the nonce by ``_NOTICE_GRACE_SECONDS``. The notice
reads the list, then deletes it. A command that never notifies still drops
the list on its own once that grace expires.

Recording is best-effort. A lost run claim or a Redis failure must not fail the
tool or model call the script is waiting on. Summaries are short: this is a
progress view, not a second copy of the tool output.
"""

from __future__ import annotations

import json
import time
from collections.abc import Awaitable
from datetime import UTC, datetime
from typing import Any, cast

from loguru import logger

from cubeplex.agents.schemas import AgentEvent
from cubeplex.cache import RedisHandle
from cubeplex.streams.execution_adapter import ensure_event_fits
from cubeplex.streams.run_events import RunClaimLost, append_run_event

# One step is a status line. Keep it far under the 1 MiB event budget so a
# huge tool result cannot crowd the parent run's stream.
_MAX_TEXT = 500
_MAX_STEPS = 50
_STREAM_TTL_SECONDS = 43_200
_STREAM_MAX_EVENTS = 1_000_000
# Outlives a command whose nonce TTL was the one-hour fallback.
_STEPS_TTL_SECONDS = 86_400
# The nonce is deleted as soon as the command leaves running. A completion
# notice is written after that, so the list stays readable, but not for the
# same full day the live list was kept.
_NOTICE_GRACE_SECONDS = 3_600


def steps_key(prefix: str, command_id: str) -> str:
    return f"{prefix}:codemode:steps:{command_id}"


def _clip(value: Any) -> str:
    text = value if isinstance(value, str) else _dump(value)
    text = " ".join(text.split())
    if len(text) <= _MAX_TEXT:
        return text
    return text[: _MAX_TEXT - 1] + "…"


def _dump(value: Any) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, default=str, separators=(",", ":"))
    except (TypeError, ValueError):
        return str(value)


def _event(parent_tool_call_id: str, data: dict[str, Any]) -> AgentEvent:
    return AgentEvent(
        type="nested_tool_call",
        timestamp=datetime.now(UTC).isoformat(),
        data={"parent_tool_call_id": parent_tool_call_id, **data},
        agent_id=None,
        agent_name=None,
    )


async def record_nested_step(
    redis: RedisHandle,
    *,
    command_id: str,
    run_id: str,
    conversation_id: str,
    parent_tool_call_id: str,
    kind: str,
    name: str,
    phase: str,
    step_id: str,
    summary: str = "",
) -> None:
    """Remember one step and publish it. No-op without a parent tool call."""
    if not command_id or not parent_tool_call_id:
        return
    step = {
        "kind": kind,
        "name": name,
        "phase": phase,
        "step_id": step_id,
        "summary": _clip(summary),
        "at_ms": int(time.time() * 1000),
    }
    await _remember(redis, command_id, step)
    if not run_id or not conversation_id:
        return
    event = _event(parent_tool_call_id, step)
    try:
        payload = event.model_dump()
        ensure_event_fits(payload)
        await append_run_event(
            redis.client,
            prefix=redis.key_prefix,
            run_id=run_id,
            conversation_id=conversation_id,
            payload=payload,
            ttl_seconds=_STREAM_TTL_SECONDS,
            maxlen=_STREAM_MAX_EVENTS,
            claim_token=None,
        )
    except RunClaimLost:
        logger.info("nested step skipped; run {} claim already moved on", run_id)
    except Exception:
        logger.warning("nested step for run {} was not published", run_id, exc_info=True)


_REMEMBER = """
local key = KEYS[1]
local step_id = ARGV[1]
local payload = ARGV[2]
local max_steps = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local items = redis.call('LRANGE', key, 0, -1)
redis.call('DEL', key)
local kept = 0
for _, raw in ipairs(items) do
  local ok, decoded = pcall(cjson.decode, raw)
  if not (ok and type(decoded) == 'table' and decoded['step_id'] == step_id) then
    redis.call('RPUSH', key, raw)
    kept = kept + 1
  end
end
redis.call('RPUSH', key, payload)
kept = kept + 1
if kept > max_steps then
  redis.call('LTRIM', key, kept - max_steps, -1)
end
redis.call('EXPIRE', key, ttl)
return kept
"""


async def _remember(redis: RedisHandle, command_id: str, step: dict[str, Any]) -> None:
    """Store ``step``, replacing any earlier row with the same ``step_id``.

    The read, replace, and trim happen in one Lua script. Two overlapping
    calls (a script may run several tools and model calls at once) would
    otherwise each rewrite the whole list and drop the other's row.
    """
    key = steps_key(redis.key_prefix, command_id)
    try:
        await cast(
            "Awaitable[object]",
            redis.client.eval(
                _REMEMBER,
                1,
                key,
                step["step_id"],
                json.dumps(step, separators=(",", ":")),
                _MAX_STEPS,
                _STEPS_TTL_SECONDS,
            ),
        )
    except Exception:
        logger.warning("nested step for command {} was not stored", command_id, exc_info=True)


async def load_nested_steps(redis: RedisHandle, command_id: str) -> list[dict[str, Any]]:
    """Steps recorded for a command, oldest first. Empty when none were stored."""
    if not command_id:
        return []
    try:
        raw_steps = await redis.client.lrange(  # type: ignore[misc]
            steps_key(redis.key_prefix, command_id), 0, -1
        )
    except Exception:
        logger.warning("nested steps for command {} were not loaded", command_id, exc_info=True)
        return []
    steps: list[dict[str, Any]] = []
    for raw in raw_steps or []:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8")
        if not isinstance(raw, str):
            continue
        try:
            step = json.loads(raw)
        except ValueError:
            continue
        if isinstance(step, dict):
            steps.append(step)
    return steps


async def release_nested_steps(redis: RedisHandle, command_id: str | None) -> None:
    """Keep steps until a late completion notice can read them, then drop them.

    The nonce is deleted as soon as the command leaves ``running``. A handed-off
    command writes its notice after that, so deleting the list here would make
    the notice show a command that recorded nothing. Shorten the TTL to
    ``_NOTICE_GRACE_SECONDS`` instead of keeping the live-list lifetime.
    """
    if not command_id:
        return
    try:
        await redis.client.expire(steps_key(redis.key_prefix, command_id), _NOTICE_GRACE_SECONDS)
    except Exception:
        logger.warning("nested steps for command {} were not released", command_id, exc_info=True)


async def delete_nested_steps(redis: RedisHandle, command_id: str | None) -> None:
    """Drop the step list once a notice has copied it, or when none will be sent."""
    if not command_id:
        return
    try:
        await redis.client.delete(steps_key(redis.key_prefix, command_id))
    except Exception:
        logger.warning("nested steps for command {} were not deleted", command_id, exc_info=True)


def registered_redis_handle(client: Any | None = None) -> RedisHandle | None:
    """Redis handle using the prefix app lifespan registered. None before that."""
    from cubeplex.cache import RedisHandle as Handle
    from cubeplex.cache import get_redis, get_redis_key_prefix

    if isinstance(client, Handle):
        return client
    prefix = get_redis_key_prefix()
    if not prefix:
        return None
    redis = client if client is not None else get_redis()
    if redis is None:
        return None
    return Handle(client=redis, key_prefix=prefix)
