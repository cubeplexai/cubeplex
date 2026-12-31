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
