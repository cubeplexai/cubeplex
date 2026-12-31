"""The approved numbers on a controlled chart must survive preparation."""

import hashlib
import json
from unittest.mock import AsyncMock

import pytest

from cubeplex.services import creation_stage as stage
from cubeplex.services import storyboard_runtime as review
from cubeplex.services.creation_skill import MAIN
from tests.unit.test_creation_rejections import first_controller


@pytest.mark.parametrize(
    ("numbers", "ok", "changed"),
    [
        ([888, 999], False, False),
        (["10.0", "20"], False, False),
        (["10.00kg"], False, False),
        (["10.00", "20"], True, False),
        (["10.00台"], True, False),
        ([10, 20], True, False),
        ([20], True, False),
        ([0], True, False),
        ([], True, False),
        ([20], False, True),
    ],
)
async def test_chart_numbers_match_approved_script(monkeypatch, numbers, ok, changed):
    row, ctrl, run, _ = await first_controller(
        monkeypatch,
        intent={
            "storyboard_review": True,
            "ratio": "16:9",
            "duration_seconds": 8.0,
            "required_roles": ["main"],
            "skill": MAIN,
        },
    )
    run.assert_awaited_once_with("probe")
    run.reset_mock()
    script = review.Script(
        scenes=[review.Scene(title="销量", duration=8, core_numbers=numbers, voiceover="本季销量")]
    )
    data = script.payload()
    pin = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data), "archive": "a" * 32}
    review.decide(row, review.open_review(row, "root", script, pin))

    async def read_script(snapshot):
        if changed:
            new_pin = dict(pin, archive="b" * 32)
            row.data.update(script_pin=new_pin, approved_script=new_pin)
        return data

    monkeypatch.setattr(review, "read_script", read_script)
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    monkeypatch.setattr(ctrl, "images", AsyncMock(return_value=[]))
    run.return_value = (
        0,
        {"stage": "prepare", "status": "ok", "review": "take-" + "a" * 20, "images": ["frames"]},
    )
    plan = json.dumps(
        {
            "title": "销量",
            "labels": ["甲", "乙", "丙"],
            "unit": "台",
            "source": "本次测试",
            "display": ["10.00", "20", "0"],
            "width": 1920,
            "height": 1080,
            "duration_ms": 8000,
            "hold_ms": 1000,
        }
    )
    result = await ctrl.tool().execute("start", stage.Request(stage="prepare", plan=plan))
    assert bool(result.is_error) is not ok
    if ok:
        run.assert_awaited_once_with("prepare", "--plan", plan)
    else:
        run.assert_not_awaited()


@pytest.mark.parametrize("failure", ["invalid", "mixed", "bypass", "changed", "stale", None])
async def test_only_verified_plan_reaches_review_and_prepare(monkeypatch, failure):
    from cubeplex.services import creation_project as project

    row, ctrl, run, _ = await first_controller(
        monkeypatch,
        review_plan=True,
        intent={
            "storyboard_review": True,
            "ratio": "16:9",
            "duration_seconds": 8,
            "required_roles": ["main"],
            "skill": MAIN,
        },
    )
    assert ctrl.binding["review_plan"]
    run.reset_mock()
    plan = json.dumps(
        {
            "width": 1920,
            "height": 1080,
            "duration_ms": 8000,
            "labels": ["A", "B"],
            "display": ["10.00", "20"],
            "unit": "kg",
            "source": "receipt",
        }
    )
    scene = review.Scene(
        title="Weight",
        duration=8,
        core_numbers=["10.00", "20"],
        voiceover="A 10.00 kg\nB 20 kg\nreceipt",
    )
    script = review.Script(scenes=[scene])
    run.return_value = (
        (2, {"status": "error"})
        if failure == "invalid"
        else (0, {"status": "ok", "script": script.model_dump()})
    )
    archive = AsyncMock(return_value=hashlib.sha256(script.payload()).hexdigest())
    monkeypatch.setattr(project, "_prefix", lambda row: "root/")
    monkeypatch.setattr(project, "_put", archive)

    async def approve(actor, answer, signal):
        assert row.data["pending_hitl"][0]["storyboard"]["scenes"][0]["title"] == scene.title
        review.decide(row, answer)
        return True

    monkeypatch.setattr(review, "wait_for_review", approve)
    tool = review.tool(ctrl.actor, controller=ctrl)
    params = {"plan": plan} if failure != "bypass" else {}
    if failure in ("mixed", "bypass"):
        params["scenes"] = [scene]
    result = await tool.execute("card", tool.parameters(**params))
    if failure in ("invalid", "mixed", "bypass"):
        assert result.is_error and not row.data.get("pending_hitl")
        archive.assert_not_awaited()
        return
    assert not result.is_error
    run.assert_awaited_once_with("preview", "--plan", plan)
    assert archive.await_args.args[1] == script.payload()
    run.reset_mock()
    run.return_value = (
        0,
        {"stage": "prepare", "status": "ok", "review": "take-" + "a" * 20, "images": ["frames"]},
    )
    monkeypatch.setattr(ctrl, "source", AsyncMock(return_value="a" * 64))
    monkeypatch.setattr(ctrl, "images", AsyncMock(return_value=[]))
    if failure == "stale":
        row.data["reviewed_plan"]["raw"] = plan.replace("kg", "oz")
    changed = plan.replace("receipt", "other") if failure == "changed" else None
    result = await ctrl.tool().execute("start", stage.Request(stage="prepare", plan=changed))
    if failure:
        assert result.is_error
        run.assert_not_awaited()
    else:
        assert not result.is_error
        run.assert_awaited_once_with("prepare", "--plan", plan)
