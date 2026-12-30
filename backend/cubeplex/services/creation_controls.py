"""Durable question receipts and post-stop cleanup for the bound actor."""

import hashlib
import json
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.auth.context import RequestContext
from cubeplex.models import Conversation, ConversationExecutionAdmission, Creation
from cubeplex.services.conversation_execution_status import ConversationExecutionStatusService
from cubeplex.services.creation_store import TERMINAL, by_conversation, owner, patch, record_stop


async def refresh_controls(
    session: AsyncSession, ctx: RequestContext, conversation_id: str
) -> None:
    from cubeplex.agents.checkpointer import shared_checkpointer
    from cubeplex.streams.hitl_resume import serialize_pending_hitl

    snapshot = await by_conversation(session, conversation_id)
    if not snapshot or snapshot.state in TERMINAL:
        return
    owner(snapshot, ctx)
    if snapshot.state == "stopping":
        from cubeplex.services.creation_recovery import recover_mount

        await recover_mount(session, snapshot)
        conv = await session.get(Conversation, conversation_id, populate_existing=True)
        if not conv or conv.execution_generation != snapshot.generation:
            return
        status = await ConversationExecutionStatusService(
            session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
        ).stop_all_status(conversation=conv)
        if status is not None and not status.cleanup_pending:
            await record_stop(
                session,
                ctx,
                conversation_id,
                key=snapshot.key,
                generation=status.execution_generation,
                pending=False,
                now=datetime.now(UTC),
            )
            await session.commit()
        return
    if not snapshot.root_run_id or snapshot.state not in ("running", "waiting_input"):
        return

    revision = snapshot.revision
    await session.commit()
    async with shared_checkpointer() as cp:
        pending = await cp.load_pending(conversation_id)
    cards = []
    if pending:
        question, run_id = pending
        if not run_id:
            return
        try:
            card = serialize_pending_hitl(question, run_id=run_id)
        except ValueError:
            card = {
                "question_id": question.question_id,
                "kind": "unsupported",
                "run_id": run_id,
                "read_only": True,
            }
        card.update(
            answer_revision=question_revision(question, run_id),
            expires_at=getattr(question, "expires_at", None),
        )
        card["schema"] = card.get("questions") or []
        card["prompt"] = card.get("command") or " ".join(q["prompt"] for q in card["schema"])
        card["options"] = [q.get("options") for q in card["schema"]] if card["schema"] else []
        cards.append(card)
    row = await by_conversation(session, conversation_id, lock=True)
    if row is None or row.revision != revision:
        return
    if cards and cards[0]["question_id"] in row.data.get("answers", {}):
        cards[0]["answer_pending"] = True
    if row.data.get("pending_hitl", []) != cards:
        row.state = "waiting_input" if cards else "running"
        patch(row, pending_hitl=cards)
    await session.commit()


def question_revision(question: Any, run_id: str) -> str:
    return answer_digest(run_id, question.model_dump(mode="json"))


def answer_digest(kind: str, body: dict[str, Any]) -> str:
    encoded = json.dumps([kind, body], sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(encoded.encode()).hexdigest()


async def previous_answer(
    session: AsyncSession,
    ctx: RequestContext,
    conversation_id: str,
    question_id: str,
    *,
    kind: str,
    body: dict[str, Any],
) -> dict[str, object] | None:
    row = await by_conversation(session, conversation_id)
    if row is None:
        return None
    owner(row, ctx)
    from cubeplex.agents.checkpointer import shared_checkpointer

    async with shared_checkpointer() as cp:
        pending = await cp.load_pending(conversation_id)
    row = await by_conversation(session, conversation_id, lock=True)
    if row is None:
        raise HTTPException(404, "Creation not found")
    owner(row, ctx)
    receipts = dict(row.data.get("answers", {}))
    saved = receipts.get(question_id)
    digest = answer_digest(kind, body)
    if saved and saved["digest"] != digest:
        raise HTTPException(409, "Question already answered")
    if not pending or pending[0].question_id != question_id:
        if saved and row.state not in ("stopping", "cancelled"):
            return {"status": "ok", "run_id": saved["run_id"]}
        raise HTTPException(409, "Question changed")
    if (
        row.state not in {"running", "waiting_input"}
        or not pending[1]
        or body.get("answer_revision") != question_revision(pending[0], pending[1])
        or pending[0].payload.kind != kind
        or (saved and saved["run_id"] != pending[1])
    ):
        raise HTTPException(409, "Question changed")
    # Reserve the immutable answer before dispatch. Until the checkpoint
    # advances, the identical submission can retry through the existing
    # single-flight resume claim. Do not store user content in receipts.
    if not saved:
        receipts[question_id] = {
            "digest": digest,
            "run_id": pending[1],
            "answered_at": datetime.now(UTC).isoformat(),
        }
        patch(row, answers=receipts)
    await session.commit()
    return None


async def refresh_activity(
    session: AsyncSession, ctx: RequestContext, conversation_id: str
) -> None:
    """Project non-terminal attempts and undelivered notices at one local revision."""
    from sqlalchemy import func, select
    from sqlmodel import col

    from cubeplex.models.background_task import (
        INFLIGHT_TASK_STATES,
        BackgroundTask,
        BackgroundTaskEvent,
    )
    from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Run

    row = await by_conversation(session, conversation_id, lock=True)
    if row is None or row.state in TERMINAL or row.generation is None:
        return
    owner(row, ctx)
    runs = list(
        await session.scalars(
            select(col(Run.run_id))
            .where(
                col(Run.conversation_id) == row.conversation_id,
                col(Run.execution_generation) == row.generation,
                col(Run.run_id).is_not(None),
                col(Run.run_finished_at).is_(None),
            )
            .order_by(col(Run.run_id))
        )
    )
    tasks = await session.scalar(
        select(func.count())
        .select_from(BackgroundTask)
        .where(
            col(BackgroundTask.conversation_id) == row.conversation_id,
            col(BackgroundTask.execution_generation) == row.generation,
            col(BackgroundTask.state).in_(INFLIGHT_TASK_STATES),
        )
    )
    notices = await session.scalar(
        select(func.count())
        .select_from(BackgroundTaskEvent)
        .where(
            col(BackgroundTaskEvent.conversation_id) == row.conversation_id,
            col(BackgroundTaskEvent.execution_generation) == row.generation,
            col(BackgroundTaskEvent.state).in_(("pending", "claimed")),
        )
    )
    progress = {"active_runs": runs, "pending_background": tasks, "pending_notices": notices}
    if any(row.data.get(k) != v for k, v in progress.items()):
        patch(row, **progress)
    await session.commit()


def _confirmed_pre_model_failure(row: Creation, runs: list[Any]) -> bool:
    """No inference from empty telemetry. Only an initial, rejected skill gate qualifies."""
    proof = row.data.get("pre_model_failure")
    if not proof or len(runs) != 1 or row.state != "failed" or row.data.get("cleanup_pending"):
        return False
    run = runs[0]
    return bool(
        row.root_run_id
        and row.root_run_id == run.run_id
        and row.generation is not None
        and run.execution_generation == row.generation
        and run.actor_user_id == row.user_id
        and run.source_kind == "user_message"
        and run.run_finished_at
        and run.run_terminal_status == "failed"
        and run.run_start_token
        and not run.revoked_at
        and not run.run_stop_requested_at
        and row.data.get("skill", {}).get("loaded") is False
        and not row.data.get("dispatch_count")
        and not row.data.get("usage", {}).get("aliases")
        and all(
            e.get("kind") == "seal" and e.get("expected_count") == 0
            for e in row.data.get("usage", {}).get("events", [])
        )
        and proof
        == {
            "admission": run.id,
            "attempt": hashlib.sha256(run.run_start_token.encode()).hexdigest(),
            "root": run.run_id,
            "generation": row.generation,
        }
    )


def _confirmed_root_stop(
    row: Creation, admissions: list[ConversationExecutionAdmission], conv: Conversation
) -> bool:
    """Confirm only a bound, revoked root and its immutable dispatch fence.

    record_stop takes the same Creation lock as begin_call. Its frozen sequence
    therefore includes every reservation that won the race, and the transition to
    stopping fences all later reservations, including after a worker restart.
    """
    cancel = row.data.get("cancel")
    closed = conv.execution_closed_at
    if (
        row.state != "cancelled"
        or row.data.get("cleanup_pending") is not False
        or not isinstance(cancel, dict)
        or type(cancel.get("usage_sequence")) is not int
        or cancel["usage_sequence"] != row.data.get("dispatch_count", 0)
        or not row.root_run_id
        or len(admissions) != 1
        or closed is None
        or conv.execution_generation != row.generation
        or (conv.id, conv.org_id, conv.workspace_id)
        != (row.conversation_id, row.org_id, row.workspace_id)
    ):
        return False
    run = admissions[0]
    if (
        run.id != row.data.get("admission_id")
        or run.run_id != row.root_run_id
        or run.execution_generation != row.generation
        or (run.conversation_id, run.org_id, run.workspace_id, run.actor_user_id)
        != (row.conversation_id, row.org_id, row.workspace_id, row.user_id)
        or run.source_kind != "user_message"
        or run.execution_kind != "run"
        or run.revoked_at != closed
        or run.run_terminal_status != "cancelled"
        or run.run_terminal_at is None
        or run.run_finished_at is None
    ):
        return False
    try:
        if not (
            datetime.fromisoformat(cancel["accepted_at"])
            == datetime.fromisoformat(cancel["effective_at"])
            == closed
            <= run.run_terminal_at
            <= run.run_finished_at
            <= datetime.fromisoformat(cancel["stopped_at"])
        ):
            return False
    except (KeyError, TypeError, ValueError):
        return False

    return True


def _empty_cancel_usage(row: Creation) -> bool:
    # A prior unconfirmed zero seal is safe to supersede, never rewrite it.
    usage = row.data.get("usage", {})
    return bool(
        "dispatch_count" not in row.data
        and usage.get("aliases", {}) == {}
        and all(
            event.get("kind") == "seal"
            and type(event.get("expected_count")) is int
            and event["expected_count"] == 0
            for event in usage.get("events", [])
        )
    )


async def refresh_usage(session: AsyncSession, ctx: RequestContext, key: str) -> Creation:
    """Confirm terminal coverage against durable admissions and dispatch reservations."""
    from sqlalchemy import select
    from sqlmodel import col

    from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Run
    from cubeplex.services.creation_store import lookup
    from cubeplex.services.creation_usage import Ledger, seal_usage

    current = await lookup(session, ctx, key)
    if current.state not in TERMINAL:
        return current
    row = await by_conversation(session, current.conversation_id, lock=True)
    if row is None:
        raise HTTPException(404, "Creation not found")
    owner(row, ctx)
    admissions = list(
        await session.scalars(
            select(Run)
            .where(col(Run.conversation_id) == row.conversation_id)
            .execution_options(populate_existing=True)
        )
    )
    runs = [run for run in admissions if run.run_id is not None]
    calls = Ledger(row).snapshot()["items"]
    expected = row.data.get("dispatch_count", 0)
    if row.root_run_id is None:
        covered = not runs and not calls and not expected and row.state in ("failed", "cancelled")
    else:
        admitted = {run.run_id for run in runs}
        observed = {call["run_id"] for call in calls if call["source"] != "subagent"}
        covered = (
            row.root_run_id in admitted
            and admitted == observed
            and all(
                run.execution_generation == row.generation and run.run_finished_at for run in runs
            )
        )
    stale_root = row.root_run_id and row.data.get("active_runs") == [row.root_run_id]
    drained = False
    if row.state == "cancelled" and row.root_run_id and (stale_root or not expected):
        # Do not take the Conversation lock in reverse order to stop-all.
        conv = await session.get(Conversation, row.conversation_id, populate_existing=True)
        if conv is not None and _confirmed_root_stop(row, admissions, conv):
            status = await ConversationExecutionStatusService(
                session, org_id=row.org_id, workspace_id=row.workspace_id
            ).stop_all_status(conversation=conv)
            drained = status is not None and not status.cleanup_pending
    if not covered and not calls and not expected:
        covered = (drained and _empty_cancel_usage(row)) or _confirmed_pre_model_failure(row, runs)
    revision = row.revision
    seal_usage(
        row,
        expected_count=expected,
        coverage_confirmed=covered and not row.data.get("cleanup_pending"),
    )
    if stale_root and drained and Ledger(row).snapshot()["complete"]:
        # refresh_activity no longer runs after a stop. Repair only the known
        # root projection from fresh admissions, preserving the usage revision.
        active = [run.run_id for run in runs if run.run_finished_at is None]
        if row.revision == revision:
            patch(row, active_runs=active)
        else:
            # The seal above already advanced this locked row in this transaction.
            row.data = {**row.data, "active_runs": active}
    await session.commit()
    return row
