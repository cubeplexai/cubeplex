"""Bound stage and delivery retries by creation generation. No user/tool payload in state."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from enum import Enum
from typing import Any

from cubeplex.services.creation_store import patch

SAME_REASON = 3
TOTAL = 6
LIMIT_REASON = "delivery_retry_exhausted"


class DeliveryLimitReached(RuntimeError):
    """No further dispatch. Drain the execution before normal reconciliation."""


def reason(exc: Exception) -> str:
    if not isinstance(exc, ValueError):
        return "verification_unavailable"
    text = str(exc)
    for prefix, code in (
        ("The creation brief differs from the original request", "brief_mismatch"),
        ("Project preflight failed (project_guest_check_failed)", "project_guest_check_failed"),
        ("Project preflight failed (", "project_preflight"),
        ("Stale project preflight", "stale_preflight"),
        ("Delivery differs from checked files", "file_mismatch"),
        ("Restore the requested exact decimals", "data_mismatch"),
        ("Declare a saved single file", "artifact_pin"),
        ("Invalid subtitle", "subtitle_invalid"),
        ("SRT cue ", "subtitle_invalid"),
    ):
        if text.startswith(prefix):
            return code
    return "delivery_invalid"


def _scope(row: Any) -> list[Any]:
    return [row.id, row.root_run_id, row.generation]


def _events(row: Any) -> dict[str, str]:
    receipt = row.data.get("delivery_rejections")
    if receipt is None or receipt["scope"] != _scope(row):
        return {}
    events: dict[str, str] = receipt["events"]
    return events


def _delivery_exhausted(row: Any) -> bool:
    events = _events(row)
    reasons = list(events.values())
    return len(events) >= TOTAL or any(
        reasons.count(c) >= SAME_REASON
        for c in set(reasons)
        - {"project_preflight", "delivery_invalid", "verification_unavailable"}
    )


def controlled(binding: dict[str, Any] | None) -> bool:
    return bool(binding and (binding.get("color") or binding.get("first") is True))


def stage_faults(row: Any) -> dict[str, str]:
    saved = row.data.get("stage_faults")
    if not saved or saved["scope"] != _scope(row):
        return {}
    events: dict[str, str] = saved["events"]
    return events


def limit_reason(row: Any) -> str | None:
    if "voice_unavailable" in _events(row).values():
        return "voice_unavailable"
    progress = row.data.get("execution_progress") or {}
    if (
        progress
        and progress.get("scope") == _scope(row)
        and not controlled(row.data.get("controlled_stage"))
    ):
        if progress.get("stalled"):
            return "execution_stalled"
        signatures = list(progress["failures"].values())
        if len(signatures) >= TOTAL or any(
            signatures.count(sig) >= SAME_REASON for sig in set(signatures)
        ):
            return "execution_retry_exhausted"
    faults = stage_faults(row)
    if faults and controlled(row.data.get("controlled_stage")):
        reasons = list(faults.values())
        if len(reasons) >= TOTAL or any(
            reasons.count(code) >= SAME_REASON for code in set(reasons)
        ):
            return "stage_retry_exhausted"
    if _delivery_exhausted(row):
        return LIMIT_REASON
    record = _checks(row)
    if record.get("invalid_attempts", 0) >= TOTAL:
        return "stage_retry_exhausted"
    if record and not record.get("passed"):
        reasons = list(record["events"].values())
        for code in (StageResult.INVALID_INPUT, StageResult.INVALID_OUTPUT):
            if reasons.count(code.value) >= SAME_REASON:
                return "stage_retry_exhausted"
    return None


def exhausted(row: Any) -> bool:
    return limit_reason(row) is not None


def require_open(row: Any) -> None:
    if code := limit_reason(row):
        raise DeliveryLimitReached(code)


def fingerprint(run_id: str, tool_call_id: str) -> str:
    if not run_id or not tool_call_id:
        raise ValueError("missing delivery attempt id")
    return hashlib.sha256(json.dumps([run_id, tool_call_id]).encode()).hexdigest()


def observe(row: Any, run_id: str, call_id: str) -> tuple[list[Any], str | None, str]:
    require_open(row)
    key = fingerprint(run_id, call_id)
    if key in _events(row):
        raise ValueError("delivery rejection already recorded")
    return _scope(row), (row.data.get("delivery_candidate") or {}).get("id"), key


def reject(row: Any, observed: tuple[list[Any], str | None, str], code: str) -> bool:
    """Caller holds the current actor and creation write locks."""
    scope, candidate_id, key = observed
    if (
        scope != _scope(row)
        or (row.data.get("delivery_candidate") or {}).get("id") != candidate_id
        or key in _events(row)
        or exhausted(row)
    ):
        return False
    events = {**_events(row), key: code}
    patch(row, delivery_rejections={"scope": scope, "events": events})
    return True


class StageResult(Enum):
    """Only the trusted validator adapter can classify a completed check."""

    PASSED = "passed"
    INVALID_INPUT = "invalid_input"
    INVALID_OUTPUT = "invalid_output"


@dataclass(frozen=True)
class StageAttempt:
    scope: list[Any]
    epoch: int
    digest: str
    candidate_id: str | None
    key: str


def _checks(row: Any) -> dict[str, Any]:
    record: dict[str, Any] = row.data.get("stage_checks") or {}
    if not record or record["scope"] != _scope(row):
        return {}
    from cubeplex.services.creation_skill import MAIN

    return record if (row.data.get("intent") or {}).get("skill") == MAIN else {}


def _eligible(row: Any) -> bool:
    from cubeplex.services.creation_delivery import can_publish
    from cubeplex.services.creation_skill import MAIN

    return can_publish(row, row.revision) and (row.data.get("intent") or {}).get("skill") == MAIN


def observe_stage(row: Any, step: int, digest: str, run_id: str, call_id: str) -> StageAttempt:
    """Under the actor and creation locks, before a controlled validator runs.

    The server supplies the ordered step and the digest of bound checker, options
    and source bytes. Never derive them from shell history or agent arguments.
    """
    require_open(row)
    if not _eligible(row) or type(step) is not int or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("invalid stage check")
    key = fingerprint(run_id, call_id)
    current = _checks(row)
    # Reserve before executing. Keep the invocation identity for this generation
    # even after edits, so replay cannot reset the current input or spend twice.
    issued = current.get("issued", {})
    if key in issued:
        raise ValueError("stage check already issued")
    candidate_id = (row.data.get("delivery_candidate") or {}).get("id")
    same_candidate = current.get("candidate_id") == candidate_id
    previous = current.get("step", 0) if same_candidate else 0
    if step < 1 or (
        step != previous and not (step == previous + 1 and (not previous or current.get("passed")))
    ):
        raise ValueError("unexpected stage")
    same_input = step == current.get("step") and digest == current.get("digest")
    if not same_input or not same_candidate:
        # Changing candidate invalidates a pass, but cannot erase failed retries
        # for unchanged input. A -> B -> A callbacks are fenced by the epoch.
        current = {
            "scope": _scope(row),
            "step": step,
            "epoch": row.revision + 1,
            "invalid_attempts": current.get("invalid_attempts", 0),
            "validated": current.get("validated", list(current.get("events", {}))),
            "digest": digest,
            "candidate_id": candidate_id,
            "events": current["events"] if same_input and not current.get("passed") else {},
        }
    elif current.get("passed"):
        raise ValueError("stage already passed")
    patch(row, stage_checks={**current, "issued": {**issued, key: current["epoch"]}})
    return StageAttempt(_scope(row), current["epoch"], digest, candidate_id, key)


def finish_stage(
    row: Any, attempt: StageAttempt, current_digest: str, result: StageResult | None
) -> bool:
    """Reauthorize and lock again before recording. Unknown outcomes do not count."""
    current = _checks(row)
    if (
        not isinstance(result, StageResult)
        or not _eligible(row)
        or exhausted(row)
        or attempt.scope != _scope(row)
        or attempt.epoch != current.get("epoch")
        or current.get("issued", {}).get(attempt.key) != attempt.epoch
        or attempt.digest != current_digest
        or current_digest != current["digest"]
        or attempt.candidate_id != (row.data.get("delivery_candidate") or {}).get("id")
        or current.get("passed")
        or attempt.key in current["events"]
    ):
        return False
    events = {**current["events"], attempt.key: result.value}
    passed = result is StageResult.PASSED
    patch(
        row,
        stage_checks={
            **current,
            "events": events,
            "passed": passed,
            "invalid_attempts": current.get("invalid_attempts", 0) + int(not passed),
            "validated": [*current.get("validated", list(current["events"])), attempt.key],
        },
    )
    return True
