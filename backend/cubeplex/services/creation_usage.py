"""Creation-scoped model receipts. Every write requires a locked Creation.

The revision is a prefix length in an append-only event list. Reservations are
committed before dispatch, so missing completions survive crashes and cancellation.
"""

from __future__ import annotations

import asyncio
import hashlib
from dataclasses import dataclass, field
from datetime import UTC, datetime
from hashlib import sha256
from typing import TYPE_CHECKING, Any

from cubeloop.providers.base import AssistantMessage, ToolCall, Usage

from cubeplex.models.public_id import generate_public_id
from cubeplex.utils.time import utc_isoformat

if TYPE_CHECKING:
    from cubeplex.models.creation import Creation

_TERMINAL = {"delivered", "cancelled", "failed"}
_COUNTERS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")


def _now() -> str:
    return utc_isoformat(datetime.now(UTC))


def _known(item: dict[str, Any]) -> bool:
    return (
        item["result"] in {"success", "failed", "cancelled"}
        and item["provider"] not in ("", "unknown")
        and item["model_id"] not in ("", "unknown")
        and all(type(item[k]) is int and item[k] >= 0 for k in _COUNTERS)
        and type(item["input_includes_cache_read"]) is bool
        and type(item["input_includes_cache_write"]) is bool
        and item["input_tokens"]
        >= sum(
            item[f"cache_{kind}_tokens"]
            for kind in ("read", "write")
            if item[f"input_includes_cache_{kind}"]
        )
        and (
            item["input_tokens"] + item["output_tokens"] > 0
            if item["source"] != "search_quick"
            else (
                all(item[k] == 0 for k in _COUNTERS)
                and item.get("billed_externally") is False
                and item.get("call_event_id") == item["event_id"]
                and item.get("tool_name") == item["model_id"]
                and type(item.get("units")) is int
                and item["units"] >= 0
                and bool(item.get("tier"))
            )
        )
    )


class Ledger:
    """Accumulate a transition in memory, then patch the locked row once."""

    def __init__(self, row: Creation) -> None:
        self.row = row
        self.events: list[dict[str, Any]] = list(row.data.get("usage", {}).get("events", []))
        self.aliases: dict[str, str] = dict(row.data.get("usage", {}).get("aliases", {}))

    def _conflict(self, evidence: dict[str, Any]) -> None:
        event = {"kind": "conflict", "evidence": evidence}
        if event not in self.events:
            self.events.append(event)

    def tool_parent(self, tool_call_id: str) -> str | None:
        owners = [
            e["call_id"]
            for e in self.events
            if e["kind"] == "finish" and tool_call_id in e.get("tool_ids", [])
        ]
        return owners[0] if len(owners) == 1 else None

    def start(
        self,
        *,
        call_id: str,
        run_id: str,
        attempt_id: str,
        source: str,
        started_at: str,
        parent_call_id: str | None = None,
        retry_of: str | None = None,
        retry_reason: str | None = None,
        command_id: str | None = None,
        parent_run_id: str | None = None,
        provider: str = "",
        model_id: str = "",
    ) -> None:
        if not call_id or not source:
            raise ValueError("missing call identity")
        event = {
            "kind": "start",
            "call_id": call_id,
            "key": self.row.key,
            "workspace_id": self.row.workspace_id,
            "root_run_id": self.row.root_run_id,
            "run_id": run_id,
            "parent_run_id": parent_run_id,
            "attempt_id": attempt_id,
            "source": source,
            "started_at": started_at,
            "parent_call_id": parent_call_id,
            "retry_of": retry_of,
            "retry_reason": retry_reason,
            "command_id": command_id,
            "provider": provider,
            "model_id": model_id,
        }
        seq = 1
        for previous in self.events:
            if previous["kind"] == "start":
                if previous["call_id"] == call_id:
                    if previous != dict(event, sequence=previous["sequence"]):
                        self._conflict(event)
                    return
                seq += 1
        self.events.append(dict(event, sequence=seq))

    def finish(
        self,
        *,
        call_id: str,
        event_id: str,
        provider: str,
        model_id: str,
        input_tokens: int | None,
        output_tokens: int | None,
        cache_read_tokens: int | None,
        cache_write_tokens: int | None,
        result: str,
        ended_at: str,
        input_includes_cache_read: bool = True,
        input_includes_cache_write: bool = True,
        attempts_observed: bool = True,
        tool_ids: tuple[str, ...] = (),
        search_receipt: dict[str, Any] | None = None,
    ) -> None:
        event = {
            "kind": "finish",
            "call_id": call_id,
            "event_id": event_id,
            "provider": provider,
            "model_id": model_id,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cache_read_tokens": cache_read_tokens,
            "cache_write_tokens": cache_write_tokens,
            "result": result,
            "ended_at": ended_at,
            "input_includes_cache_read": input_includes_cache_read,
            "input_includes_cache_write": input_includes_cache_write,
            "attempts_observed": attempts_observed,
            "tool_ids": list(tool_ids),
        }
        if search_receipt is not None:
            from cubeplex.services.creation_search import Receipt

            evidence = Receipt.model_validate(search_receipt)
            if evidence.call_event_id != event_id or not any(
                e["kind"] == "start" and e["call_id"] == call_id and e["source"] == "search_quick"
                for e in self.events
            ):
                raise ValueError("Unbound search receipt")
            event.update(evidence.model_dump())
        alias_key = f"{provider}:{event_id}"
        if self.aliases.get(alias_key, call_id) != call_id:
            self._conflict(event)
            return
        found = False
        original_id: str | None = None
        for previous in self.events:
            if previous["kind"] == "start" and previous["call_id"] == call_id:
                found = True
                if any(previous[k] and previous[k] != event[k] for k in ("model_id", "provider")):
                    self._conflict(event)
                    return
            if previous["kind"] != "finish":
                continue
            if previous["call_id"] == call_id:
                if dict(previous, event_id=event_id) != event:
                    self._conflict(event)
                    return
                original_id = previous["event_id"]
            elif previous["event_id"] == event_id and previous["provider"] == provider:
                self._conflict(event)
                return
        if not found or not event_id:
            self._conflict(event)
        elif original_id is None:
            self.events.append(event)
        elif original_id != event_id:
            self.aliases[alias_key] = call_id

    def seal(self, *, expected_count: int, coverage_confirmed: bool) -> None:
        if self.row.state not in _TERMINAL or type(expected_count) is not int or expected_count < 0:
            raise ValueError("terminal creation and nonnegative call count required")
        seal = {
            "kind": "seal",
            "expected_count": expected_count,
            "confirmed": coverage_confirmed is True,
        }
        if not self.events or self.events[-1] != seal:
            self.events.append(seal)

    def save(self) -> None:
        updated = {"events": list(self.events), "aliases": dict(self.aliases)}
        if self.row.data.get("usage") != updated:
            from cubeplex.services.creation_store import patch

            patch(self.row, usage=updated)

    def snapshot(self, revision: int | None = None) -> dict[str, Any]:
        if revision is None:
            revision = len(self.events)
        if type(revision) is not int or not 0 <= revision <= len(self.events):
            raise ValueError("unknown usage revision")
        calls: dict[str, dict[str, Any]] = {}
        conflicts: list[str] = []
        gaps: list[str] = []
        seal: dict[str, Any] = {}
        for event in self.events[:revision]:
            kind = event["kind"]
            seal = event if kind == "seal" else {}
            if kind == "start":
                if event["call_id"] in calls:
                    conflicts.append(event["call_id"])
                    continue
                calls[event["call_id"]] = dict(event, result="pending")
            elif kind == "finish":
                reserved = calls.get(event["call_id"])
                if reserved is None:
                    gaps.append(event["call_id"])
                elif reserved["kind"] == "finish":
                    conflicts.append(event["call_id"])
                else:
                    reserved.update(event)
            elif kind == "conflict":
                conflicts.append(event["evidence"]["call_id"])
            elif kind != "seal":
                gaps.append("unknown_event")
        totals: dict[str, dict[str, int]] = {}
        items = list(calls.values())
        for sequence, item in enumerate(items, 1):
            del item["kind"]
            item.pop("tool_ids", None)
            call_id = item["call_id"]
            if (
                item["sequence"] != sequence
                or not item["run_id"]
                or not item["attempt_id"]
                or item["key"] != self.row.key
                or item["workspace_id"] != self.row.workspace_id
                or item.get("attempts_observed") is not True
                or not item.get("ended_at")
                or (item["source"] == "subagent" and not item["parent_call_id"])
                or (item["command_id"] and not item["parent_call_id"])
                or not item["started_at"]
                or any(
                    item[k] and (item[k] not in calls or calls[item[k]]["sequence"] >= sequence)
                    for k in ("parent_call_id", "retry_of")
                )
                or bool(item["retry_of"]) != bool(item["retry_reason"])
            ):
                gaps.append(call_id)
            if not _known(item):
                gaps.append(call_id)
                continue
            model = f"{item['provider']}/{item['model_id']}"
            total = totals.setdefault(model, dict.fromkeys((*_COUNTERS, "count"), 0))
            total["count"] += 1
            for key in _COUNTERS:
                total[key] += item[key]
            if not item["input_includes_cache_read"]:
                total["input_tokens"] += item["cache_read_tokens"]
            if not item["input_includes_cache_write"]:
                total["input_tokens"] += item["cache_write_tokens"]
        count = len(items)
        expected = seal.get("expected_count")
        if expected is not None and expected != count:
            gaps.append("count_mismatch")
        complete = (
            seal.get("confirmed") is True
            and expected == count
            and not gaps
            and not conflicts
            and sum(t["count"] for t in totals.values()) == count
        )
        return {
            "revision": revision,
            "items": items,
            "count": count,
            "totals_by_model": totals,
            "complete": complete,
            "watermark": count if complete else None,
            "gaps": list(dict.fromkeys(gaps)),
            "conflicts": list(dict.fromkeys(conflicts)),
        }


def usage_summary(row: Creation) -> dict[str, Any]:
    result = Ledger(row).snapshot()
    return {key: result[key] for key in ("revision", "complete", "watermark")}


def usage_page(
    row: Creation, *, revision: int | None, cursor: str | None, limit: int
) -> dict[str, Any]:
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise ValueError("invalid usage page limit")
    result = Ledger(row).snapshot(revision)
    identity = f"{row.id}:{result['revision']}".encode()
    prefix = sha256(identity).hexdigest() + ":"
    offset = 0
    if cursor is not None:
        suffix = cursor.removeprefix(prefix)
        if (
            revision is None
            or not cursor.startswith(prefix)
            or not suffix.isascii()
            or not suffix.isdecimal()
            or not 0 < int(suffix) < result["count"]
        ):
            raise ValueError("invalid usage cursor")
        offset = int(suffix)
    end = offset + limit
    result["items"] = result["items"][offset:end]
    result["next_cursor"] = prefix + str(end) if end < result["count"] else None
    return result


def seal_usage(row: Creation, *, expected_count: int, coverage_confirmed: bool) -> None:
    """Patch the locked terminal row after workers, retries and background deliveries drain.

    The caller supplies an independent dispatch count and proof of source coverage.
    Leave coverage_confirmed false when either is uncertain, even for an empty ledger.
    """
    book = Ledger(row)
    book.seal(expected_count=expected_count, coverage_confirmed=coverage_confirmed)
    book.save()


@dataclass(frozen=True)
class Scope:
    conversation_id: str
    run_id: str
    source: str
    attempt_id: str
    parent_call_id: str | None = None
    parent_run_id: str | None = None
    command_id: str | None = None
    org_id: str | None = None
    workspace_id: str | None = None


async def _persist(scope: Scope, action: str, **fields: Any) -> bool:
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_store import by_conversation

    async with async_session_maker() as session:
        async with session.begin():
            row = await by_conversation(session, scope.conversation_id, lock=True)
            if row is None:
                if action == "finish":
                    raise LookupError("missing creation for reserved call")
                return False
            if (scope.org_id is not None and row.org_id != scope.org_id) or (
                scope.workspace_id is not None and row.workspace_id != scope.workspace_id
            ):
                raise ValueError("creation scope mismatch")
            book = Ledger(row)
            if action == "start":
                from cubeplex.services.creation_rejections import require_open

                require_open(row)
                if row.state not in ("running", "waiting_input"):
                    raise RuntimeError("creation dispatch closed")
                row.data = {**row.data, "dispatch_count": row.data.get("dispatch_count", 0) + 1}
                source = scope.source
                parent = scope.parent_call_id
                if scope.command_id and scope.org_id and scope.workspace_id:
                    from cubeplex.repositories.sandbox_command import SandboxCommandRepository

                    commands = SandboxCommandRepository(
                        session,
                        org_id=scope.org_id,
                        workspace_id=scope.workspace_id,
                    )
                    command = await commands.get(scope.command_id)
                    if (
                        command
                        and command.conversation_id == scope.conversation_id
                        and command.run_id == scope.run_id
                        and command.tool_call_id
                    ):
                        parent = book.tool_parent(command.tool_call_id)
                if source == "agent" and row.root_run_id and row.root_run_id != scope.run_id:
                    source = "continuation"
                book.start(
                    run_id=scope.run_id,
                    attempt_id=hashlib.sha256(
                        (row.id + ":" + scope.attempt_id).encode()
                    ).hexdigest()
                    if scope.attempt_id
                    else "",
                    source=source,
                    parent_call_id=parent,
                    parent_run_id=scope.parent_run_id,
                    command_id=scope.command_id,
                    **fields,
                )
            elif action == "finish":
                book.finish(**fields)
            else:
                raise ValueError("unknown usage transition")
            book.save()
    return True


@dataclass
class Call:
    scope: Scope
    call_id: str
    finished: bool = False
    provider: str = ""
    model_id: str = ""
    observed_usage: Usage | None = field(default=None, init=False, repr=False, compare=False)
    _finish_lock: asyncio.Lock = field(
        default_factory=asyncio.Lock, init=False, repr=False, compare=False
    )

    async def finish(
        self,
        response: AssistantMessage | None,
        *,
        result: str = "success",
        attempts_observed: bool = True,
    ) -> None:
        # Multiple consumers can await the same stream result concurrently.
        async with self._finish_lock:
            if not self.finished:
                await self._finish(response, result=result, attempts_observed=attempts_observed)

    async def _finish(
        self,
        response: AssistantMessage | None,
        *,
        result: str,
        attempts_observed: bool,
    ) -> None:
        # Prefer a returned response, including its explicit lack of evidence.
        # Consumer cancellation can prevent the producer result from arriving.
        usage = response.usage if response is not None else self.observed_usage
        # CubeLoop's supported adapters split cached input out of input_tokens.
        if usage is not None and (
            not usage.model_fields_set
            or (self.observed_usage is not None and usage != self.observed_usage)
        ):
            usage = None
        tokens = None
        if usage is not None and "input_tokens" in usage.model_fields_set:
            tokens = usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens
        if response and (
            response.error_message is not None or response.stop_reason in {"error", "aborted"}
        ):
            result = "cancelled" if response.stop_reason == "aborted" else "failed"
        await _persist(
            self.scope,
            "finish",
            call_id=self.call_id,
            event_id=self.call_id,
            provider=(response.provider_id if response else "") or self.provider,
            model_id=(response.model_id if response else "") or self.model_id,
            input_tokens=tokens,
            output_tokens=usage.output_tokens
            if usage and "output_tokens" in usage.model_fields_set
            else None,
            cache_read_tokens=usage.cache_read_tokens if usage else None,
            cache_write_tokens=usage.cache_write_tokens if usage else None,
            result=result,
            attempts_observed=attempts_observed,
            tool_ids=tuple(
                part.id for part in response.content if isinstance(part, ToolCall) and part.id
            )
            if response
            else (),
            ended_at=_now(),
        )
        self.finished = True


async def begin_call(scope: Scope, *, retry_of: str | None = None) -> Call | None:
    """Commit before invoking a provider. None identifies an ordinary conversation."""
    call_id = generate_public_id("call")
    created = await _persist(
        scope,
        "start",
        call_id=call_id,
        started_at=_now(),
        retry_of=retry_of,
        retry_reason="provider_retry_or_failover" if retry_of else None,
    )
    return Call(scope, call_id) if created else None
