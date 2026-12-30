"""Only suppress a provably fatal, never-routed Studio deadline."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from cubeplex.models.background_task import BackgroundTask, BackgroundTaskEvent
from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Admission
from cubeplex.services.background_task_delivery import BackgroundTaskDeliveryService
from cubeplex.services.conversation_execution import ConversationExecutionService
from cubeplex.services.creation_delivery import Execution


def example():
    now = datetime.now(UTC)
    scope = {"org_id": "o", "workspace_id": "w", "conversation_id": "c", "execution_generation": 1}
    root = Admission(
        **scope,
        id="a",
        actor_user_id="u",
        source_kind="user_message",
        source_id="msg",
        run_id="r",
        run_started_at=now - timedelta(seconds=60),
        run_finished_at=now,
        run_terminal_at=now,
        run_terminal_status="completed",
    )
    task = BackgroundTask(
        **scope,
        id="t",
        state="failed",
        kind="command",
        admission_id="a",
        started_by_user_id="u",
        originating_run_id="r",
        tool_call_id="call",
        result_readiness="ready",
        result_summary="failed",
        backgrounded_at=now - timedelta(seconds=45),
        deadline_at=now - timedelta(seconds=5),
        stop_requested_at=now,
        stop_reason="deadline",
        finished_at=now,
    )
    event = BackgroundTaskEvent(
        **scope, id="e", task_id="t", reason="completion", dedupe_key="completion", summary="failed"
    )
    return root, task, event


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("target", "attr", "value", "expected"),
    [
        ("task", "state", "failed", "creation_deadline"),
        ("task", "stop_reason", "user_stop", "claimed"),
        ("task", "agent_id", "agent", "claimed"),
        ("task", "parent_task_id", "parent", "claimed"),
        ("task", "backgrounded_at", None, "claimed"),
        ("task", "workspace_id", "other", "claimed"),
        ("task", "result_readiness", "pending", "pending"),
        ("task", "notifications_cancelled_at", datetime.now(UTC), "notifications_cancelled"),
        ("event", "state", "claimed", "claimed"),
        ("event", "revision", 2, "claimed"),
        ("event", "checkpoint_run_id", "prior", "claimed"),
        ("event", "delivery_input_id", "prior", "claimed"),
        ("event", "reason", "monitor_result", "claimed"),
        ("event", "execution_generation", 2, "source_mismatch"),
        ("row", "data", None, "claimed"),
        ("row", "data", {"cancel": {"pending": True}}, "claimed"),
        ("row", "data", {"pending_hitl": [1]}, "claimed"),
    ],
)
async def test_route(monkeypatch, target, attr, value, expected):
    root, task, event = example()
    row = SimpleNamespace(data={})
    setattr({"task": task, "event": event, "row": row}[target], attr, value)
    result = MagicMock()
    result.one_or_none.return_value = SimpleNamespace(
        conversation_id="c", execution_generation=1, task_id="t", started_by_user_id="u"
    )
    session = AsyncMock()
    session.execute.return_value = result
    session.scalar.side_effect = [task, event, row.data]
    monkeypatch.setattr(
        ConversationExecutionService, "require_background_notice_authority", AsyncMock()
    )
    service = BackgroundTaskDeliveryService(session, org_id="o", workspace_id="w")
    now = datetime.now(UTC)
    claim = await service._claim_one(
        "e", owner_token="owner", now=now, owner_until=now + timedelta(seconds=60)
    )
    assert (event.discard_reason or event.state) == expected
    assert (claim is not None) == (expected == "claimed")
    if expected == "creation_deadline":
        assert event.state == "discarded" and event.revision == 1
        assert not event.owner_token and not event.delivered_at and not event.delivery_input_id
        facts = Execution([root], [task], [event])
        assert facts.outcome("r", "u") == "background_failed"
        task.state = "succeeded"
        assert facts.outcome("r", "u") == "background_discarded"
        task.state = "failed"
        event.discard_reason = "access_revoked"
        assert facts.outcome("r", "u") == "background_discarded"
