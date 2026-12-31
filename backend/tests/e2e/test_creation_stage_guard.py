"""Race the real execution and creation locks. Never dispatch a model or a sandbox."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from importlib import import_module
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col

from cubeplex.models import Conversation, ConversationExecutionAdmission, User
from cubeplex.models.creation import Creation
from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_rejections as limits
from cubeplex.services import creation_skill, creation_store, creation_usage
from cubeplex.services.conversation_execution import ExecutionRevokedError

DIGEST = "a" * 64


@asynccontextmanager
async def active_creation(
    sessions: async_sessionmaker[AsyncSession], org: str, workspace: str, user: str
) -> AsyncIterator[delivery.DeliveryActor]:
    scope = {"org_id": org, "workspace_id": workspace}
    async with sessions.begin() as s:
        conv = Conversation(**scope, creator_user_id=user, title="Stage checks")
        s.add(conv)
        await s.flush()
        run = str(uuid4())
        token = str(uuid4())
        row = Creation(
            **scope,
            user_id=user,
            conversation_id=conv.id,
            key=str(uuid4()),
            root_run_id=run,
            generation=conv.execution_generation,
            state="running",
            data={"intent": {"skill": creation_skill.MAIN}},
        )
        entry = ConversationExecutionAdmission(
            **scope,
            conversation_id=conv.id,
            actor_user_id=user,
            execution_generation=conv.execution_generation,
            source_kind="user_message",
            source_id=row.key,
            run_id=run,
            run_started_at=datetime.now(UTC),
            run_start_token=token,
        )
        s.add_all([entry, row])
    try:
        yield delivery.DeliveryActor(conv.id, org, workspace, user, run, entry.id, token)
    finally:
        async with sessions.begin() as s:
            await s.execute(delete(Creation).where(col(Creation.id) == row.id))
            await s.execute(
                delete(ConversationExecutionAdmission).where(
                    col(ConversationExecutionAdmission.id) == entry.id
                )
            )
            await s.execute(delete(Conversation).where(col(Conversation.id) == conv.id))


@pytest_asyncio.fixture
async def stage_actor(
    session_factory: async_sessionmaker[AsyncSession], monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[delivery.DeliveryActor]:
    from tests.e2e.conftest import (
        DEFAULT_ORG_ID,
        DEFAULT_TEST_EMAIL,
        DEFAULT_WS_ID,
        _ensure_default_user_and_membership,
    )

    await _ensure_default_user_and_membership()
    async with session_factory() as s:
        user = await s.scalar(select(User).where(col(User.email) == DEFAULT_TEST_EMAIL))
        assert user
    monkeypatch.setattr(import_module("cubeplex.db.engine"), "async_session_maker", session_factory)
    async with active_creation(session_factory, DEFAULT_ORG_ID, DEFAULT_WS_ID, user.id) as actor:
        yield actor


@asynccontextmanager
async def authorized(actor: delivery.DeliveryActor) -> AsyncIterator[Creation]:
    from cubeplex.db.engine import async_session_maker

    async with async_session_maker.begin() as session:
        yield await delivery._authorized(session, actor, lock=True)


async def test_same_invocation_runs_once_and_only_one_third_failure_wins(
    stage_actor: delivery.DeliveryActor,
) -> None:
    actor = stage_actor
    barrier = asyncio.Barrier(4)

    async def issue() -> limits.StageAttempt | None:
        await barrier.wait()
        async with authorized(actor) as row:
            try:
                return limits.observe_stage(row, 1, DIGEST, actor.run_id, "same")
            except ValueError as exc:
                assert str(exc) == "stage check already issued"
                return None

    accepted = await asyncio.wait_for(asyncio.gather(*(issue() for _ in range(4))), 15)
    (first,) = [attempt for attempt in accepted if attempt is not None]
    failure = limits.StageResult.INVALID_INPUT
    async with authorized(actor) as row:
        assert limits.finish_stage(row, first, DIGEST, failure)
        second = limits.observe_stage(row, 1, DIGEST, actor.run_id, "second")
        assert limits.finish_stage(row, second, DIGEST, failure)
        pending = [limits.observe_stage(row, 1, DIGEST, actor.run_id, str(i)) for i in range(4)]

    async def report(attempt: limits.StageAttempt) -> bool:
        await barrier.wait()
        async with authorized(actor) as current:
            return limits.finish_stage(current, attempt, DIGEST, failure)

    results = await asyncio.wait_for(asyncio.gather(*(report(a) for a in pending)), 15)
    assert results.count(True) == 1
    async with authorized(actor) as row:
        assert len(row.data["stage_checks"]["events"]) == 3
        assert limits.limit_reason(row) == "stage_retry_exhausted"
        assert "delivery_rejections" not in row.data
        assert not limits.finish_stage(row, first, DIGEST, limits.StageResult.PASSED)


@pytest.mark.parametrize("cancel", [False, True])
async def test_check_reauthorizes_after_external_validation(
    stage_actor: delivery.DeliveryActor,
    session_factory: async_sessionmaker[AsyncSession],
    cancel: bool,
) -> None:
    actor = stage_actor
    async with authorized(actor) as row:
        pending = limits.observe_stage(row, 1, DIGEST, actor.run_id, "check")
    async with session_factory.begin() as s:
        if cancel:
            row = await creation_store.by_conversation(s, actor.conversation_id, lock=True)
            assert row
            creation_store.patch(row, cancel={"requested": True})
        else:
            entry = await s.get(ConversationExecutionAdmission, actor.admission_id)
            assert entry
            entry.revoked_at = datetime.now(UTC)
    with pytest.raises(ValueError if cancel else ExecutionRevokedError):
        async with authorized(actor) as row:
            limits.finish_stage(row, pending, DIGEST, limits.StageResult.PASSED)
    async with session_factory() as s:
        row = await creation_store.by_conversation(s, actor.conversation_id)
        assert row and row.data["stage_checks"]["events"] == {}


async def test_exhaustion_preserves_reserved_usage_without_duplicate_events(
    stage_actor: delivery.DeliveryActor,
) -> None:
    actor = stage_actor
    scope = creation_usage.Scope(actor.conversation_id, actor.run_id, "agent", "attempt")
    now = datetime.now(UTC).isoformat()
    assert await creation_usage._persist(scope, "start", call_id="original", started_at=now)
    for i in range(3):
        async with authorized(actor) as row:
            attempt = limits.observe_stage(row, 1, DIGEST, actor.run_id, str(i))
            assert limits.finish_stage(row, attempt, DIGEST, limits.StageResult.INVALID_OUTPUT)
    with pytest.raises(limits.DeliveryLimitReached):
        await creation_usage.begin_call(scope)

    async def settle() -> bool:
        return await creation_usage._persist(
            scope,
            "finish",
            call_id="original",
            event_id="event",
            provider="test",
            model_id="local",
            input_tokens=100,
            output_tokens=20,
            cache_read_tokens=12,
            cache_write_tokens=0,
            result="success",
            ended_at=now,
        )

    assert all(await asyncio.gather(settle(), settle()))
    async with authorized(actor) as row:
        assert row.data["dispatch_count"] == 1
        ledger = creation_usage.Ledger(row)
        assert [e["kind"] for e in ledger.events] == ["start", "finish"]
        row.state = "failed"
        creation_usage.seal_usage(row, expected_count=1, coverage_confirmed=True)
        assert creation_usage.Ledger(row).snapshot()["complete"]


@pytest.mark.parametrize("first", ["status", "usage", "reserved", "charged", "mismatch"])
async def test_cancel_before_dispatch_is_sealed_once(
    stage_actor: delivery.DeliveryActor,
    session_factory: async_sessionmaker[AsyncSession],
    first: str,
) -> None:
    from cubeplex.api.routes.v1 import creations
    from cubeplex.auth.context import RequestContext
    from cubeplex.models import Role
    from cubeplex.services import creation_controls
    from cubeplex.services.conversation_execution import ConversationExecutionService

    actor = stage_actor
    cid = actor.conversation_id
    scope = creation_usage.Scope(cid, actor.run_id, "agent", "attempt")
    async with authorized(actor) as row:
        key = row.key
        creation_store.patch(
            row,
            admission_id=actor.admission_id,
            active_runs=["other"] if first == "mismatch" else [actor.run_id],
        )

    if first in ("reserved", "charged"):
        call = await creation_usage.begin_call(scope)
        assert call
        if first == "charged":
            assert await creation_usage._persist(
                scope,
                "finish",
                call_id=call.call_id,
                event_id="event",
                provider="test",
                model_id="local",
                input_tokens=100,
                output_tokens=20,
                cache_read_tokens=12,
                cache_write_tokens=0,
                result="success",
                ended_at=datetime.now(UTC).isoformat(),
            )

    async with session_factory.begin() as session:
        user = await session.get(User, actor.user_id)
        assert user
        ctx = RequestContext(user, actor.org_id, actor.workspace_id, Role.MEMBER)
        service = ConversationExecutionService(
            session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
        )
        now = datetime.now(UTC)
        stopped = await service.close_generation(
            conversation_id=cid, actor_user_id=user.id, execution_generation=0, now=now
        )
        assert stopped.cleanup_pending
        assert await creation_store.record_stop(
            session, ctx, cid, key=key, generation=0, pending=True, now=now
        )
    async with session_factory() as session:
        await creation_controls.refresh_controls(session, ctx, cid)
        assert (await creation_controls.refresh_usage(session, ctx, key)).state == "stopping"

    async with session_factory.begin() as session:
        service = ConversationExecutionService(
            session, org_id=ctx.org_id, workspace_id=ctx.workspace_id
        )
        assert await service.record_run_terminal_outcome(
            admission_id=actor.admission_id,
            attempt_id=actor.start_token,
            status="cancelled",
            now=datetime.now(UTC),
        )
        assert await service.record_run_finished(
            admission_id=actor.admission_id,
            attempt_id=actor.start_token,
            worker_started=True,
            now=datetime.now(UTC),
        )

    async with session_factory() as session:
        await creation_controls.refresh_controls(session, ctx, cid)
        row = await creation_store.lookup(session, ctx, key)
        assert row.state == "cancelled"
        # Reproduce the pre-fix receipt before restarting into a fresh session.
        creation_usage.seal_usage(
            row,
            expected_count=row.data.get("dispatch_count", 0),
            coverage_confirmed=first == "charged",
        )
        old = creations._status(row)
        await session.commit()

    async def read() -> dict[str, object]:
        async with session_factory() as session:
            if first == "usage":
                return await creations.creation_usage(key, session, ctx)
            status = await creations.creation_status(key, session, ctx)
            return dict(status["usage"])

    async def late_dispatch() -> None:
        with pytest.raises(RuntimeError, match="creation dispatch closed"):
            await creation_usage.begin_call(scope)

    results, _ = await asyncio.wait_for(
        asyncio.gather(asyncio.gather(read(), read(), read()), late_dispatch()), 15
    )
    assert all(result == results[0] for result in results)
    async with session_factory() as session:
        status = await creations.creation_status(key, session, ctx)
        page = await creations.creation_usage(key, session, ctx)
        previous = await creations.creation_usage(key, session, ctx, revision=1)
        persisted = await creation_store.lookup(session, ctx, key)
        active = persisted.data["active_runs"]
    assert previous["complete"] is False
    if first == "mismatch":
        assert active == ["other"]
    elif first == "reserved":
        assert active == [actor.run_id]
    else:
        assert active == []
    if first == "charged":
        assert page["complete"] and page["count"] == 1
        assert status["usage"] == old["usage"]
        assert status == {**old, "revision": old["revision"] + 1}
        return
    if first == "reserved":
        assert page["count"] == 1 and page["complete"] is False
        assert status["cancel"]["usage_sequence"] == 1
        return
    assert status["usage"]["complete"] is True and page["complete"] is True
    assert page["revision"] == 2 and page["watermark"] == page["count"] == 0
    assert page["items"] == [] and page["totals_by_model"] == {}
    assert status == {**old, "usage": status["usage"], "revision": old["revision"] + 1}


@pytest.mark.parametrize("pause_first", [True, False])
async def test_review_pause_and_deadline_serialize(
    stage_actor: delivery.DeliveryActor,
    pause_first: bool,
) -> None:
    from datetime import timedelta
    from types import SimpleNamespace

    from fastapi import HTTPException

    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_controls import pause_storyboard_review
    from cubeplex.services.storyboard_runtime import Scene, Script, decide, open_review

    actor = stage_actor
    ctx = SimpleNamespace(
        org_id=actor.org_id, workspace_id=actor.workspace_id, user=SimpleNamespace(id=actor.user_id)
    )
    async with authorized(actor) as row:
        creation_store.patch(row, intent={**row.data["intent"], "storyboard_review": True})
        answer = open_review(
            row,
            actor.run_id,
            Script(scenes=[Scene(title="Opening", duration=3, voiceover="One")]),
            {"sha256": "f" * 64},
        )
        deadline = datetime.fromisoformat(row.data["pending_hitl"][0]["auto_resume_at"])
        key = row.key
    acquired = asyncio.Event()
    attempted = asyncio.Event()

    async def contender(pause: bool) -> bool:
        try:
            async with async_session_maker.begin() as session:
                if pause == pause_first:
                    await creation_store.lookup(session, ctx, key, lock=True)
                    acquired.set()
                    await attempted.wait()
                else:
                    await acquired.wait()
                    attempted.set()
                if pause:
                    await pause_storyboard_review(
                        session,
                        ctx,
                        key,
                        question_id=answer.question_id,
                        run_id=actor.run_id,
                        now=deadline - timedelta(milliseconds=1),
                    )
                else:
                    locked = await creation_store.lookup(session, ctx, key, lock=True)
                    decide(locked, answer, automatic=True, now=deadline)
                return True
        except HTTPException as exc:
            assert exc.status_code == 409
            return False

    winners = await asyncio.wait_for(asyncio.gather(contender(True), contender(False)), 10)
    assert winners == [pause_first, not pause_first]
    async with async_session_maker.begin() as session:
        current = await creation_store.lookup(session, ctx, key, lock=True)
        if pause_first:
            assert current.state == "waiting_input" and current.data["pending_hitl"][0]["paused"]
            decide(current, answer, now=deadline + timedelta(hours=1))
        assert current.state == "running"
        assert len(current.data["answers"]) == 1
        assert current.data["answers"][answer.question_id]["automatic"] is not pause_first


@pytest.mark.parametrize("use_plan", [True, False])
async def test_review_worker_continues_without_status_reader(
    stage_actor: delivery.DeliveryActor,
    monkeypatch: pytest.MonkeyPatch,
    use_plan: bool,
) -> None:
    from unittest.mock import AsyncMock, MagicMock

    from cubeplex.services import creation_project as project
    from cubeplex.services import creation_stage as stage
    from cubeplex.services import storyboard_runtime as runtime
    from cubeplex.services.creation_controls import build_storyboard_quick_review_card

    class Store:
        data: dict[str, bytes] = {}

        async def upload_file(self, key: str, data: bytes) -> None:
            self.data[key] = data

        async def download_file(self, key: str) -> tuple[bytes, None]:
            return self.data[key], None

    monkeypatch.setattr(project, "get_objectstore_client", Store)
    monkeypatch.setattr(
        runtime,
        "build_storyboard_quick_review_card",
        lambda **kw: build_storyboard_quick_review_card(**kw, ttl_seconds=1),
    )
    script = runtime.Script(scenes=[runtime.Scene(title="Opening", duration=8, voiceover="One")])
    raw = '{"width":1920,"height":1080,"duration_ms":8000}'
    controller = stage.Controller(stage_actor, MagicMock(), first=True)
    async with authorized(stage_actor) as row:
        intent = {**row.data["intent"], "storyboard_review": True, "ratio": "16:9"}
        creation_store.patch(row, intent=intent)
        if use_plan:
            controller.binding = {
                "first": True,
                "review_plan": True,
                "scope": limits._scope(row),
                "intent": stage._digest(intent),
            }
            creation_store.patch(row, controlled_stage=controller.binding, skill={"loaded": True})
            monkeypatch.setattr(
                controller,
                "run",
                AsyncMock(return_value=(0, {"status": "ok", "script": script.model_dump()})),
            )
    tools = await runtime.production_tools(stage_actor, controller)
    assert [t.name for t in tools] == ["review_storyboard"]
    submission = runtime.FirstReview(plan=raw) if use_plan else script
    result = await asyncio.wait_for(tools[0].execute("call", submission), 6)
    assert not result.is_error
    async with authorized(stage_actor) as row:
        assert len(row.data["answers"]) == 1
        assert row.data["progress"]["stage_key"] == "voice_subtitles"
        assert await runtime.read_script(row) == script.payload()
        if use_plan:
            assert stage._approved_plan(row, None) == raw
            with pytest.raises(ValueError, match="approved plan"):
                stage._approved_plan(row, raw.replace("8000", "9000"))
        else:
            assert "reviewed_plan" not in row.data


async def test_review_denial_closes_execution_once(
    stage_actor: delivery.DeliveryActor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from cubeplex.api.routes.v1.creations import creation_answer_review
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services import execution_signals
    from cubeplex.services.storyboard_runtime import Scene, Script, open_review

    signal = AsyncMock()
    monkeypatch.setattr(execution_signals, "signal_stopped_runs", signal)
    actor = stage_actor
    ctx = SimpleNamespace(
        org_id=actor.org_id, workspace_id=actor.workspace_id, user=SimpleNamespace(id=actor.user_id)
    )
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(run_manager=object())))
    async with authorized(actor) as row:
        creation_store.patch(row, intent={**row.data["intent"], "storyboard_review": True})
        answer = open_review(
            row,
            actor.run_id,
            Script(scenes=[Scene(title="Opening", duration=3, voiceover="One")]),
            {"sha256": "f" * 64},
        )
        key = row.key
    deny = answer.model_copy(update={"decision": "deny"})
    for _ in range(2):
        async with async_session_maker() as session:
            result = await creation_answer_review(key, deny, request, session, ctx)
            assert result["decision"] == "deny"
    signal.assert_awaited_once()
    async with async_session_maker() as session:
        row = await creation_store.lookup(session, ctx, key)
        assert row.state in {"stopping", "cancelled"}
        assert not row.data["pending_hitl"] and not row.data["approved_script"]
        assert row.data["cancel"]["usage_sequence"] == 0


async def test_delegated_search_reserved_once_across_workers(
    stage_actor: delivery.DeliveryActor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json

    import httpx

    from cubeplex.services import creation_search as search

    actor = stage_actor
    scope = {"task_id": "sv2_" + "1" * 32, "tenant_id": "t", "user_id": "u"}
    monkeypatch.setenv("STUDIO_SEARCH_URL", "https://example.org/api/websearch/")
    monkeypatch.setenv(
        "STUDIO_SEARCH_ACTOR", f"{actor.org_id}/{actor.workspace_id}/{actor.user_id}"
    )
    monkeypatch.setenv("STUDIO_SEARCH_TOKEN", "fixture")
    async with authorized(actor) as row:
        creation_store.patch(
            row, intent={**row.data["intent"], "storyboard_review": True, "search_scope": scope}
        )
    dispatched = []

    async def respond(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        assert body["params"] == {
            "name": "search_tool",
            "arguments": {"search_list": ["public fact"], "num": 10},
        }
        assert request.headers["X-Studio-Task-Id"] == scope["task_id"]
        assert request.headers["X-Studio-Attempt-Id"] == actor.admission_id
        assert request.headers["X-Studio-Call-Id"] == body["id"]
        dispatched.append(body["id"])
        if len(dispatched) == 2:
            raise httpx.ReadTimeout("interrupted")
        return httpx.Response(
            200,
            json={
                "id": body["id"],
                "jsonrpc": "2.0",
                "result": {
                    "content": [{"type": "text", "text": "fact"}],
                    "_meta": {
                        search.META: {
                            "tool_name": "search_tool",
                            "tier": "standard",
                            "source": "search_quick",
                            "call_event_id": "ct_evt_" + body["id"],
                            "units": 3,
                            "latency_ms": 10,
                            "billed_externally": False,
                        }
                    },
                },
            },
        )

    client = httpx.AsyncClient
    monkeypatch.setattr(
        search.httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(respond), **kw),
    )
    results = await asyncio.gather(
        *(search.dispatch(actor, "same", "public fact") for _ in range(4))
    )
    assert len(dispatched) == 1 and results.count(search.FALLBACK) == 3
    for _ in range(2):
        assert await search.dispatch(actor, "timeout", "public fact") == search.FALLBACK
    assert len(dispatched) == 2
    async with authorized(actor) as row:
        items = creation_usage.Ledger(row).snapshot()["items"]
        assert len(items) == 1 and items[0]["units"] == 3
        assert row.data["dispatch_count"] == 1
        assert row.data["search_attempts"][dispatched[1]]["state"] == "unavailable"
        assert row.data["search_attempts"][dispatched[1]]["degraded"] is True
        assert items[0]["attempt_id"] == actor.admission_id


@pytest.mark.parametrize("controlled", [True, False])
async def test_visual_revision_reviews_the_selected_script(
    stage_actor: delivery.DeliveryActor, monkeypatch: pytest.MonkeyPatch, controlled: bool
) -> None:
    from cubeplex.services import creation_project as project
    from cubeplex.services import storyboard_runtime as runtime
    from cubeplex.services.creation_controls import build_storyboard_quick_review_card

    class Store:
        data: dict[str, bytes] = {}

        async def upload_file(self, key: str, data: bytes) -> None:
            self.data[key] = data

        async def download_file(self, key: str) -> tuple[bytes, None]:
            return self.data[key], None

    monkeypatch.setattr(project, "get_objectstore_client", Store)
    monkeypatch.setattr(
        runtime,
        "build_storyboard_quick_review_card",
        lambda **kw: build_storyboard_quick_review_card(**kw, ttl_seconds=1),
    )
    original = runtime.Script(
        scenes=[
            runtime.Scene(title="First", duration=5, voiceover="One", core_numbers=[0]),
            runtime.Scene(title="Second", duration=3, voiceover="Two"),
        ]
    ).payload()
    version = "snap-" + "a" * 64
    archive = "b" * 32
    async with authorized(stage_actor) as row:
        digest = await project._put(project._prefix(row) + archive + "/", original)
        creation_store.patch(
            row,
            intent={**row.data["intent"], "storyboard_review": True, "base_snapshot_id": version},
        )
        creation_store.patch(
            row,
            project={
                "base_snapshot_id": version,
                "binding": project._binding(row),
                "scope_id": project.project_scope(row),
                "base_script": {"sha256": digest, "size": len(original), "archive": archive},
            },
            controlled_stage={
                "color": "#FF7826" if controlled else None,
                "scope": limits._scope(row),
            },
        )
    (review,) = await runtime.production_tools(stage_actor)
    args = review.parameters.model_validate(
        {
            "scenes": [{"title": "Rewritten", "duration": 8, "voiceover": "Changed"}]
            if controlled
            else []
        }
    )
    (original_key,) = Store.data
    Store.data[original_key] = b"corrupt"
    assert (await review.execute("corrupt", args)).is_error
    async with authorized(stage_actor) as row:
        assert row.state == "running" and not row.data.get("script_pin")
    Store.data[original_key] = original
    result = await asyncio.wait_for(review.execute("first", args), 6)
    assert not result.is_error
    async with authorized(stage_actor) as row:
        assert await runtime.read_script(row) == original
        assert row.data["approved_script"]["archive"] != archive
        assert len(row.data["answers"]) == 1
    assert not (await review.execute("replay", args)).is_error
