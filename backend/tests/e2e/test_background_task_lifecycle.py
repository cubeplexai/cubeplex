"""Owner fencing and durable Stop protect real tasks across worker attempts."""

import asyncio
from dataclasses import replace
from datetime import timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col

from cubeplex.models import BackgroundTask, BackgroundTaskEvent, Conversation, SandboxCommand
from cubeplex.models.background_task import TaskStopReason
from cubeplex.sandbox.base import ProcessSnapshot
from cubeplex.services.background_task_lifecycle import ForegroundResultEvidence
from cubeplex.services.background_tasks import BackgroundTaskService
from tests.e2e import test_background_task_reservation as reservation_fixtures
from tests.e2e.test_background_task_reservation import (
    NOW,
    ReservationContext,
    reserve,
    service,
)

reservation_context = reservation_fixtures.reservation_context


async def events(session: AsyncSession, task_id: str) -> list[BackgroundTaskEvent]:
    return list(
        (
            await session.execute(
                select(BackgroundTaskEvent).where(col(BackgroundTaskEvent.task_id) == task_id)
            )
        ).scalars()
    )


async def test_environment_stop_is_fenced_to_original_sandbox_instance(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    notice = BackgroundTaskEvent(
        org_id=item.task.org_id,
        workspace_id=item.task.workspace_id,
        conversation_id=item.task.conversation_id,
        task_id=item.task.id,
        execution_generation=item.task.execution_generation,
        reason="completion",
        dedupe_key="completion",
    )
    db_session.add(notice)
    await db_session.commit()

    assert (
        await service(db_session).request_environment_stop(
            user_sandbox_id=reservation_context.details.user_sandbox_id,
            sandbox_instance_id="replacement-instance",
            reason=TaskStopReason.user_stop,
            now=NOW,
        )
        == []
    )
    await db_session.refresh(item.task)
    await db_session.refresh(notice)
    assert item.task.stop_requested_at is None
    assert notice.state == "pending"

    child = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, parent_task_id=item.task.id),
    )
    child.command.sandbox_instance_id = "replacement-instance"
    await db_session.commit()

    stopped = await service(db_session).request_environment_stop(
        user_sandbox_id=reservation_context.details.user_sandbox_id,
        sandbox_instance_id=reservation_context.details.sandbox_instance_id,
        reason=TaskStopReason.user_stop,
        now=NOW,
    )
    await db_session.commit()

    assert stopped == [item.task.id]
    await db_session.refresh(item.task)
    await db_session.refresh(child.task)
    await db_session.refresh(notice)
    assert item.task.stop_requested_at == NOW
    assert item.task.stop_reason == "user_stop"
    assert item.task.notifications_cancelled_at == NOW
    assert child.task.stop_requested_at is None
    assert notice.state == "discarded"


async def test_expired_owner_cannot_replace_new_observation(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    task_id = item.task.id
    old_token = item.task.owner_token
    await db_session.commit()
    moment = NOW + timedelta(seconds=31)
    assert await service(db_session).claim_task(
        task_id=item.task.id,
        owner_token="replacement",
        now=moment,
        owner_until=moment + timedelta(seconds=45),
    )
    await db_session.commit()
    with pytest.raises(ValueError, match="owner"):
        await service(db_session).record_observation(
            task_id=item.task.id,
            owner_token=old_token,
            now=moment,
            snapshot=ProcessSnapshot(status="exited", exit_code=0),
            log_state="complete",
        )
    await db_session.rollback()
    saved = await db_session.get(BackgroundTask, task_id)
    assert saved is not None and saved.owner_token == "replacement"
    assert saved.state == "starting"


async def test_start_once_and_late_receipt_survives_stop_and_takeover(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    task_id, command_id, token = item.task.id, item.command.id, item.task.owner_token
    await db_session.commit()
    assert await service(db_session).begin_start(task_id=task_id, owner_token=token, now=NOW)
    await db_session.commit()
    assert not await service(db_session).begin_start(task_id=task_id, owner_token=token, now=NOW)
    await service(db_session).request_task_stop(
        task_id=task_id,
        reason=TaskStopReason.user_stop,
        now=NOW,
    )
    moment = NOW + timedelta(seconds=31)
    assert await service(db_session).claim_task(
        task_id=task_id,
        owner_token="replacement",
        now=moment,
        owner_until=moment + timedelta(seconds=45),
    )
    await db_session.commit()
    await service(db_session).register_start_receipt(
        task_id=task_id,
        start_token=token,
        sandbox_instance_id=reservation_context.details.sandbox_instance_id,
        provider_ref="late-original-handle",
        now=moment,
    )
    await db_session.commit()
    saved = await db_session.get(BackgroundTask, task_id)
    command = await db_session.get(SandboxCommand, command_id)
    assert saved is not None and command is not None
    assert command.provider_ref == "late-original-handle"
    assert saved.owner_token == "replacement"
    assert saved.stop_requested_at == NOW
    assert saved.notifications_cancelled_at == NOW
    assert saved.state == "starting"


async def test_ancestor_deadline_is_checked_again_before_start_and_observation(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    parent = await reserve(
        db_session,
        reservation_context,
        details=replace(reservation_context.details, timeout_seconds=1),
    )
    child = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, parent_task_id=parent.task.id),
    )
    grandchild = await reserve(
        db_session,
        reservation_context,
        spec=replace(
            reservation_context.spec, tool_call_id="grandchild", parent_task_id=child.task.id
        ),
    )
    await db_session.commit()
    moment = NOW + timedelta(seconds=2)
    assert not await service(db_session).begin_start(
        task_id=grandchild.task.id, owner_token=grandchild.task.owner_token, now=moment
    )
    assert grandchild.command.start_requested_at is None
    await service(db_session).prepare_observation(
        task_id=child.task.id, owner_token=child.task.owner_token, now=moment
    )
    await db_session.commit()
    assert child.task.stop_reason == grandchild.task.stop_reason == "deadline"
    assert child.task.notifications_cancelled_at is None
    assert grandchild.task.notifications_cancelled_at is None


async def test_single_stop_includes_descendants_but_not_siblings(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    parent = await reserve(db_session, reservation_context)
    child = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, parent_task_id=parent.task.id),
    )
    sibling = await reserve(db_session, reservation_context)
    await db_session.commit()
    stopped = await service(db_session).request_task_stop(
        task_id=parent.task.id,
        reason=TaskStopReason.user_stop,
        now=NOW,
    )
    await db_session.commit()
    assert set(stopped) == {parent.task.id, child.task.id}
    assert parent.task.state == child.task.state == "starting"
    assert parent.task.notifications_cancelled_at == child.task.notifications_cancelled_at == NOW
    assert sibling.task.stop_requested_at is None
    await service(db_session).record_observation(
        task_id=parent.task.id,
        owner_token=parent.task.owner_token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    with pytest.raises(ValueError, match="stopped foreground"):
        await service(db_session).handoff_task(
            task_id=parent.task.id,
            owner_token=parent.task.owner_token,
            now=NOW,
        )
    await db_session.commit()
    assert parent.task.state == "succeeded"
    assert await events(db_session, parent.task.id) == []


async def test_background_handoff_and_terminal_observation_have_one_outbox_entry(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    token = item.task.owner_token
    await service(db_session).handoff_task(task_id=item.task.id, owner_token=token, now=NOW)
    for _ in range(2):
        await service(db_session).record_observation(
            task_id=item.task.id,
            owner_token=token,
            now=NOW,
            snapshot=ProcessSnapshot(status="exited", exit_code=7),
            log_state="retrying",
        )
    await db_session.commit()
    notices = await events(db_session, item.task.id)
    assert item.task.state == "failed" and item.command.exit_code == 7
    assert item.command.log_state == "retrying"
    assert len(notices) == 1 and notices[0].state == "pending"
    assert notices[0].reason == "completion"
    assert notices[0].execution_generation == item.task.execution_generation
    assert notices[0].task_id == item.task.id


async def test_deadline_requests_stop_without_suppressing_result(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    await service(db_session).request_task_stop(
        task_id=item.task.id,
        reason=TaskStopReason.deadline,
        now=NOW,
    )
    await db_session.commit()
    assert item.task.stop_requested_at == NOW
    assert item.task.notifications_cancelled_at is None
    await service(db_session).handoff_task(
        task_id=item.task.id,
        owner_token=item.task.owner_token,
        now=NOW,
    )
    await service(db_session).record_observation(
        task_id=item.task.id,
        owner_token=item.task.owner_token,
        now=NOW,
        snapshot=ProcessSnapshot(status="killed", exit_code=-9),
        log_state="complete",
    )
    await db_session.commit()
    assert len(await events(db_session, item.task.id)) == 1
    assert item.task.stop_reason == "deadline"


async def test_terminal_fact_does_not_regress_on_later_running_snapshot(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    for snapshot in (
        ProcessSnapshot(status="exited", exit_code=0),
        ProcessSnapshot(status="running"),
    ):
        await service(db_session).record_observation(
            task_id=item.task.id,
            owner_token=item.task.owner_token,
            now=NOW,
            snapshot=snapshot,
            log_state="retrying",
        )
    await db_session.commit()
    assert item.task.state == "succeeded" and item.command.exit_code == 0
    assert item.task.finished_at == NOW


async def test_closed_generation_blocks_start_but_keeps_late_handle(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    conversation = await db_session.get(Conversation, reservation_context.conversation_id)
    assert conversation is not None
    conversation.execution_closed_at = NOW
    await db_session.commit()
    assert not await service(db_session).begin_start(
        task_id=item.task.id,
        owner_token=item.task.owner_token,
        now=NOW,
    )
    assert item.command.provider_ref is None


async def test_two_workers_compete_for_one_expired_claim(
    db_session: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession],
    reservation_context: ReservationContext,
) -> None:
    item = await reserve(db_session, reservation_context)
    task_id = item.task.id
    await db_session.commit()
    assert not await service(db_session).claim_task(
        task_id=task_id, owner_token="early", now=NOW, owner_until=NOW + timedelta(minutes=1)
    )
    await db_session.commit()
    barrier = asyncio.Barrier(2)
    moment = NOW + timedelta(seconds=31)

    async def claim(token: str) -> bool:
        async with session_factory() as session:
            await barrier.wait()
            result = await service(session).claim_task(
                task_id=task_id,
                owner_token=token,
                now=moment,
                owner_until=moment + timedelta(minutes=1),
            )
            await session.commit()
            return result

    assert sorted(await asyncio.gather(claim("worker-a"), claim("worker-b"))) == [False, True]


async def test_stop_discards_unsubmitted_notice_but_keeps_checkpoint_reconciliation(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    notices = [
        BackgroundTaskEvent(
            org_id=item.task.org_id,
            workspace_id=item.task.workspace_id,
            task_id=item.task.id,
            conversation_id=item.task.conversation_id,
            execution_generation=item.task.execution_generation,
            reason="line",
            dedupe_key=key,
            state=state,
            delivery_attempt_id=attempt,
        )
        for key, state, attempt in (
            ("unsubmitted", "pending", None),
            ("in-flight", "claimed", "attempt-a"),
            ("delivered", "delivered", "attempt-b"),
        )
    ]
    db_session.add_all(notices)
    await db_session.commit()
    await service(db_session).request_task_stop(
        task_id=item.task.id,
        reason=TaskStopReason.user_stop,
        now=NOW,
    )
    await db_session.commit()
    assert [notice.state for notice in notices] == ["discarded", "claimed", "delivered"]
    assert notices[1].delivery_attempt_id == "attempt-a"
    assert item.task.notifications_cancelled_at == NOW


async def test_terminal_state_and_outbox_rollback_together(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    task_id, token = item.task.id, item.task.owner_token
    await service(db_session).handoff_task(task_id=task_id, owner_token=token, now=NOW)
    await db_session.commit()
    await service(db_session).record_observation(
        task_id=task_id,
        owner_token=token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    assert len(await events(db_session, task_id)) == 1
    await db_session.rollback()
    task = await db_session.get(BackgroundTask, task_id)
    assert task is not None and task.state == "starting"
    assert await events(db_session, task_id) == []


async def test_foreground_checkpoint_prevents_duplicate_completion_and_reclaim(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    token = item.task.owner_token
    await service(db_session).record_observation(
        task_id=item.task.id,
        owner_token=token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    with pytest.raises(ValueError, match="checkpoint"):
        await service(db_session).record_foreground_delivery(
            task_id=item.task.id,
            owner_token=token,
            now=NOW,
            evidence=ForegroundResultEvidence(
                run_id="other-run", tool_call_id=item.task.tool_call_id
            ),
        )
    await service(db_session).record_foreground_delivery(
        task_id=item.task.id,
        owner_token=token,
        now=NOW,
        evidence=ForegroundResultEvidence(
            run_id=item.task.originating_run_id,
            tool_call_id=item.task.tool_call_id,
        ),
    )
    await db_session.commit()
    with pytest.raises(ValueError, match="foreground"):
        await service(db_session).handoff_task(task_id=item.task.id, owner_token=token, now=NOW)
    assert await events(db_session, item.task.id) == []
    assert not await service(db_session).claim_task(
        task_id=item.task.id,
        owner_token="later",
        now=NOW + timedelta(minutes=1),
        owner_until=NOW + timedelta(minutes=2),
    )


async def test_only_confirmed_cursor_advances_and_stale_observation_is_rejected(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    snapshot = ProcessSnapshot(status="running", new_output="line", log_cursor="12")
    await service(db_session).record_observation(
        task_id=item.task.id,
        owner_token=item.task.owner_token,
        now=NOW,
        snapshot=snapshot,
        log_state="retrying",
    )
    assert item.command.log_cursor is None
    await service(db_session).record_observation(
        task_id=item.task.id,
        owner_token=item.task.owner_token,
        now=NOW,
        snapshot=snapshot,
        log_state="pending",
        confirmed_log_cursor="12",
    )
    await db_session.commit()
    with pytest.raises(ValueError, match="cursor"):
        await service(db_session).record_observation(
            task_id=item.task.id,
            owner_token=item.task.owner_token,
            now=NOW,
            snapshot=ProcessSnapshot(status="exited", exit_code=0),
            log_state="complete",
            expected_log_cursor=None,
            confirmed_log_cursor="24",
        )
    assert item.command.log_cursor == "12" and item.task.state == "running"


@pytest.mark.parametrize("scope_field", ["org_id", "workspace_id"])
async def test_lifecycle_writes_cannot_cross_scope(
    db_session: AsyncSession, reservation_context: ReservationContext, scope_field: str
) -> None:
    item = await reserve(db_session, reservation_context)
    await db_session.commit()
    scope = {"org_id": item.task.org_id, "workspace_id": item.task.workspace_id}
    scope[scope_field] = "not-this-scope"
    outsider = BackgroundTaskService(db_session, **scope)
    with pytest.raises(LookupError, match="task not found"):
        await outsider.request_task_stop(
            task_id=item.task.id, reason=TaskStopReason.user_stop, now=NOW
        )
    assert item.task.stop_requested_at is None


async def test_transient_observation_failure_remains_inflight_and_preserves_terminal_fact(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    item = await reserve(db_session, reservation_context)
    token = item.task.owner_token
    await service(db_session).record_observation_failure(
        task_id=item.task.id,
        owner_token=token,
        now=NOW,
        message="provider unavailable",
    )
    assert item.task.state == "unknown" and item.task.finished_at is None
    await service(db_session).record_observation(
        task_id=item.task.id,
        owner_token=token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    await service(db_session).record_observation_failure(
        task_id=item.task.id,
        owner_token=token,
        now=NOW,
        message="provider unavailable",
    )
    assert item.task.state == "succeeded" and item.command.exit_code == 0


async def test_terminal_task_log_retry_stops_after_retry_window(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    from datetime import timedelta

    item = await reserve(db_session, reservation_context)
    token = item.task.owner_token
    await service(db_session).record_observation(
        task_id=item.task.id,
        owner_token=token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="retrying",
    )
    assert item.task.state == "succeeded" and item.command.log_state == "retrying"

    # Before the retry window elapses, log_state stays retrying.
    t5 = NOW + timedelta(minutes=5)
    assert await service(db_session).claim_task(
        task_id=item.task.id,
        owner_token="worker-5m",
        now=t5,
        owner_until=t5 + timedelta(seconds=30),
    )
    await service(db_session).record_observation_failure(
        task_id=item.task.id,
        owner_token="worker-5m",
        now=t5,
        message="original sandbox instance is transitional",
    )
    assert item.command.log_state == "retrying"

    # Once the retry window elapses, log_state transitions to unavailable.
    t15 = NOW + timedelta(minutes=15)
    assert await service(db_session).claim_task(
        task_id=item.task.id,
        owner_token="worker-15m",
        now=t15,
        owner_until=t15 + timedelta(seconds=30),
    )
    await service(db_session).record_observation_failure(
        task_id=item.task.id,
        owner_token="worker-15m",
        now=t15,
        message="original sandbox instance is transitional",
    )
    assert item.command.log_state == "unavailable"
    assert item.task.result_unavailable_reason == "original sandbox instance is transitional"


async def test_environment_stop_and_reset_skip_settled_historical_tasks(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> None:
    settled_fg = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, tool_call_id="call-settled-fg"),
    )
    await service(db_session).record_observation(
        task_id=settled_fg.task.id,
        owner_token=settled_fg.task.owner_token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    await service(db_session).record_foreground_delivery(
        task_id=settled_fg.task.id,
        owner_token=settled_fg.task.owner_token,
        evidence=ForegroundResultEvidence(
            run_id=settled_fg.task.originating_run_id,
            tool_call_id=settled_fg.task.tool_call_id,
            agent_id=settled_fg.task.agent_id,
        ),
        now=NOW,
    )

    settled_bg = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, tool_call_id="call-settled-bg"),
    )
    await service(db_session).handoff_task(
        task_id=settled_bg.task.id,
        owner_token=settled_bg.task.owner_token,
        now=NOW,
    )
    await service(db_session).record_observation(
        task_id=settled_bg.task.id,
        owner_token=settled_bg.task.owner_token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    for notice in await events(db_session, settled_bg.task.id):
        notice.state = "delivered"

    pending_notice_bg = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, tool_call_id="call-pending-notice-bg"),
    )
    await service(db_session).handoff_task(
        task_id=pending_notice_bg.task.id,
        owner_token=pending_notice_bg.task.owner_token,
        now=NOW,
    )
    await service(db_session).record_observation(
        task_id=pending_notice_bg.task.id,
        owner_token=pending_notice_bg.task.owner_token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )

    claimed_notice_bg = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, tool_call_id="call-claimed-notice-bg"),
    )
    await service(db_session).handoff_task(
        task_id=claimed_notice_bg.task.id,
        owner_token=claimed_notice_bg.task.owner_token,
        now=NOW,
    )
    await service(db_session).record_observation(
        task_id=claimed_notice_bg.task.id,
        owner_token=claimed_notice_bg.task.owner_token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    for notice in await events(db_session, claimed_notice_bg.task.id):
        notice.state = "claimed"

    inflight = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, tool_call_id="call-inflight"),
    )
    await db_session.commit()

    settled_fg_rev = settled_fg.task.revision
    settled_bg_rev = settled_bg.task.revision
    stop_time = NOW + timedelta(seconds=5)

    stopped = await service(db_session).request_environment_stop(
        user_sandbox_id=reservation_context.details.user_sandbox_id,
        sandbox_instance_id=reservation_context.details.sandbox_instance_id,
        reason=TaskStopReason.user_stop,
        now=stop_time,
    )
    await db_session.commit()

    assert set(stopped) == {pending_notice_bg.task.id, claimed_notice_bg.task.id, inflight.task.id}
    await db_session.refresh(settled_fg.task)
    await db_session.refresh(settled_bg.task)
    await db_session.refresh(pending_notice_bg.task)
    await db_session.refresh(claimed_notice_bg.task)
    await db_session.refresh(inflight.task)
    assert settled_fg.task.revision == settled_fg_rev
    assert settled_fg.task.stop_requested_at is None
    assert settled_bg.task.revision == settled_bg_rev
    assert settled_bg.task.stop_requested_at is None
    assert pending_notice_bg.task.stop_requested_at == stop_time
    assert all(n.state == "discarded" for n in await events(db_session, pending_notice_bg.task.id))
    assert claimed_notice_bg.task.stop_requested_at == stop_time
    assert claimed_notice_bg.task.notifications_cancelled_at == stop_time
    assert all(n.state == "claimed" for n in await events(db_session, claimed_notice_bg.task.id))
    assert inflight.task.stop_requested_at == stop_time

    reset_time = NOW + timedelta(seconds=10)
    reset_ids = await service(db_session).finalize_environment_reset(
        user_sandbox_id=reservation_context.details.user_sandbox_id,
        sandbox_instance_id=reservation_context.details.sandbox_instance_id,
        reason=TaskStopReason.user_stop,
        now=reset_time,
    )
    await db_session.commit()

    assert reset_ids == [inflight.task.id]
    await db_session.refresh(inflight.task)
    await db_session.refresh(inflight.command)
    assert inflight.task.state == "cancelled"
    assert inflight.command.status == "killed"
    assert inflight.command.log_state == "unavailable"

    # Second pass after reset is a no-op because all tasks are now settled.
    assert (
        await service(db_session).finalize_environment_reset(
            user_sandbox_id=reservation_context.details.user_sandbox_id,
            sandbox_instance_id=reservation_context.details.sandbox_instance_id,
            reason=TaskStopReason.user_stop,
            now=reset_time + timedelta(seconds=5),
        )
        == []
    )

    # Calling finalize_environment_reset directly on a terminal, log-complete task with a
    # pending notice cancels the notice without overwriting last_observed_at or owner_token.
    direct_reset_bg = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, tool_call_id="call-direct-reset-bg"),
    )
    await service(db_session).handoff_task(
        task_id=direct_reset_bg.task.id,
        owner_token=direct_reset_bg.task.owner_token,
        now=NOW,
    )
    await service(db_session).record_observation(
        task_id=direct_reset_bg.task.id,
        owner_token=direct_reset_bg.task.owner_token,
        now=NOW,
        snapshot=ProcessSnapshot(status="exited", exit_code=0),
        log_state="complete",
    )
    await db_session.commit()
    original_owner_token = direct_reset_bg.task.owner_token

    direct_reset_time = reset_time + timedelta(seconds=10)
    assert (
        await service(db_session).finalize_environment_reset(
            user_sandbox_id=reservation_context.details.user_sandbox_id,
            sandbox_instance_id=reservation_context.details.sandbox_instance_id,
            reason=TaskStopReason.user_stop,
            now=direct_reset_time,
        )
        == []
    )
    await db_session.commit()
    await db_session.refresh(direct_reset_bg.task)
    assert direct_reset_bg.task.stop_requested_at == direct_reset_time
    assert direct_reset_bg.task.notifications_cancelled_at == direct_reset_time
    assert direct_reset_bg.task.last_observed_at == NOW
    assert direct_reset_bg.task.owner_token == original_owner_token
    assert all(n.state == "discarded" for n in await events(db_session, direct_reset_bg.task.id))


async def test_environment_stop_and_reset_do_not_lock_user_sandbox_row(
    db_session: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession],
    reservation_context: ReservationContext,
) -> None:
    from sqlalchemy import text, update

    from cubeplex.models.user_sandbox import UserSandbox

    inflight = await reserve(
        db_session,
        reservation_context,
        spec=replace(reservation_context.spec, tool_call_id="call-nonblocking-stop"),
    )
    await db_session.commit()

    sandbox_id = reservation_context.details.user_sandbox_id
    instance_id = reservation_context.details.sandbox_instance_id

    async with session_factory() as stop_session:
        stopped = await service(stop_session).request_environment_stop(
            user_sandbox_id=sandbox_id,
            sandbox_instance_id=instance_id,
            reason=TaskStopReason.user_stop,
            now=NOW + timedelta(seconds=5),
        )
        assert stopped == [inflight.task.id]
        # While stop_session is still uncommitted, updating user_sandboxes must not block.
        async with session_factory() as other_session:
            await other_session.execute(text("SET LOCAL lock_timeout = '1s'"))
            await other_session.execute(
                update(UserSandbox)
                .where(col(UserSandbox.id) == sandbox_id)
                .values(last_activity_at=NOW + timedelta(seconds=6))
            )
            await other_session.commit()
        await stop_session.commit()

    async with session_factory() as reset_session:
        reset_ids = await service(reset_session).finalize_environment_reset(
            user_sandbox_id=sandbox_id,
            sandbox_instance_id=instance_id,
            reason=TaskStopReason.user_stop,
            now=NOW + timedelta(seconds=10),
        )
        assert reset_ids == [inflight.task.id]
        async with session_factory() as other_session:
            await other_session.execute(text("SET LOCAL lock_timeout = '1s'"))
            await other_session.execute(
                update(UserSandbox)
                .where(col(UserSandbox.id) == sandbox_id)
                .values(last_activity_at=NOW + timedelta(seconds=11))
            )
            await other_session.commit()
        await reset_session.commit()
