"""Synthetic stage boundary errors. No real projects, model calls or tokens."""

import asyncio
import json
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock

import pytest

from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_rejections as limits
from cubeplex.services import creation_stage as stage
from tests.unit.test_creation_rejections import bind, first_controller, fixture

COLOR = "#ABCDEF"
PRIVATE = "private-command-text"


def revision(monkeypatch):
    row = fixture()
    bind(monkeypatch, row)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    ctrl = stage.Controller(NS(run_id="root"), Mock())
    ctrl.binding = row.data["controlled_stage"] = {"scope": limits._scope(row), "color": COLOR}
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    monkeypatch.setattr(
        ctrl,
        "run",
        AsyncMock(
            return_value=(0, {"stage": "prepare", "status": "ok", "review": "take-" + "a" * 20})
        ),
    )
    monkeypatch.setattr(ctrl, "images", AsyncMock(return_value=[]))
    return row, ctrl


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,category,hint,issued",
    [
        ("color", "prepare", "Use the requested color", False),
        ("plan", "prepare", "Unexpected creation plan", False),
        ("review", "review", "Review returned images before continuing", False),
        ("source", "project", "Stage unavailable", False),
        ("run", "execution", "Stage unavailable", True),
        ("images", "review", "Stage unavailable", True),
        ("check", "unknown", "Stage unavailable", False),
    ],
)
async def test_classify_without_raw_exceptions(monkeypatch, failure, category, hint, issued):
    row, ctrl = revision(monkeypatch)
    args = stage.Request(stage="prepare", color=COLOR)
    if failure == "color":
        args = stage.Request(stage="prepare", color="#000000")
    elif failure == "plan":
        args = stage.Request(stage="prepare", plan=PRIVATE)
    elif failure == "review":
        args = stage.Request(stage="render", review="take-" + "b" * 20)
    elif failure == "check":
        monkeypatch.setattr(ctrl, "check", Mock(side_effect=ValueError(PRIVATE)))
    else:
        getattr(ctrl, failure).side_effect = ValueError(PRIVATE)
    response = await ctrl.tool().execute("call", args)
    assert response.is_error
    assert response.content[0].text == hint
    assert bool(limits._checks(row).get("issued")) is issued
    assert limits.stage_faults(row) == {limits.fingerprint("root", "call"): "stage_execution"}
    assert row.data["stage_diagnostics"] == {category: 1}
    assert PRIVATE not in json.dumps(row.data)


@pytest.mark.asyncio
async def test_first_bad_plan_preserves_fixed_instruction(monkeypatch):
    row, ctrl, _, _ = await first_controller(monkeypatch)
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    result = await ctrl.tool().execute("bad", stage.Request(stage="prepare", plan=PRIVATE))
    assert (
        result.is_error
        and result.content[0].text == "Use a JSON plan matching the requested ratio and duration"
    )
    assert row.data["stage_diagnostics"] == {"prepare": 1}
    assert PRIVATE not in json.dumps(row.data)


@pytest.mark.asyncio
async def test_replay_then_correct_and_finish_prepare(monkeypatch):
    row, ctrl = revision(monkeypatch)
    tool = ctrl.tool()
    for _ in range(2):
        assert (await tool.execute("bad", stage.Request(stage="prepare", color="#000000"))).is_error
    assert not limits._checks(row)
    assert not (await tool.execute("good", stage.Request(stage="prepare", color=COLOR))).is_error
    assert limits._checks(row)["passed"]
    assert ctrl.run.await_count == 1
    assert row.data["stage_diagnostics"] == {"prepare": 1}
    assert not limits.exhausted(row)


@pytest.mark.asyncio
async def test_mixed_failures_keep_original_limit_and_generation(monkeypatch):
    row, ctrl = revision(monkeypatch)
    tool = ctrl.tool()
    for i, args in enumerate([stage.Request(stage="prepare"), stage.Request(stage="render")]):
        assert (await tool.execute(str(i), args)).is_error
        assert not limits.exhausted(row)
    ctrl.source.side_effect = TimeoutError(PRIVATE)
    assert (await tool.execute("3", stage.Request(stage="prepare", color=COLOR))).is_error
    assert row.data["stage_diagnostics"] == {"prepare": 1, "review": 1, "project": 1}
    assert limits.limit_reason(row) == "stage_retry_exhausted"
    assert list(limits.stage_faults(row).values()) == ["stage_execution"] * 3
    with pytest.raises(limits.DeliveryLimitReached):
        await tool.execute("4", stage.Request(stage="prepare"))
    row.generation += 1
    ctrl.binding = row.data["controlled_stage"] = {"scope": limits._scope(row), "color": COLOR}
    assert (await tool.execute("3", stage.Request(stage="prepare"))).is_error
    assert row.data["stage_diagnostics"] == {"project": 1}


@pytest.mark.asyncio
async def test_cancel_and_validator_rejection_not_counted(monkeypatch):
    row, ctrl = revision(monkeypatch)
    ctrl.run.return_value = (2, {"status": "error", "reason": "invalid_input", "stage": "prepare"})
    args = stage.Request(stage="prepare", color=COLOR)
    assert (await ctrl.tool().execute("invalid", args)).is_error
    assert limits._checks(row)["invalid_attempts"] == 1
    ctrl.run.side_effect = asyncio.CancelledError
    with pytest.raises(asyncio.CancelledError):
        await ctrl.tool().execute("cancel", args)
    assert not limits.stage_faults(row) and not row.data.get("stage_diagnostics")


@pytest.mark.asyncio
async def test_error_while_recording_is_still_raised_but_not_quoted(monkeypatch):
    row, ctrl = revision(monkeypatch)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(side_effect=ValueError(PRIVATE)))
    with pytest.raises(ValueError) as caught:
        await ctrl.tool().execute("blocked", stage.Request(stage="prepare", color=COLOR))
    assert str(caught.value) == "Stage unavailable"
    assert not limits.stage_faults(row) and not row.data.get("stage_diagnostics")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        ValueError("Use the requested color"),
        ValueError("Expected an empty initial project " + PRIVATE),
        RuntimeError(PRIVATE),
    ],
)
async def test_exception_text_cannot_reclassify_source_or_supply_hint(monkeypatch, exc):
    row, ctrl = revision(monkeypatch)
    ctrl.source.side_effect = exc
    result = await ctrl.tool().execute("failed", stage.Request(stage="prepare", color=COLOR))
    assert result.is_error and result.content[0].text == "Stage unavailable"
    assert row.data["stage_diagnostics"] == {"project": 1}


@pytest.mark.asyncio
async def test_unrelated_events_still_share_the_existing_total(monkeypatch):
    row, ctrl = revision(monkeypatch)
    for i, code in enumerate(["invalid_tool_request", "tool_out_of_order", "save_failed"] * 2):
        assert not limits.exhausted(row)
        await ctrl.fault(str(i), code)
    assert limits.limit_reason(row) == "stage_retry_exhausted" and not row.data.get(
        "stage_diagnostics"
    )
    assert len(limits.stage_faults(row)) == 6
