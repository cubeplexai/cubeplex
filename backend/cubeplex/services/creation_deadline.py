"""Suppress only a fresh completion which already disqualifies Studio delivery."""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from cubeplex.models.background_task import BackgroundTask, BackgroundTaskEvent
from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Admission
from cubeplex.models.creation import Creation
from cubeplex.models.steering_message import SteeringMessage

REASON = "creation_deadline"


def fatal(task: BackgroundTask, event: BackgroundTaskEvent) -> bool:
    return (
        event.task_id == task.id
        and event.org_id == task.org_id
        and event.workspace_id == task.workspace_id
        and event.conversation_id == task.conversation_id
        and event.execution_generation == task.execution_generation
        and event.reason == event.dedupe_key == "completion"
        and event.delivery_run_id is None
        and event.delivery_input_id is None
        and event.delivery_attempt_id is None
        and event.checkpoint_input_id is None
        and event.checkpoint_run_id is None
        and event.delivered_at is None
        and task.kind == "command"
        and task.state == "failed"
        and task.stop_reason == "deadline"
        and task.result_readiness == "ready"
        and task.foreground_result_delivered_at is None
        and task.parent_task_id is None
        and task.agent_id is None
        and task.notify_on_complete
        and task.notifications_cancelled_at is None
        and task.backgrounded_at is not None
        and task.deadline_at is not None
        and task.stop_requested_at is not None
        and task.finished_at is not None
        and task.backgrounded_at <= task.deadline_at <= task.stop_requested_at <= task.finished_at
    )


async def suppress(session: AsyncSession, task: BackgroundTask, event: BackgroundTaskEvent) -> bool:
    # Caller already holds the authority fence, task and event locks. Never
    # upgrade them, acquire a Creation row lock, or reclaim a previous admission.
    if (
        event.state != "pending"
        or event.revision != 0
        or event.owner_token is not None
        or event.owner_until is not None
        or event.discard_reason is not None
        or not fatal(task, event)
    ):
        return False
    previous = (
        select(col(Admission.id))
        .where(
            col(Admission.source_kind) == "background_task",
            col(Admission.source_id) == event.id,
            col(Admission.org_id) == event.org_id,
            col(Admission.workspace_id) == event.workspace_id,
        )
        .correlate(None)
        .exists()
    )
    queued = (
        select(col(SteeringMessage.id))
        .where(
            col(SteeringMessage.conversation_id) == event.conversation_id,
            col(SteeringMessage.notice_id) == event.id,
        )
        .exists()
    )
    data = await session.scalar(
        select(col(Creation.data))
        .join(Admission, col(Admission.run_id) == col(Creation.root_run_id))
        .where(
            col(Creation.org_id) == task.org_id,
            col(Creation.workspace_id) == task.workspace_id,
            col(Creation.conversation_id) == task.conversation_id,
            col(Creation.generation) == task.execution_generation,
            col(Creation.user_id) == task.started_by_user_id,
            col(Creation.root_run_id) == task.originating_run_id,
            col(Creation.state) == "running",
            col(Admission.id) == task.admission_id,
            col(Admission.org_id) == task.org_id,
            col(Admission.workspace_id) == task.workspace_id,
            col(Admission.conversation_id) == task.conversation_id,
            col(Admission.execution_generation) == task.execution_generation,
            col(Admission.actor_user_id) == task.started_by_user_id,
            col(Admission.execution_kind) == "run",
            col(Admission.source_kind) == "user_message",
            col(Admission.run_started_at).is_not(None),
            col(Admission.run_terminal_status) == "completed",
            col(Admission.run_terminal_at).is_not(None),
            col(Admission.run_finished_at).is_not(None),
            col(Admission.run_stop_requested_at).is_(None),
            col(Admission.revoked_at).is_(None),
            ~previous,
            ~queued,
        )
    )
    return isinstance(data, dict) and not any(
        data.get(k) for k in ("cancel", "delivery", "cleanup_pending", "pending_hitl")
    )
