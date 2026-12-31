"""Generation-bounded rejection tests; no network, store or chat data."""

import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock

import pytest

from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_rejections as limits
from cubeplex.services import creation_skill as skill
from cubeplex.services import creation_store as store
from cubeplex.services import creation_usage as usage


def fixture():
    return NS(
        id="task",
        key="key",
        generation=4,
        root_run_id="root",
        state="running",
        org_id="o",
        conversation_id="conv",
        workspace_id="ws",
        user_id="u",
        revision=1,
        data={
            "intent": {"required_roles": ["main"], "skill": skill.MAIN},
            "skill": {"loaded": True},
        },
    )


def add(row, n, reason="brief_mismatch"):
    return limits.reject(row, limits.observe(row, "root", str(n)), reason)


def stop(row):
    for n in range(3):
        assert add(row, n)


def test_g13_roundtrip():
    row = fixture()
    for n, c in enumerate(
        ["brief_mismatch", "project_guest_check_failed", "brief_mismatch", "brief_mismatch"]
    ):
        assert not limits.exhausted(row)
        assert add(row, n, c)
        row.data = json.loads(json.dumps(row.data))
    assert limits.exhausted(row)
    assert row.revision == 5 and row.state == "running" and not row.data.get("failure")
    with pytest.raises(limits.DeliveryLimitReached):
        add(row, 5)
    row.generation += 1
    assert not limits.exhausted(row)
    stop(row)
    row.root_run_id = "next"
    assert not limits.exhausted(row)


def test_total_rejection_and_duplicate():
    row = fixture()
    observed = limits.observe(row, "r", "same")
    assert limits.reject(row, observed, "artifact_pin")
    assert not limits.reject(row, observed, "artifact_pin")
    with pytest.raises(ValueError):
        limits.observe(row, "r", "same")
    for n in range(5):
        assert not limits.exhausted(row)
        assert add(row, n, f"reason-{n}")
    assert limits.exhausted(row)
    assert len(limits._events(row)) == 6


def test_new_success_fences_stale_rejection():
    row = fixture()
    before = limits.observe(row, "r", "call")
    row.data["delivery_candidate"] = {"id": "accepted"}
    assert not limits.reject(row, before, "brief_mismatch")
    assert row.revision == 1


@pytest.mark.parametrize(
    "message,code",
    [
        ("The creation brief differs from the original request. sample", "brief_mismatch"),
        (
            "Project preflight failed (project_guest_check_failed). sample",
            "project_guest_check_failed",
        ),
        ("sensitive", "delivery_invalid"),
    ],
)
def test_classification(message, code):
    assert limits.reason(ValueError(message)) == code


@pytest.mark.parametrize("stage", [False, True])
def test_skill_stops_before_next_turn(stage):
    row = fixture()
    ctx = NS(
        org_id="o",
        workspace_id="ws",
        conversation_id="conv",
        user_id="u",
        execution=NS(execution_generation=4),
    )
    assert skill._check_row(row, ctx)["loaded"]
    (close_stage if stage else stop)(row)
    with pytest.raises(limits.DeliveryLimitReached):
        skill._check_row(row, ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", [None, "completed", "execution_failed"])
async def test_wait_for_drain(monkeypatch, outcome):
    row = fixture()
    stop(row)
    execution = NS(outcome=lambda *a, **kw: outcome)
    monkeypatch.setattr(delivery, "_execution", AsyncMock(return_value=execution))
    assert await delivery._decision(None, row) == (None if outcome is None else limits.LIMIT_REASON)
    assert delivery.can_publish(row, row.revision)
    row.data["cancel"] = {"requested": True}
    assert not delivery.can_publish(row, row.revision)


def bind(monkeypatch, row):
    from importlib import import_module

    engine = import_module("cubeplex.db.engine")
    lock = asyncio.Lock()

    @asynccontextmanager
    async def begin():
        async with lock:
            yield NS(
                scalar=AsyncMock(return_value=NS(execution_closed_at=None, execution_generation=4))
            )

    @asynccontextmanager
    async def session():
        yield NS(begin=begin)

    session.begin = begin
    monkeypatch.setattr(engine, "async_session_maker", session)
    monkeypatch.setattr(store, "by_conversation", AsyncMock(return_value=row))


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", [False, True])
async def test_late_finish_kept_new_start_blocked(monkeypatch, stage):
    row = fixture()
    bind(monkeypatch, row)
    scope = usage.Scope("conv", "root", "agent", "attempt")
    assert await usage._persist(
        scope, "start", call_id="call1", started_at="2026-12-26T00:00:00+00:00"
    )
    (close_stage if stage else stop)(row)
    with pytest.raises(limits.DeliveryLimitReached):
        await usage.begin_call(scope)
    assert row.data["dispatch_count"] == 1
    assert await usage._persist(
        scope,
        "finish",
        call_id="call1",
        event_id="event",
        provider="p",
        model_id="m",
        input_tokens=100,
        output_tokens=20,
        cache_read_tokens=10,
        cache_write_tokens=0,
        result="success",
        ended_at="2026-12-26T00:00:01+00:00",
    )
    assert len(usage.Ledger(row).events) == 2
    row.state = "failed"
    usage.seal_usage(row, expected_count=1, coverage_confirmed=True)
    assert usage.Ledger(row).snapshot()["complete"]


@pytest.mark.asyncio
async def test_repeated_tool_actual_entry(monkeypatch):
    row = fixture()
    bind(monkeypatch, row)
    actor = delivery.DeliveryActor("conv", "o", "ws", "u", "root", "a", "token")
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    request = NS(require=lambda roles: None)
    rejected = AsyncMock(
        side_effect=ValueError("The creation brief differs from the original request. untrusted")
    )
    monkeypatch.setattr(delivery, "_version_paths", rejected)
    tool = await delivery.delivery_tool(actor, None)
    for n in [1, 1, 2, 3]:
        result = await tool.execute(str(n), request)
        assert result.is_error
    assert result.content[0].text == limits.LIMIT_REASON
    assert "untrusted" not in json.dumps(row.data)
    assert rejected.await_count == 3
    with pytest.raises(limits.DeliveryLimitReached):
        await tool.execute("4", request)
    assert rejected.await_count == 3


@pytest.mark.asyncio
async def test_concurrent_rejections(monkeypatch):
    row = fixture()
    bind(monkeypatch, row)
    actor = delivery.DeliveryActor("conv", "o", "ws", "u", "root", "a", "token")
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    gate = asyncio.Barrier(6)

    async def reject(*a):
        await gate.wait()
        raise ValueError("The creation brief differs from the original request")

    monkeypatch.setattr(delivery, "_version_paths", reject)
    tool = await delivery.delivery_tool(actor, None)
    results = await asyncio.wait_for(
        asyncio.gather(*(tool.execute(str(i), NS(require=lambda roles: None)) for i in range(6))), 5
    )
    assert len(results) == 6 and len(limits._events(row)) == 3
    assert row.revision == 4


def test_unknown_failures_use_total_only():
    row = fixture()
    for n in range(6):
        assert not limits.exhausted(row)
        add(row, n, "delivery_invalid")
    assert limits.exhausted(row)


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", [False, True])
async def test_reconcile_respects_pending_then_fails_once(monkeypatch, stage):
    row = fixture()
    bind(monkeypatch, row)
    (close_stage if stage else stop)(row)
    original_revision = row.revision
    execution = NS(outcome=lambda *a, **kw: "execution_failed")
    monkeypatch.setattr(delivery, "_execution", AsyncMock(return_value=execution))
    monkeypatch.setattr(delivery, "_pending", AsyncMock(side_effect=[True, False]))
    monkeypatch.setattr(delivery, "_prepare", AsyncMock(side_effect=AssertionError("no artifact")))
    await delivery.reconcile_creation("conv")
    assert row.state == "running" and row.revision == original_revision
    await delivery.reconcile_creation("conv")
    await delivery.reconcile_creation("conv")
    assert row.state == "failed" and row.revision == original_revision + 1
    assert not row.data.get("delivery") and not row.data.get("cancel")
    assert row.data["failure"] == {
        "code": "stage_retry_exhausted" if stage else "delivery_retry_exhausted",
        "attribution": "platform",
        "retryable": False,
        "attempt_id": "root",
    }


@pytest.mark.asyncio
async def test_restart_after_exhausted_stage_drains_without_delivery_rejections(monkeypatch):
    row = fixture()
    row.data["stage_checks"] = {
        "scope": [row.id, row.root_run_id, row.generation],
        "step": 1,
        "digest": "d" * 64,
        "events": {limits.fingerprint("root", str(n)): "invalid_input" for n in range(3)},
    }
    row.data = json.loads(json.dumps(row.data))
    with pytest.raises(limits.DeliveryLimitReached, match="stage_retry_exhausted"):
        limits.require_open(row)
    execution = Mock(side_effect=[None, "execution_failed"])
    monkeypatch.setattr(delivery, "_execution", AsyncMock(return_value=NS(outcome=execution)))
    assert await delivery._decision(None, row) is None
    assert await delivery._decision(None, row) == "stage_retry_exhausted"
    assert "delivery_rejections" not in row.data
    row.generation += 1
    limits.require_open(row)


def stage_attempt(row, call, digest="a" * 64, step=1):
    return limits.observe_stage(row, step, digest, "root", call)


def close_stage(row):
    for i in range(3):
        attempt = stage_attempt(row, f"attempt-{i}")
        assert limits.finish_stage(row, attempt, attempt.digest, limits.StageResult.INVALID_INPUT)


def test_stage_counts_distinct_attempts_by_reason_and_stops_once():
    row = fixture()
    attempts = [stage_attempt(row, f"secret-call-{i}") for i in range(6)]
    error = limits.StageResult.INVALID_INPUT
    assert limits.finish_stage(row, attempts[0], attempts[0].digest, error)
    revision = row.revision
    assert not limits.finish_stage(row, attempts[0], attempts[0].digest, error)
    assert row.revision == revision
    with pytest.raises(ValueError):
        stage_attempt(row, "secret-call-0")
    assert limits.finish_stage(
        row, attempts[1], attempts[1].digest, limits.StageResult.INVALID_OUTPUT
    )
    assert limits.finish_stage(row, attempts[2], attempts[2].digest, error)
    assert not limits.exhausted(row)
    assert limits.finish_stage(row, attempts[3], attempts[3].digest, error)
    assert limits.limit_reason(row) == "stage_retry_exhausted"
    assert not limits.finish_stage(row, attempts[4], attempts[4].digest, error)
    assert not limits.finish_stage(row, attempts[5], attempts[5].digest, limits.StageResult.PASSED)
    assert "secret-call" not in json.dumps(row.data)
    with pytest.raises(limits.DeliveryLimitReached):
        stage_attempt(row, "new", "b" * 64)
    with pytest.raises(limits.DeliveryLimitReached):
        limits.observe(row, "root", "delivery")
    row.root_run_id = "next"
    assert not limits.exhausted(row)


def test_new_input_and_success_fence_stale_stage_callbacks():
    row = fixture()
    failure = limits.StageResult.INVALID_INPUT
    first = stage_attempt(row, "first")
    late = stage_attempt(row, "late")
    assert limits.finish_stage(row, first, first.digest, failure)
    assert not limits.finish_stage(row, late, "b" * 64, failure)
    correction = stage_attempt(row, "edit", "b" * 64)
    assert limits.finish_stage(row, correction, correction.digest, failure)
    retry = stage_attempt(row, "retry")
    assert not limits.finish_stage(row, late, late.digest, failure)
    assert limits.finish_stage(row, retry, retry.digest, failure)
    assert not limits.exhausted(row)
    success = stage_attempt(row, "success")
    pending = stage_attempt(row, "pending")
    assert limits.finish_stage(row, success, success.digest, limits.StageResult.PASSED)
    assert not limits.finish_stage(row, pending, pending.digest, failure)
    next_stage = stage_attempt(row, "new-stage", step=2)
    with pytest.raises(ValueError):
        stage_attempt(row, "old-stage")
    row.generation += 1
    assert not limits.finish_stage(row, next_stage, next_stage.digest, failure)


def test_stage_never_interprets_shell_results_or_model_text():
    row = fixture()
    check = stage_attempt(row, "call")
    revision = row.revision
    for unverified in (0, 1, 2, None, "invalid_input", "passed", "timeout", "running"):
        assert not limits.finish_stage(row, check, check.digest, unverified)
    assert row.revision == revision
    assert not limits.exhausted(row)
    with pytest.raises(ValueError):
        stage_attempt(row, "another", "untrusted text")
    with pytest.raises(ValueError):
        stage_attempt(row, "skip", step=2)
    assert row.revision == revision


@pytest.mark.parametrize("change", ["cancel", "terminal", "candidate", "other_skill"])
def test_stage_callback_checks_liveness_and_candidate(change):
    row = fixture()
    check = stage_attempt(row, "call")
    if change == "cancel":
        row.data["cancel"] = {"requested": True}
    elif change == "terminal":
        row.state = "delivered"
    elif change == "candidate":
        row.data["delivery_candidate"] = {"id": "new"}
    else:
        row.data["intent"]["skill"] = "other"
    assert not limits.finish_stage(row, check, check.digest, limits.StageResult.INVALID_INPUT)
    if change != "candidate":
        with pytest.raises(ValueError):
            stage_attempt(row, "new")


def test_stage_reservation_is_single_use_even_after_an_edit():
    row = fixture()
    first = stage_attempt(row, "once")
    with pytest.raises(ValueError):
        stage_attempt(row, "once")
    assert limits.finish_stage(row, first, first.digest, limits.StageResult.INVALID_INPUT)
    edit = stage_attempt(row, "edit", "b" * 64)
    row.data = json.loads(json.dumps(row.data))
    revision = row.revision
    with pytest.raises(ValueError):
        stage_attempt(row, "once")
    assert row.revision == revision
    assert limits.finish_stage(row, edit, edit.digest, limits.StageResult.PASSED)
    with pytest.raises(ValueError):
        stage_attempt(row, "edit", step=2)
    row.generation += 1
    assert stage_attempt(row, "once")


def test_new_candidate_cannot_reuse_a_prior_pass_or_reset_same_input_failures():
    row = fixture()
    row.data["delivery_candidate"] = {"id": "one"}
    first = stage_attempt(row, "check")
    assert limits.finish_stage(row, first, first.digest, limits.StageResult.PASSED)
    row.data["delivery_candidate"] = {"id": "two"}
    with pytest.raises(ValueError):
        stage_attempt(row, "advance", step=2)
    for n in range(3):
        row.data["delivery_candidate"] = {"id": f"candidate-{n}"}
        check = stage_attempt(row, f"call-{n}")
        assert limits.finish_stage(row, check, check.digest, limits.StageResult.INVALID_OUTPUT)
    assert limits.limit_reason(row) == "stage_retry_exhausted"


def test_stage_result_requires_the_original_reservation():
    from dataclasses import replace

    row = fixture()
    observed = stage_attempt(row, "call")
    forged = replace(observed, key=limits.fingerprint("root", "unissued"))
    assert not limits.finish_stage(row, forged, forged.digest, limits.StageResult.PASSED)
    assert limits.finish_stage(row, observed, observed.digest, limits.StageResult.INVALID_INPUT)


@pytest.mark.asyncio
async def test_connected_delivery_needs_real_callback(monkeypatch):

    row = fixture()
    bind(monkeypatch, row)
    row.data["controlled_stage"] = {"scope": limits._scope(row), "color": "#ABCDEF"}
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    with pytest.raises(ValueError, match="finish"):
        await delivery.declare_delivery(NS(run_id="root"), Mock(), Mock())
    assert not row.data.get("delivery_candidate")


@pytest.mark.asyncio
async def test_connected_replay_retry_cancel(monkeypatch):
    from cubeplex.services import creation_stage as stage

    row = fixture()
    bind(monkeypatch, row)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    actor = NS(run_id="root")
    runner = stage.Controller(actor, Mock())
    runner.binding = row.data["controlled_stage"] = {
        "scope": limits._scope(row),
        "color": "#ABCDEF",
    }
    fake = AsyncMock(
        return_value=(3, {"status": "error", "stage": "prepare", "reason": "stage_failed"})
    )
    monkeypatch.setattr(runner, "run", fake)
    fingerprint = AsyncMock(return_value="a" * 64)
    monkeypatch.setattr(runner, "source", fingerprint)
    tool = runner.tool()
    args = stage.Request(stage="prepare", color="#ABCDEF")
    assert (await tool.execute("1", args)).is_error
    assert (await tool.execute("1", args)).is_error
    assert fake.await_count == 1
    signal = asyncio.Event()
    signal.set()
    with pytest.raises(asyncio.CancelledError):
        await tool.execute("cancel", args, signal=signal)
    fingerprint.return_value = "b" * 64
    for cid in ["2", "3", "4"]:
        assert not limits.exhausted(row)
        assert (await tool.execute(cid, args)).is_error
    assert limits.exhausted(row)
    assert fake.await_count == 4


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["bad_schema", "save_artifact", "bad_color", "execute", "unknown"])
async def test_connected_precheck_is_bounded(monkeypatch, name):
    from cubeloop.providers.base import ToolCall

    from cubeplex.services import creation_stage as stage

    row = fixture()
    bind(monkeypatch, row)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    ctrl = stage.Controller(NS(run_id="root"), Mock())
    ctrl.binding = row.data["controlled_stage"] = {"scope": limits._scope(row), "color": "#ABCDEF"}
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    monkeypatch.setattr(ctrl, "run", AsyncMock(return_value=(4, {})))
    guard = skill.CreationSkillMiddleware(AsyncMock(return_value=[]))
    guard.controller = ctrl
    for cid in ("1", "1", "2", "3"):
        assert not limits.exhausted(row)
        if name == "bad_schema":
            call = ToolCall(name="run_creation_stage", arguments={"stage": "wrong"}, id=cid)
            await guard.after_model_response(NS(content=[call]), NS(tools=[ctrl.tool()]))
        elif name in ("save_artifact", "execute"):
            call = ToolCall(name=name, arguments={"path": "/workspace/projects/test/x"}, id=cid)
            with pytest.raises(ValueError):
                await guard.before_tool_call(NS(tool_call=call))
        else:
            out = await ctrl.tool().execute(
                cid,
                stage.Request(
                    stage="prepare", color="#FFFF00" if name == "bad_color" else "#ABCDEF"
                ),
            )
            assert out.is_error
    assert limits.limit_reason(row) == "stage_retry_exhausted"
    assert not row.data.get("delivery_candidate")
    assert not limits._checks(row).get("events")


@pytest.mark.asyncio
@pytest.mark.parametrize("color", [None, "#ABCDEF"])
async def test_connected_model_tool_visibility(color):
    from cubeplex.services import creation_stage as stage
    from cubeplex.tools.builtin.load_skill import LoadSkillOutput

    load = AsyncMock(
        return_value=[
            LoadSkillOutput(skill_name="skill", content="focus", version="1", loaded=True)
        ]
    )
    guard = skill.CreationSkillMiddleware(load)
    controller = stage.Controller(NS(run_id="root"), Mock())
    controller.binding = {"color": color}
    guard.controller = controller
    original = [
        controller.tool(),
        NS(name="execute"),
        NS(name="save_artifact"),
        NS(name="declare_creation_delivery"),
    ]
    for _ in range(2):
        ctx = NS(tools=original)
        await guard.transform_context([], ctx=ctx)
        names = [t.name for t in ctx.tools]
        assert ("run_creation_stage" in names) == bool(color)
        assert ("execute" in names) != bool(color)
        assert len(original) == 4
        assert "save_artifact" in names and "declare_creation_delivery" in names


@pytest.mark.asyncio
async def test_connected_replay_after_success_and_project_write(monkeypatch):
    from cubeplex.services import creation_stage as stage

    row = fixture()
    bind(monkeypatch, row)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    ctrl = stage.Controller(NS(run_id="root"), Mock())
    ctrl.binding = row.data["controlled_stage"] = {"scope": limits._scope(row), "color": "#ABCDEF"}
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    fake = AsyncMock(
        return_value=(
            0,
            {"status": "ok", "stage": "prepare", "review": "take-" + "a" * 20, "images": ["image"]},
        )
    )
    monkeypatch.setattr(ctrl, "run", fake)
    monkeypatch.setattr(ctrl, "images", AsyncMock(return_value=[]))
    args = stage.Request(stage="prepare", color="#ABCDEF")
    bad = stage.Request(stage="prepare", color="#FFFFFF")
    assert (await ctrl.tool().execute("bad", bad)).is_error
    assert (await ctrl.tool().execute("bad", args)).is_error
    assert fake.await_count == 0
    assert not (await ctrl.tool().execute("good", args)).is_error
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="b" * 64))
    assert (await ctrl.tool().execute("again", args)).is_error
    assert fake.await_count == 1
    assert ctrl.visible("ask_user")


async def first_controller(monkeypatch, *, eligible=True, review_plan=False, **overrides):
    import hashlib

    from cubeplex.services import creation_project as project
    from cubeplex.services import creation_stage as stage

    row = fixture()
    row.data.update(
        studio_request="chart",
        brief_skill_digest="pinned",
        attachment_ids=[],
        skill={"loaded": True, "digest": "pinned"},
    )
    row.data["intent"].update(ratio="16:9", duration_seconds=8.0)
    row.data.update(overrides)
    bind(monkeypatch, row)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    monkeypatch.setattr(project, "creation_mode", lambda _: "create")
    monkeypatch.setattr(project, "_binding", lambda _: "marker")
    files = {
        "/pkg/references/creation-first.json": b'{"schema_version":1,"script":"scripts/first.py"}',
        "/pkg/scripts/first.py": b"test",
        "/pkg/references/creation-first.md": b"short instructions",
    }
    guest = NS(download=AsyncMock(side_effect=lambda paths: [(p, files[p]) for p in paths]))
    digests = {p: hashlib.sha256(data).digest() for p, data in files.items()}
    ctrl = stage.Controller(NS(run_id="root"), guest, first=True)
    probe = AsyncMock(
        return_value=(
            0,
            {"stage": "probe", "status": "ok", "eligible": eligible, "review_plan": review_plan},
        )
    )
    monkeypatch.setattr(ctrl, "run", probe)
    await ctrl.bind("/pkg", digests)
    return row, ctrl, probe, digests


@pytest.mark.asyncio
async def test_first_bound_tool_and_compact_context(monkeypatch):
    from cubeplex.tools.builtin.load_skill import LoadSkillOutput

    row, ctrl, probe, _ = await first_controller(monkeypatch)
    probe.assert_awaited_once_with("probe")
    assert ctrl.active and ctrl.visible("run_creation_stage") and ctrl.visible("ask_user")
    assert not ctrl.visible("execute") and not ctrl.visible("read")
    with pytest.raises(ValueError, match="finish"):
        from cubeplex.services.creation_stage import require_finish

        require_finish(row)
    docs = [
        LoadSkillOutput(skill_name=name, content="long instructions", version="1", loaded=True)
        for name in ("main", "dep")
    ]
    guard = skill.CreationSkillMiddleware(AsyncMock(return_value=docs))
    guard.controller = ctrl
    ctx = NS(tools=[ctrl.tool(), NS(name="execute")])
    view = await guard.transform_context([], ctx=ctx)
    assert len(view) == 2 and "short instructions" in view[1].content[0].text
    assert "long instructions" not in view[1].content[0].text
    assert docs[0].content == "long instructions"
    assert [t.name for t in ctx.tools] == ["run_creation_stage"]


@pytest.mark.asyncio
@pytest.mark.parametrize("opts", [{"eligible": False}, {"attachment_ids": ["asset"]}])
async def test_first_ordinary_keeps_tools(monkeypatch, opts):
    _, ctrl, probe, _ = await first_controller(monkeypatch, **opts)
    assert not ctrl.active and not ctrl.visible("run_creation_stage") and ctrl.visible("execute")
    assert probe.await_count == int("attachment_ids" not in opts)


@pytest.mark.asyncio
async def test_first_order_review_and_delivery(monkeypatch):
    from cubeplex.services import creation_project as project
    from cubeplex.services import creation_stage as stage

    row, ctrl, run, _ = await first_controller(monkeypatch)
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    monkeypatch.setattr(ctrl, "images", AsyncMock(return_value=[]))
    inventory = {
        "first/file.mp4": [10, "a" * 64],
        "first/file.png": [20, "b" * 64],
        "first/file.srt": [30, "c" * 64],
    }
    monkeypatch.setattr(project, "_inventory", AsyncMock(return_value=inventory))
    plan = json.dumps({"width": 1920, "height": 1080, "duration_ms": 8000})
    review = "take-" + "a" * 20
    confirm = "b" * 20
    outputs = {"main": "file.mp4", "cover": "file.png", "subtitles": "file.srt"}
    checksums = {"main": "a" * 64, "cover": "b" * 64, "subtitles": "c" * 64}
    run.side_effect = [
        (0, {"stage": "prepare", "status": "ok", "review": review, "images": ["frames"]}),
        (0, {"stage": "render", "status": "ok", "confirm": confirm, "decoded": ["decoded"]}),
        (0, dict(stage="finish", status="ok", sha256=checksums, **outputs)),
    ]
    tool = ctrl.tool()
    assert not (await tool.execute("start", stage.Request(stage="prepare", plan=plan))).is_error
    run.assert_awaited_with("prepare", "--plan", plan)
    assert (await tool.execute("wrong", stage.Request(stage="render", review="c" * 20))).is_error
    assert not (await tool.execute("render", stage.Request(stage="render", review=review))).is_error
    assert not (
        await tool.execute("finish", stage.Request(stage="finish", review=confirm))
    ).is_error
    files = [{"role": r, "relative_path": n, "sha256": checksums[r]} for r, n in outputs.items()]
    stage.require_finish(row, files, inventory)
    with pytest.raises(ValueError, match="differ"):
        stage.require_finish(row, files[:-1], inventory)
    assert run.await_count == 4


@pytest.mark.asyncio
async def test_first_rejects_inconsistent_plan_and_blocked_tools(monkeypatch):
    from cubeplex.services import creation_stage as stage

    row, ctrl, run, _ = await first_controller(monkeypatch)
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    for cid, bad in enumerate(
        [
            {"width": 1080, "height": 1920, "duration_ms": 8000},
            {"width": 1920, "height": 1080, "duration_ms": 4000},
        ]
    ):
        result = await ctrl.tool().execute(
            str(cid), stage.Request(stage="prepare", plan=json.dumps(bad))
        )
        assert result.is_error
    run.assert_awaited_once_with("probe")
    for cid in ("deny0", "deny1", "deny2"):
        with pytest.raises(ValueError):
            await ctrl.before(NS(name="execute", id=cid))
    assert limits.limit_reason(row) == "stage_retry_exhausted"


@pytest.mark.asyncio
async def test_first_different_invalid_plans_are_bounded(monkeypatch):
    from cubeplex.services import creation_stage as stage

    row, ctrl, run, _ = await first_controller(monkeypatch)
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    run.return_value = (2, {"stage": "prepare", "status": "error", "reason": "invalid_input"})
    for i in range(limits.TOTAL):
        plan = json.dumps({"width": 1920, "height": 1080, "duration_ms": 8000, "hold_ms": 1000 + i})
        assert (
            await ctrl.tool().execute(str(i), stage.Request(stage="prepare", plan=plan))
        ).is_error
    assert limits.limit_reason(row) == "stage_retry_exhausted"
