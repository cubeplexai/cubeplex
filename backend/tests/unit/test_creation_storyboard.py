"""Unit tests for CubePlex creation progress and storyboard review."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from cubeplex.services.creation_controls import (
    STORYBOARD_REVIEW_KIND,
    build_storyboard_quick_review_card,
    pause_storyboard_review,
    should_auto_resume_storyboard_review,
)
from cubeplex.services.storyboard_progress import (
    STAGE_KEYS,
    current_progress,
    persist_script_data,
    record_stage_progress,
)


def _fake_row(state: str = "waiting_input", data: dict | None = None):
    return SimpleNamespace(
        key="k1",
        state=state,
        revision=1,
        data=dict(data or {}),
    )


def test_four_stage_progress_and_script_data_persistence(tmp_path: Path) -> None:
    row = _fake_row(state="running")
    p1 = record_stage_progress(row, stage_key="script_data", status="completed", detail="ok")
    assert p1["stage_key"] == "script_data"
    assert [s["stage_key"] for s in p1["stages"]] == list(STAGE_KEYS)

    p2 = record_stage_progress(row, stage_key="storyboard_charts", status="running")
    assert p2["stage_key"] == "storyboard_charts"
    assert p2["stages"][0]["status"] == "completed"
    assert p2["stages"][1]["status"] == "running"
    assert current_progress(row)["stage_key"] == "storyboard_charts"

    saved = persist_script_data(
        tmp_path,
        {
            "title": "Q3 财报速览",
            "supplemental_facts": [
                {
                    "metric": "最新收盘价",
                    "value": "123.45",
                    "as_of_date": "2026-12-30",
                    "source_url": "https://example.com/quote",
                }
            ],
        },
    )
    loaded = json.loads(saved.read_text(encoding="utf-8"))
    assert loaded["supplemental_facts"][0]["badge"] == "[制作时补查]"
    assert loaded["supplemental_facts"][0]["as_of_date"] == "2026-12-30"


def test_storyboard_quick_review_30s_auto_resume_window() -> None:
    t0 = datetime(2026, 12, 30, 12, 0, 0, tzinfo=UTC)
    card = build_storyboard_quick_review_card(
        question_id="q_1",
        run_id="run_1",
        scenes=[{"scene": 1, "title": "开场"}],
        now=t0,
    )
    assert card["kind"] == STORYBOARD_REVIEW_KIND
    assert card["paused"] is False
    row = _fake_row(state="waiting_input", data={"pending_hitl": [card]})

    assert should_auto_resume_storyboard_review(row, now=t0 + timedelta(seconds=29)) is None
    expired = should_auto_resume_storyboard_review(row, now=t0 + timedelta(seconds=30))
    assert expired is not None and expired["question_id"] == "q_1"


@pytest.mark.asyncio
async def test_pause_storyboard_review_success_and_409_already_rendering(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    t0 = datetime(2026, 12, 30, 12, 0, 0, tzinfo=UTC)
    card = build_storyboard_quick_review_card(question_id="q_1", run_id="run_1", scenes=[], now=t0)
    row = _fake_row(state="waiting_input", data={"pending_hitl": [card]})

    row.conversation_id = "conversation"
    ctx = SimpleNamespace(org_id="org", workspace_id="workspace", user=SimpleNamespace(id="owner"))

    async def get_by_id(conversation_id):
        assert conversation_id == row.conversation_id
        return row

    class _FakeSession:
        def __init__(self):
            self.commits = 0

        async def scalar(self, statement):
            assert "FOR UPDATE" in str(statement)
            return row

        async def commit(self):
            self.commits += 1

    monkeypatch.setattr(
        "cubeplex.services.creation_store.conversations",
        lambda session, context: SimpleNamespace(get_by_id=get_by_id),
    )
    session = _FakeSession()

    for q, run, elapsed in [("stale", "run_1", 10), ("q_1", "stale", 10), ("q_1", "run_1", 30)]:
        with pytest.raises(HTTPException) as error:
            await pause_storyboard_review(
                session,
                ctx,
                "k1",
                question_id=q,
                run_id=run,
                now=t0 + timedelta(seconds=elapsed),
            )
        assert error.value.status_code == 409
        assert not session.commits
        assert not row.data["pending_hitl"][0]["paused"]
    res = await pause_storyboard_review(
        session,
        ctx,
        "k1",
        question_id="q_1",
        run_id="run_1",
        now=t0 + timedelta(seconds=10),
    )
    assert res == {"paused": True, "question_id": "q_1", "run_id": "run_1"}
    assert row.data["pending_hitl"][0]["paused"] is True
    assert row.data["pending_hitl"][0]["auto_resume_at"] is None
    assert session.commits == 1

    # Once rendering started (state="running"), pause-review must return 409 ALREADY_RENDERING.
    row.state = "running"
    with pytest.raises(HTTPException) as exc_info:
        await pause_storyboard_review(
            session,
            ctx,
            "k1",
            question_id="q_1",
            run_id="run_1",
            now=t0 + timedelta(seconds=12),
        )
    assert exc_info.value.status_code == 409
    assert exc_info.value.detail["code"] == "ALREADY_RENDERING"


def test_review_binds_the_exact_script_and_run() -> None:
    import re

    scenes = [{"title": "第一幕", "voiceover": "数值为零"}]
    card = build_storyboard_quick_review_card(question_id="q", run_id="r", scenes=scenes)
    assert re.fullmatch("[a-f0-9]{64}", card["answer_revision"])
    assert card["storyboard"]["scenes"] == scenes
    assert "数值为零" in card["prompt"]
    other = build_storyboard_quick_review_card(question_id="q", run_id="r2", scenes=scenes)
    assert card["answer_revision"] != other["answer_revision"]


def _script():
    from cubeplex.services.storyboard_runtime import Script

    return Script.model_validate(
        {
            "scenes": [
                {
                    "title": "Opening",
                    "duration": 2.5,
                    "core_numbers": [0],
                    "voiceover": "A",
                    "source": "supplemental",
                }
            ],
            "supplemental_facts": [
                {
                    "metric": "m",
                    "value": 0,
                    "as_of_date": "2026-02-01",
                    "source_url": "https://example.org/source",
                }
            ],
        }
    )


def _review():
    from cubeplex.services.storyboard_runtime import open_review

    row = _fake_row("running", {"intent": {"storyboard_review": True}})
    answer = open_review(row, "run", _script(), {"sha256": "a" * 64})
    return row, answer


@pytest.mark.parametrize("field", ["question_id", "answer_revision", "run_id"])
def test_review_rejects_stale_identities(field: str) -> None:
    from cubeplex.services.storyboard_runtime import decide, require_review

    row, answer = _review()
    with pytest.raises(HTTPException):
        decide(row, answer.model_copy(update={field: "wrong"}))
    with pytest.raises(ValueError):
        require_review(row)
    assert row.state == "waiting_input"


def test_exact_deadline_has_one_winner() -> None:
    from cubeplex.services.storyboard_runtime import decide, rendering

    row, answer = _review()
    deadline = datetime.fromisoformat(row.data["pending_hitl"][0]["auto_resume_at"])
    with pytest.raises(HTTPException):
        decide(row, answer, now=deadline)
    with pytest.raises(HTTPException):
        decide(row, answer, automatic=True, now=deadline - timedelta(microseconds=1))
    receipt = decide(row, answer, automatic=True, now=deadline)
    rev = row.revision
    assert decide(row, answer) == receipt
    assert row.revision == rev
    with pytest.raises(HTTPException):
        decide(row, answer.model_copy(update={"decision": "deny"}))
    rendering(row)
    assert [s["status"] for s in current_progress(row)["stages"]] == ["completed"] * 3 + ["running"]


def test_paused_review_never_expires() -> None:
    from cubeplex.services.storyboard_runtime import decide, require_review

    row, answer = _review()
    row.data["pending_hitl"][0]["paused"] = True
    later = datetime.now(UTC) + timedelta(days=1)
    with pytest.raises(HTTPException):
        decide(row, answer, automatic=True, now=later)
    decide(row, answer.model_copy(update={"decision": "deny"}), now=later)
    with pytest.raises(ValueError):
        require_review(row)


@pytest.mark.asyncio
async def test_script_round_trip_and_corrupt_archive(monkeypatch: pytest.MonkeyPatch) -> None:
    from cubeplex.services import creation_project as project
    from cubeplex.services.storyboard_runtime import decide, read_script, script_receipt

    objects = {}

    class Store:
        async def upload_file(self, key, data):
            objects[key] = data

        async def download_file(self, key):
            return objects[key], None

    monkeypatch.setattr(project, "get_objectstore_client", Store)
    row, answer = _review()
    row.org_id, row.workspace_id, row.user_id, row.conversation_id, row.id = "o", "w", "u", "c", "i"
    data = _script().payload()
    digest = await project._put(project._prefix(row) + "a/", data)
    row.data["script_pin"] = {"sha256": digest, "archive": "a", "size": len(data)}
    decide(row, answer)
    assert json.loads(await read_script(row))["supplemental_facts"][0]["value"] == 0
    pin = (await script_receipt(row, "snap", "d"))["script_data"]
    assert (pin["snapshot_id"], pin["delivery_id"], pin["sha256"]) == ("snap", "d", digest)
    objects[next(iter(objects))] = b"changed"
    with pytest.raises(project.ProjectError):
        await read_script(row)


def test_search_is_opt_in_deduplicated_and_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    from cubeplex.services.creation_search import Receipt, finish, reserve
    from cubeplex.services.creation_usage import Ledger, seal_usage

    row = _fake_row(
        "running",
        {"intent": {"storyboard_review": True, "search_scope": {"task_id": "sv2_" + "a" * 32}}},
    )
    row.org_id, row.workspace_id, row.user_id, row.root_run_id, row.id = "o", "w", "u", "r", "i"
    monkeypatch.setenv("STUDIO_SEARCH_ACTOR", "o/w/another")
    monkeypatch.setenv("STUDIO_SEARCH_URL", "https://example.org/api/cubemcp/")
    monkeypatch.setenv("STUDIO_SEARCH_TOKEN", "fixture")
    assert reserve(row, "r", "1", "query", attempt_id="admission") is None
    monkeypatch.setenv("STUDIO_SEARCH_ACTOR", "o/w/u")
    assert reserve(row, "r", "1", "query", attempt_id="admission") is None
    monkeypatch.setenv("STUDIO_SEARCH_URL", "https://example.org/api/websearch/")
    for i in range(5):
        key = reserve(row, "r", str(i), "query", attempt_id="admission")
        assert key and reserve(row, "r", str(i), "other", attempt_id="admission") is None
        receipt = Receipt(
            source="search_quick",
            tool_name="search_tool",
            tier="standard",
            call_event_id=f"e{i}",
            units=i,
            latency_ms=5,
            billed_externally=False,
        )
        finish(row, key, receipt, state="received")
        finish(row, key, receipt, state="received")
    with pytest.raises(HTTPException) as limited:
        reserve(row, "r", "6", "query", attempt_id="admission")
    assert limited.value.status_code == 429
    assert limited.value.detail["code"] == "QUICK_SEARCH_QUOTA_EXCEEDED"
    row.state = "delivered"
    seal_usage(row, expected_count=5, coverage_confirmed=True)
    page = Ledger(row).snapshot()
    assert page["complete"] and row.data["dispatch_count"] == 5
    assert [i["units"] for i in page["items"]] == list(range(5))
    assert all(i["call_event_id"] == i["event_id"] and not i["input_tokens"] for i in page["items"])


@pytest.mark.parametrize(
    "field,value",
    [
        ("units", -1),
        ("units", True),
        ("billed_externally", True),
        ("tool_name", "research"),
        ("call_event_id", ""),
    ],
)
def test_reject_invalid_receipt(field: str, value: object) -> None:
    from cubeplex.services.creation_search import Receipt

    with pytest.raises(ValueError):
        Receipt.model_validate(
            {
                "source": "search_quick",
                "tool_name": "search_tool",
                "tier": "standard",
                "call_event_id": "evt",
                "units": 1,
                "latency_ms": 12,
                "billed_externally": False,
                field: value,
            }
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("wrong", [True, False])
async def test_sse_search_requires_the_reserved_event(
    monkeypatch: pytest.MonkeyPatch, wrong: bool
) -> None:
    import httpx

    from cubeplex.services import creation_search as search

    monkeypatch.setenv("STUDIO_SEARCH_TOKEN", "fixture")
    monkeypatch.setenv("STUDIO_SEARCH_URL", "https://example.org/api/websearch/")

    def respond(request: httpx.Request) -> httpx.Response:
        assert request.headers["x-cue-subject"] == request.headers["x-user-id"] == "u"
        assert request.headers["x-cue-tenant"] == request.headers["x-tenant-id"] == "t"
        event = {
            "id": "key",
            "jsonrpc": "2.0",
            "result": {
                "content": [],
                "_meta": {
                    search.META: {
                        "tool_name": "search_tool",
                        "tier": "standard",
                        "source": "search_quick",
                        "units": 0,
                        "latency_ms": 10,
                        "billed_externally": False,
                        "call_event_id": "ct_evt_other" if wrong else "ct_evt_key",
                    }
                },
            },
        }
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="event: message\ndata: " + json.dumps(event) + "\n\n",
        )

    client = httpx.AsyncClient
    monkeypatch.setattr(
        search.httpx,
        "AsyncClient",
        lambda **kw: client(transport=httpx.MockTransport(respond), **kw),
    )
    scope = {"task_id": "sv2_" + "a" * 32, "user_id": "u", "tenant_id": "t"}
    if wrong:
        with pytest.raises(ValueError, match="logical call"):
            await search.request(scope, "key", "public fact", attempt_id="admission")
    else:
        receipt, _ = await search.request(scope, "key", "public fact", attempt_id="admission")
        assert receipt.units == 0


def test_quick_review_scene_metadata_and_stage():
    row, _ = _review()
    card = row.data["pending_hitl"][0]
    assert card["scenes"][0]["duration"] == 2.5
    assert card["scenes"][0]["title"] == "Opening"
    assert "0" in card["scenes"][0]["summary"]
    assert current_progress(row)["stage_key"] == "storyboard_charts"


@pytest.mark.asyncio
async def test_quota_surfaces_as_degraded_tool_result(monkeypatch: pytest.MonkeyPatch) -> None:
    from unittest.mock import AsyncMock

    from cubeplex.services import creation_search as search

    monkeypatch.setattr(
        search, "dispatch", AsyncMock(side_effect=HTTPException(429, detail={"code": search.QUOTA}))
    )
    result = await search.tool(SimpleNamespace()).execute("call", search.Query(query="fact"))
    body = json.loads(result.content[0].text)
    assert not result.is_error and body["status"] == 429 and body["code"] == search.QUOTA
    assert body["degraded"] and body["results"] == []
