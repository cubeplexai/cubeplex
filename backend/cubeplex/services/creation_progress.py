"""Bound confirmed foreground failures in ordinary Studio creations only."""

from __future__ import annotations

import hashlib
import re
from enum import Enum

from cubeloop.agent.types import AfterToolCallContext, AfterToolCallResult
from cubeloop.providers.base import (
    AssistantMessage,
    Message,
    TextContent,
    ToolCall,
    ToolResultMessage,
)

from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_rejections as limits
from cubeplex.services.creation_store import patch

_MISSING = re.compile(
    r"(?:no such file or directory:|no module named)\s+(.+)$"
    r"|(?:^|: )([^:]+): (?:no such file or directory|command not found)$",
    re.I,
)
_CHECK = re.compile(r"(?:^|[/;&|\s])(?:grep|egrep|fgrep|rg|test|diff|cmp|\[\[?)(?:\s|$)")
_READ = re.compile(r"(?:cat|head|wc) [\w./ -]+")


class _Outcome(Enum):
    SKIPPED = "skipped"
    STALLED = "stalled"
    WATCHING = "watching"
    CLEARED = "cleared"


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _failure(command: str, code: int, output: str) -> str | None:
    # An unsuccessful probe can be the intended result. A line in stdout
    # alone never proves a failed command. Do not merge unrelated paths.
    if code == 1 and _CHECK.search(command):
        return None
    for line in reversed(output[-4096:].splitlines()):
        line = line.strip()
        if not line or line.startswith("[exit code:"):
            continue
        match = _MISSING.search(line)
        if match:
            # A relative name is ambiguous across working directories. Avoid
            # parsing shell syntax, and never retain the command or diagnostic.
            target = (match.group(1) or match.group(2)).strip().strip("'\"")
            if target.startswith("/"):
                return _hash(f"{code}:{line}")
            return _hash(f"{code}:{_hash(command)}:{line}")
        if code in (126, 127) or line.startswith(
            ("SyntaxError:", "ImportError:", "PermissionError:")
        ):
            return _hash(f"{code}:{command}:{line}")
        break
    return None


def stalled(messages: list[Message], run_id: str) -> str | None:
    """Require distinct consecutive calls with unchanged read target AND result."""
    if len(messages) < 2 * limits.TOTAL:
        return None
    seen: set[str] = set()
    last = None
    last_call: str | None = None
    for i in range(-2 * limits.TOTAL, 0, 2):
        turn, reply = messages[i], messages[i + 1]
        if (
            not isinstance(turn, AssistantMessage)
            or not isinstance(reply, ToolResultMessage)
            or reply.is_error
            or reply.run_id != run_id
            or turn.run_id != run_id
            or reply.tool_name not in ("read", "execute")
            or reply.tool_call_id in seen
            or len(reply.content) != 1
            or not isinstance(reply.content[0], TextContent)
        ):
            return None
        calls = [block for block in turn.content if isinstance(block, ToolCall)]
        if len(calls) != 1 or calls[0].name != reply.tool_name or calls[0].id != reply.tool_call_id:
            return None
        target = calls[0].arguments
        if reply.tool_name == "execute":
            status = reply.details
            command = target.get("command")
            if (
                not isinstance(command, str)
                or not _READ.fullmatch(command)
                or not isinstance(status, dict)
                or status.get("status") != "exited"
                or status.get("exit_code") != 0
            ):
                return None
            target = {"command": command}
        text = reply.content[0].text
        if not text or "[truncated]" in text:
            return None
        current = (reply.tool_name, target, text)
        if last is not None and current != last:
            return None
        last = current
        seen.add(reply.tool_call_id)
        last_call = reply.tool_call_id
    return last_call


async def _save(
    actor: delivery.DeliveryActor,
    call_id: str,
    expected: tuple[str, str | None, int | None],
    *,
    signature: str | None = None,
    stuck: bool = False,
) -> _Outcome:
    """Reuse the authoritative execution and creation locks; store only fingerprints."""
    from cubeplex.db.engine import async_session_maker

    async with async_session_maker.begin() as session:
        row = await delivery._authorized(session, actor, lock=True)
        if (
            (row.id, row.root_run_id, row.generation) != expected
            or limits.controlled(row.data.get("controlled_stage"))
            or row.data.get("delivery_candidate")
            or not delivery.can_publish(row, row.revision)
            or limits.exhausted(row)
        ):
            return _Outcome.SKIPPED
        scope = limits._scope(row)
        state = row.data.get("execution_progress") or {}
        if state.get("scope") != scope:
            state = {"scope": scope, "failures": {}, "seen": []}
        key = limits.fingerprint(actor.run_id, call_id)
        if key in state["seen"]:
            return _Outcome.WATCHING if not stuck and state["failures"] else _Outcome.SKIPPED
        if not stuck and not signature and not state["failures"]:
            return _Outcome.SKIPPED
        failures = {**state["failures"], key: signature} if signature else {}
        patch(
            row,
            execution_progress={
                "scope": scope,
                "seen": [*state["seen"], key],
                "failures": failures,
                "stalled": stuck,
            },
        )
        if stuck:
            return _Outcome.STALLED
        return _Outcome.WATCHING if failures else _Outcome.CLEARED


async def before_dispatch(
    actor: delivery.DeliveryActor,
    messages: list[Message],
    expected: tuple[str, str | None, int | None],
) -> None:
    call_id = stalled(messages, actor.run_id)
    if call_id and await _save(actor, call_id, expected, stuck=True) is _Outcome.STALLED:
        raise limits.DeliveryLimitReached("execution_stalled")


async def after(
    actor: delivery.DeliveryActor,
    ctx: AfterToolCallContext,
    watching: bool,
    expected: tuple[str, str | None, int | None],
) -> tuple[bool, AfterToolCallResult | None]:
    name = ctx.tool_call.name
    if (
        name in ("write", "edit", "save_artifact")
        and watching
        and not ctx.is_error
        and not ctx.result.is_error
    ):
        return await _save(actor, ctx.tool_call.id, expected) is _Outcome.WATCHING, None
    if name != "execute":
        return watching, None
    details = ctx.result.details
    if not isinstance(details, dict) or details.get("status") != "exited":
        return watching, None
    code = details.get("exit_code")
    if type(code) is not int:
        return watching, None
    if code == 0:
        if watching and not ctx.is_error and not ctx.result.is_error:
            return await _save(actor, ctx.tool_call.id, expected) is _Outcome.WATCHING, None
        return watching, None
    output = "\n".join(b.text for b in ctx.result.content if isinstance(b, TextContent))
    command = ctx.tool_call.arguments.get("command")
    if not isinstance(command, str):
        return watching, None
    signature = _failure(command, code, output)
    if signature is None:
        return watching, None
    decision = await _save(actor, ctx.tool_call.id, expected, signature=signature)
    if decision is _Outcome.WATCHING:
        return True, AfterToolCallResult(is_error=True)
    return watching, None
