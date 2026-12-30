"""A consumed notice and a new declaration cannot excuse a lost command."""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import pytest

from cubeplex.middleware.sandbox import _ExecuteArgs, _make_execute_tool
from cubeplex.models.background_task import BackgroundTask, BackgroundTaskEvent
from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Admission
from cubeplex.sandbox.providers.local import LocalSandbox
from cubeplex.services.creation_delivery import Execution


def moment(seconds: int) -> datetime:
    return datetime(2026, 12, 28, tzinfo=UTC) + timedelta(seconds=seconds)


@pytest.mark.parametrize("stop", ["deadline", "user_stop", None])
def test_consumed_background_failure_blocks_later_success(stop: str | None) -> None:
    first = Admission(
        id="a",
        run_id="r",
        source_kind="user_message",
        actor_user_id="u",
        run_started_at=moment(0),
        run_finished_at=moment(100),
        run_terminal_at=moment(100),
        run_terminal_status="completed",
    )
    failure = BackgroundTask(
        id="probe",
        admission_id="a",
        originating_run_id="r",
        started_by_user_id="u",
        kind="command",
        state="failed",
        result_readiness="ready",
        notify_on_complete=True,
        backgrounded_at=moment(60),
        deadline_at=moment(120),
        stop_requested_at=moment(131) if stop else None,
        stop_reason=stop,
        finished_at=moment(132),
    )
    notice = BackgroundTaskEvent(
        id="e",
        task_id="probe",
        state="delivered",
        reason="completion",
        checkpoint_run_id="n",
        delivered_at=moment(134),
        dedupe_key="completion",
    )
    second = Admission(
        id="b",
        run_id="n",
        source_kind="background_task",
        source_id="e",
        actor_user_id="u",
        run_started_at=moment(133),
        run_finished_at=moment(400),
        run_terminal_at=moment(400),
        run_terminal_status="completed",
    )
    render = BackgroundTask(
        id="render",
        admission_id="b",
        originating_run_id="n",
        started_by_user_id="u",
        kind="command",
        state="succeeded",
        result_readiness="ready",
        finished_at=moment(200),
        foreground_result_delivered_at=moment(201),
    )
    facts = Execution([first, second], [failure, render], [notice], {"probe": 137, "render": 0})
    declaration = ("n", moment(390))
    assert facts.final_declaration(*declaration)
    assert facts.outcome("r", "u", declaration=declaration) == "background_failed"
    failure.state = "succeeded"
    facts.commands["probe"] = 0
    if stop:
        assert facts.outcome("r", "u", declaration=declaration) == "background_failed"
    failure.stop_reason = failure.stop_requested_at = None
    assert facts.outcome("r", "u", declaration=declaration) == "completed"


@pytest.mark.asyncio
@pytest.mark.parametrize("inner", [True, False])
async def test_local_command_budget_vs_execute_deadline(tmp_path, inner: bool) -> None:
    foreground, deadline, handoff = AsyncMock(), AsyncMock(), AsyncMock()
    sandbox = LocalSandbox(workdir=str(tmp_path))
    tool = _make_execute_tool(
        sandbox,
        persist_foreground=foreground,
        persist_timed_out=deadline,
        handoff=handoff,
    )
    result = await tool.execute(
        "tc",
        _ExecuteArgs(
            command="timeout -k 1s 1s sleep 6" if inner else "sh -c 'sleep 6'",
            description="Local bounded diagnostic",
            background=False,
            timeout_seconds=90 if inner else 1,
        ),
    )
    handoff.assert_not_awaited()
    assert result.details is not None
    if inner:
        assert result.details["status"] == "exited"
        foreground.assert_awaited_once()
        assert foreground.await_args.args[1].exit_code == 124
        deadline.assert_not_awaited()
    else:
        assert result.details["status"] == "timed_out"
        deadline.assert_awaited_once()
        foreground.assert_not_awaited()
