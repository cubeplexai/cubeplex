"""Synthetic creation receipts. No application, database or provider connections."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import pytest

from cubeplex.services import creation_usage as usage


@dataclass
class Row:
    key: str = "task"
    id: str = "creation"
    workspace_id: str = "ws"
    conversation_id: str = "conv"
    root_run_id: str = "root"
    state: str = "running"
    data: dict[str, Any] = field(default_factory=dict)


def ledger() -> usage.Ledger:
    return usage.Ledger(Row())


def start(book: usage.Ledger, call: str, **fields: Any) -> None:
    book.start(
        call_id=call,
        run_id=fields.pop("run_id", "root"),
        attempt_id="attempt",
        source=fields.pop("source", "agent"),
        started_at="2026-12-26T00:00:00+00:00",
        **fields,
    )


def receipt(call: str, tokens: int = 1000, output: int = 100) -> dict[str, Any]:
    return {
        "call_id": call,
        "event_id": "event-" + call,
        "provider": "provider",
        "model_id": "model",
        "input_tokens": tokens,
        "output_tokens": output,
        "cache_read_tokens": 200,
        "cache_write_tokens": 0,
        "ended_at": "2026-12-26T00:00:01+00:00",
        "result": "success",
    }


def page(
    book: usage.Ledger, revision: int | None = None, cursor: str | None = None, limit: int = 100
) -> dict[str, Any]:
    book.row.data["usage"] = {"events": list(book.events)}
    return usage.usage_page(book.row, revision=revision, cursor=cursor, limit=limit)


def test_two_calls_one_parent_replay_and_late_revision() -> None:
    book = ledger()
    start(book, "main")
    book.finish(**receipt("main"))
    start(book, "child", run_id="background", source="subagent", parent_call_id="main")
    before = page(book, limit=1)
    assert not before["complete"] and before["next_cursor"]
    book.finish(**receipt("child", 300, 50))
    book.finish(**receipt("main"))
    book.finish(**{**receipt("main"), "event_id": "another-notice"})
    row = book.row
    row.state = "delivered"
    book.seal(expected_count=2, coverage_confirmed=True)
    current = page(book)
    assert current["complete"] and current["watermark"] == current["count"] == 2
    assert current["totals_by_model"] == {
        "provider/model": {
            "input_tokens": 1300,
            "output_tokens": 150,
            "cache_read_tokens": 400,
            "cache_write_tokens": 0,
            "count": 2,
        }
    }
    child = current["items"][1]
    assert (child["key"], child["parent_call_id"], child["run_id"]) == (
        "task",
        "main",
        "background",
    )
    assert child["input_includes_cache_read"] is True
    frozen = page(book, before["revision"], before["next_cursor"])
    assert frozen["items"][0]["result"] == "pending"
    assert frozen["totals_by_model"] == before["totals_by_model"]
    assert not frozen["complete"]
    with pytest.raises(ValueError):
        page(book, current["revision"], before["next_cursor"])
    with pytest.raises(ValueError):
        page(book, cursor=before["next_cursor"])
    with pytest.raises(ValueError):
        page(book, before["revision"] + 100)
    with pytest.raises(ValueError):
        page(book, limit=0)


def test_dispute_keeps_original_and_invalidates_seal() -> None:
    book = ledger()
    start(book, "a")
    book.finish(**receipt("a"))
    book.row.state = "cancelled"
    book.seal(expected_count=1, coverage_confirmed=True)
    sealed = page(book)
    book.finish(**receipt("a"))
    assert page(book) == sealed
    book.finish(**receipt("a", 999))
    assert page(book)["items"][0]["input_tokens"] == 1000
    assert not page(book)["complete"]
    assert page(book)["conflicts"]
    assert page(book, sealed["revision"]) == sealed


def test_zero_needs_explicit_proof_and_missing_callbacks_are_visible() -> None:
    book = ledger()
    assert not page(book)["complete"]
    with pytest.raises(ValueError):
        book.seal(expected_count=0, coverage_confirmed=True)
    book.row.state = "cancelled"
    book.seal(expected_count=0, coverage_confirmed=False)
    assert not page(book)["complete"]
    book.seal(expected_count=0, coverage_confirmed=True)
    assert page(book)["complete"] and page(book)["watermark"] == 0
    start(book, "late")
    assert not page(book)["complete"]
    assert page(book)["gaps"]


def test_unknown_usage_retry_and_reused_event_never_confirm_zero() -> None:
    book = ledger()
    start(book, "lost")
    book.finish(**{**receipt("lost"), "input_tokens": None})
    start(book, "retry", retry_of="lost", retry_reason="provider_retry")
    book.finish(**receipt("retry"))
    start(book, "other")
    book.finish(**{**receipt("other"), "event_id": "event-retry"})
    book.row.state = "failed"
    book.seal(expected_count=3, coverage_confirmed=True)
    result = page(book)
    assert not result["complete"] and result["watermark"] is None
    assert result["gaps"] and result["conflicts"]
    assert result["items"][1]["retry_of"] == "lost"
    assert result["totals_by_model"]["provider/model"]["input_tokens"] == 1000


def test_call_count_and_numbering_are_independently_checked() -> None:
    book = ledger()
    start(book, "first")
    book.finish(**receipt("first"))
    book.row.state = "delivered"
    book.seal(expected_count=2, coverage_confirmed=True)
    assert not page(book)["complete"]
    book.events[0]["sequence"] = 2
    book.seal(expected_count=1, coverage_confirmed=True)
    assert page(book)["gaps"] == ["first"]


def test_unobserved_fallback_and_missing_parent_cannot_be_sealed() -> None:
    book = ledger()
    start(book, "a")
    book.finish(**receipt("a"), attempts_observed=False)
    start(book, "b", source="subagent", parent_call_id="missing")
    book.finish(**receipt("b"))
    book.row.state = "failed"
    book.seal(expected_count=2, coverage_confirmed=True)
    assert set(page(book)["gaps"]) == {"a", "b"}
    assert usage.usage_summary(book.row)["complete"] is False


def test_cache_exclusive_input_and_late_seal_invalidation() -> None:
    book = ledger()
    start(book, "a")
    book.finish(**{**receipt("a", 800), "input_includes_cache_read": False})
    book.row.state = "delivered"
    book.seal(expected_count=1, coverage_confirmed=True)
    first = page(book)
    assert first["totals_by_model"]["provider/model"]["input_tokens"] == 1000
    start(book, "b")
    book.finish(**receipt("b"))
    assert not page(book)["complete"]
    assert page(book, first["revision"]) == first


def test_duplicate_notification_id_cannot_migrate_to_another_call() -> None:
    book = ledger()
    start(book, "one")
    start(book, "two")
    book.finish(**receipt("one"))
    book.finish(**{**receipt("one"), "event_id": "new"})
    book.finish(**{**receipt("two"), "event_id": "new"})
    book.row.state = "failed"
    book.seal(expected_count=2, coverage_confirmed=True)
    assert page(book)["conflicts"] and not page(book)["complete"]


def test_bridge_attribution_requires_an_unambiguous_tool_call() -> None:
    book = ledger()
    start(book, "root")
    book.finish(**receipt("root"), tool_ids=("tool-1",))
    assert book.tool_parent("tool-1") == "root"
    start(
        book,
        "bridge",
        source="codemode_generate",
        command_id="command",
        parent_call_id=book.tool_parent("tool-1"),
    )
    book.finish(**receipt("bridge"))
    assert "tool-1" not in str(page(book)["items"])
    start(book, "duplicate")
    book.finish(**receipt("duplicate"), tool_ids=("tool-1",))
    assert book.tool_parent("tool-1") is None


def test_missing_reservation_makes_its_orphan_receipt_a_gap() -> None:
    book = ledger()
    start(book, "lost")
    book.finish(**receipt("lost"))
    book.row.state = "delivered"
    book.seal(expected_count=1, coverage_confirmed=True)
    book.events.pop(0)
    result = page(book)
    assert "lost" in result["gaps"] and not result["complete"]
    assert result["watermark"] is None


def test_cursor_cannot_cross_creations_with_equal_revisions() -> None:
    book = ledger()
    start(book, "a")
    start(book, "b")
    first = page(book, limit=1)
    book.row.id = "other"
    with pytest.raises(ValueError, match="cursor"):
        page(book, first["revision"], first["next_cursor"])


def test_only_durable_first_skill_failure_can_prove_empty_root() -> None:
    from hashlib import sha256
    from types import SimpleNamespace

    from cubeplex.services.creation_controls import _confirmed_pre_model_failure as confirmed

    proof = {"admission": "a", "attempt": sha256(b"x").hexdigest(), "root": "r", "generation": 3}
    row: Any = SimpleNamespace(
        state="failed",
        root_run_id="r",
        user_id="u",
        generation=3,
        data={"skill": {"loaded": False}, "pre_model_failure": proof},
    )
    run = SimpleNamespace(
        id="a",
        run_id="r",
        execution_generation=3,
        run_start_token="x",
        actor_user_id="u",
        run_finished_at=True,
        run_terminal_status="failed",
        source_kind="user_message",
        revoked_at=None,
        run_stop_requested_at=None,
    )
    assert confirmed(row, [run])
    row.data["usage"] = {
        "events": [{"kind": "seal", "expected_count": 0, "confirmed": True}],
        "aliases": {},
    }
    assert confirmed(row, [run])
    assert not confirmed(row, [run, run])
    for field_name, value in [
        ("cleanup_pending", True),
        ("dispatch_count", 1),
        ("usage", {"events": [{}]}),
        ("skill", {"loaded": True}),
        ("pre_model_failure", None),
    ]:
        changed = SimpleNamespace(**{**vars(row), "data": {**row.data, field_name: value}})
        assert not confirmed(changed, [run])
    for key, value in [
        ("run_start_token", "retry"),
        ("run_finished_at", None),
        ("execution_generation", 4),
        ("run_terminal_status", "completed"),
        ("id", "other"),
    ]:
        assert not confirmed(row, [SimpleNamespace(**{**vars(run), key: value})])


def test_cancel_requires_durable_stop_proof_even_with_no_calls() -> None:
    from datetime import UTC, datetime

    from cubeplex.models import Conversation, ConversationExecutionAdmission, Creation
    from cubeplex.services.creation_controls import _confirmed_root_stop, _empty_cancel_usage

    def confirmed(
        row: Creation, runs: list[ConversationExecutionAdmission], conv: Conversation
    ) -> bool:
        return _confirmed_root_stop(row, runs, conv) and _empty_cancel_usage(row)

    now = datetime.now(UTC)
    scope = {"org_id": "org", "workspace_id": "ws"}
    conv = Conversation(**scope, creator_user_id="user", execution_closed_at=now)
    admission = ConversationExecutionAdmission(
        **scope,
        conversation_id=conv.id,
        actor_user_id="user",
        run_id="root",
        source_kind="user_message",
        source_id="source",
        execution_generation=0,
        revoked_at=now,
        run_terminal_at=now,
        run_finished_at=now,
        run_terminal_status="cancelled",
    )
    cancel = dict.fromkeys(("accepted_at", "effective_at", "stopped_at"), now.isoformat())
    receipt = {**cancel, "usage_sequence": 0}
    row = Creation(
        **scope,
        conversation_id=conv.id,
        user_id="user",
        key="task",
        state="cancelled",
        generation=0,
        root_run_id="root",
        data={"admission_id": admission.id, "cleanup_pending": False, "cancel": receipt},
    )
    assert confirmed(row, [admission], conv)  # unclaimed but durably cancelled
    assert not confirmed(row, [], conv)
    assert not confirmed(row, [admission, admission], conv)
    assert not confirmed(row, [admission], conv.model_copy(update={"execution_closed_at": None}))
    for attr, value in (
        ("execution_generation", 1),
        ("execution_kind", "direct"),
        ("source_kind", "background_task"),
        ("org_id", "other"),
        ("workspace_id", "other"),
        ("actor_user_id", "other"),
        ("conversation_id", "other"),
        ("id", "other"),
        ("run_id", "other"),
        ("run_terminal_status", "failed"),
        ("run_finished_at", None),
        ("revoked_at", None),
        ("run_terminal_at", None),
    ):
        assert not confirmed(row, [admission.model_copy(update={attr: value})], conv), attr
    for delta in (
        {"usage_sequence": False},
        {"usage_sequence": "0"},
        {"usage_sequence": 1},
        {"effective_at": None},
        {"accepted_at": "invalid"},
        {"stopped_at": "2026-01-01"},
        {"stopped_at": "2000-01-01T00:00:00+00:00"},
    ):
        changed = row.model_copy(update={"data": {**row.data, "cancel": {**receipt, **delta}}})
        assert not confirmed(changed, [admission], conv), delta
    for attr, value in (
        ("cancel", cancel),
        ("cleanup_pending", True),
        ("admission_id", None),
        ("dispatch_count", 1),
        ("usage", {"aliases": {"old": "call"}}),
        ("usage", {"events": [{"kind": "seal", "expected_count": 1}]}),
        ("usage", {"events": [{"kind": "conflict"}]}),
        ("usage", {"events": [{"kind": "finish"}]}),
    ):
        changed = row.model_copy(update={"data": {**row.data, attr: value}})
        assert not confirmed(changed, [admission], conv), attr
