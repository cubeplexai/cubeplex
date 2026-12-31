"""One in-run storyboard barrier. Only the admitted worker continues production."""

from __future__ import annotations

import asyncio
import hashlib
import re
from collections.abc import Callable
from datetime import UTC, date, datetime
from typing import TYPE_CHECKING, Any, Literal
from uuid import uuid4

from cubeloop.agent.types import AgentTool, AgentToolResult
from cubeloop.providers.base import TextContent
from cubeloop.types import StructuredValue
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from cubeplex.models import Creation
from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_project as project
from cubeplex.services.creation_controls import (
    STORYBOARD_REVIEW_KIND,
    answer_digest,
    build_storyboard_quick_review_card,
    should_auto_resume_storyboard_review,
)
from cubeplex.services.creation_store import by_conversation, patch
from cubeplex.services.storyboard_progress import record_stage_progress

if TYPE_CHECKING:
    from cubeplex.services.creation_stage import Controller

MAX_BYTES = 65536


class _Strict(BaseModel):
    model_config = ConfigDict(
        extra="forbid", strict=True, str_strip_whitespace=True, allow_inf_nan=False
    )


class Scene(_Strict):
    title: str = Field(min_length=1, max_length=200)
    duration: float = Field(gt=0, le=3600, description="Estimated scene length in seconds")
    core_numbers: list[str | int | float] = Field(default_factory=list, max_length=10)

    voiceover: str = Field(min_length=1, max_length=2000)
    source: Literal["report", "supplemental"] = "report"


class Fact(_Strict):
    metric: str = Field(min_length=1, max_length=200)
    value: str | int | float
    as_of_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    source_url: str = Field(pattern=r"^https?://[^/\s?#@]+(?:[/?#]\S*)?$", max_length=2048)

    @field_validator("as_of_date")
    @classmethod
    def valid_date(cls, v: str) -> str:
        date.fromisoformat(v)
        return v

    @field_validator("value")
    @classmethod
    def valid_value(cls, v: str | int | float) -> str | int | float:
        if isinstance(v, str) and not 1 <= len(v) <= 500:
            raise ValueError("Missing or oversized value")
        return v


class Script(_Strict):
    scenes: list[Scene] = Field(min_length=1, max_length=40)
    supplemental_facts: list[Fact] = Field(default_factory=list, max_length=30)

    @model_validator(mode="after")
    def check_sources(self) -> Script:
        if any(s.source == "supplemental" for s in self.scenes) != bool(self.supplemental_facts):
            raise ValueError(
                "Supplemental scenes and their dated sources must be submitted together"
            )
        return self

    def payload(self) -> bytes:
        data = self.model_dump_json(exclude_none=True).encode()
        if len(data) > MAX_BYTES:
            raise ValueError("Script too large")
        return data


class FirstReview(Script):
    """An opted-in first stage compiles the review directly from the production plan."""

    scenes: list[Scene] = Field(default_factory=list, max_length=40)
    plan: str | None = Field(default=None, min_length=2, max_length=16384)


class RevisionReview(Script):
    """An empty scene list is only a request to reuse the selected version's exact script."""

    scenes: list[Scene] = Field(
        max_length=40,
        description=(
            "For visual-only changes pass [] to keep the selected script. "
            "Otherwise supply all revised scenes."
        ),
    )


class Answer(_Strict):
    question_id: str = Field(min_length=1, max_length=160)
    run_id: str = Field(min_length=1, max_length=160)
    answer_revision: str = Field(pattern=r"^[a-f0-9]{64}$")
    decision: Literal["approve", "deny"]


def decide(
    row: Creation, answer: Answer, *, automatic: bool = False, now: datetime | None = None
) -> dict[str, Any]:
    """Caller holds the row lock. The deadline wins ties, even before the worker wakes."""
    at = now or datetime.now(UTC)
    receipts = row.data.get("answers", {})
    qid = answer.question_id
    identity = answer.model_dump()
    conflict = HTTPException(409, detail={"code": "ALREADY_RENDERING"})
    if qid in receipts:
        previous = receipts[qid]
        if all(previous.get(k) == v for k, v in identity.items()):
            return dict(previous)
        raise conflict
    cards = row.data.get("pending_hitl", [])
    if row.state != "waiting_input" or len(cards) != 1:
        raise conflict
    card = cards[0]
    if (
        card.get("kind") != STORYBOARD_REVIEW_KIND
        or any(card.get(k) != identity[k] for k in ("question_id", "run_id", "answer_revision"))
        or automatic != bool(should_auto_resume_storyboard_review(row, now=at))
        or (automatic and answer.decision != "approve")
    ):
        raise conflict
    receipt = dict(
        identity,
        digest=answer_digest(STORYBOARD_REVIEW_KIND, identity),
        automatic=automatic,
        answered_at=at.isoformat(),
    )
    row.state = "running"
    approved = answer.decision == "approve"
    patch(
        row,
        pending_hitl=[],
        answers={**receipts, qid: receipt},
        approved_script=row.data["script_pin"] if approved else None,
    )
    if approved:
        record_stage_progress(row, stage_key="storyboard_charts", status="completed")
        record_stage_progress(row, stage_key="voice_subtitles")
    else:
        patch(row, review_denied=True)
        record_stage_progress(row, stage_key="storyboard_charts", status="failed")
    return receipt


def require_review(row: Creation) -> None:
    if row.data.get("intent", {}).get("storyboard_review") and (
        not row.data.get("approved_script")
        or row.data.get("script_pin") != row.data["approved_script"]
    ):
        raise ValueError("Submit review_storyboard before production")


def rendering(row: Creation) -> None:
    require_review(row)
    if row.data.get("progress", {}).get("stage_key") == "voice_subtitles":
        record_stage_progress(row, stage_key="voice_subtitles", status="completed")
        record_stage_progress(row, stage_key="render_verify")


def open_review(row: Creation, run_id: str, script: Script, pin: dict[str, Any]) -> Answer:
    if (
        not row.data.get("intent", {}).get("storyboard_review")
        or row.state != "running"
        or row.data.get("review_denied")
        or row.data.get("pending_hitl")
        or row.data.get("approved_script")
        or row.data.get("delivery_candidate")
    ):
        raise ValueError("Review unavailable")
    scenes = script.model_dump(exclude_none=True)["scenes"]
    for scene in scenes:
        if scene["core_numbers"]:
            numbers = ", ".join(str(n) for n in scene["core_numbers"])
            scene["summary"] = f"{scene['voiceover']} ({numbers})"
    card = build_storyboard_quick_review_card(
        question_id="review_" + uuid4().hex,
        run_id=run_id,
        scenes=scenes,
        script_digest=pin["sha256"],
    )
    if script.supplemental_facts:
        card["storyboard"]["supplemental_facts"] = script.model_dump()["supplemental_facts"]
        card["prompt"] += "\n" + "\n".join(
            f"{fact.metric}: {fact.value} ({fact.as_of_date})" for fact in script.supplemental_facts
        )
    row.state = "waiting_input"
    patch(row, pending_hitl=[card], script_pin=pin)
    record_stage_progress(row, stage_key="script_data", status="completed")
    record_stage_progress(row, stage_key="storyboard_charts")
    return Answer(
        question_id=card["question_id"],
        run_id=run_id,
        answer_revision=card["answer_revision"],
        decision="approve",
    )


async def wait_for_review(
    actor: delivery.DeliveryActor, answer: Answer, signal: asyncio.Event | None
) -> bool:
    from cubeplex.db.engine import async_session_maker

    while True:
        if signal and signal.is_set():
            raise asyncio.CancelledError
        async with async_session_maker.begin() as session:
            row = await by_conversation(session, actor.conversation_id)
            if not row or not actor.owns(row) or row.state not in {"running", "waiting_input"}:
                raise ValueError("Review stopped")
            receipt = row.data.get("answers", {}).get(answer.question_id)
            if receipt:
                await delivery._authorized(session, actor, lock=True)
                return bool(receipt["decision"] == "approve")
            cards = row.data.get("pending_hitl", [])
            if len(cards) != 1 or cards[0].get("question_id") != answer.question_id:
                raise ValueError("Review no longer active")
            if should_auto_resume_storyboard_review(row):
                # Re-check after acquiring the lock. A pause or answer can
                # win between the read and this transaction.
                try:
                    current = await delivery._authorized(
                        session, actor, lock=True, review_id=answer.question_id
                    )
                except ValueError:
                    # The explicit decision may have committed ahead of us.
                    latest = await by_conversation(session, actor.conversation_id, lock=True)
                    if not latest or answer.question_id not in latest.data.get("answers", {}):
                        raise
                else:
                    if should_auto_resume_storyboard_review(current):
                        decide(current, answer, automatic=True)
                continue
        # Back off while paused without keeping a transaction or a connection.
        delay = 3 if cards[0].get("paused") else 1
        if signal is None:
            await asyncio.sleep(delay)
        else:
            try:
                await asyncio.wait_for(signal.wait(), timeout=delay)
            except TimeoutError:
                continue


def _base_script(row: Creation, script: Script) -> dict[str, Any] | None:
    """Only use the pin restored from the selected, owner-checked project manifest."""
    from cubeplex.services import creation_rejections as limits

    meta = row.data.get("project") or {}
    stage = row.data.get("controlled_stage") or {}
    if "base_script" not in meta:
        if not script.scenes:
            raise ValueError("Missing original script")
        return None
    if script.scenes and not stage.get("color"):
        return None
    if project.creation_mode(row) != "revise" or (
        stage.get("color") and stage.get("scope") != limits._scope(row)
    ):
        raise ValueError("Invalid revision binding")
    pin = meta["base_script"]
    if (
        not isinstance(pin, dict)
        or not isinstance(pin.get("archive"), str)
        or not re.fullmatch("[0-9a-f]{32}", pin["archive"])
        or not isinstance(pin.get("sha256"), str)
        or not re.fullmatch("[0-9a-f]{64}", pin["sha256"])
        or type(pin.get("size")) is not int
        or not 0 < pin["size"] <= MAX_BYTES
    ):
        raise ValueError("Invalid original script")
    return pin


async def review(
    actor: delivery.DeliveryActor,
    script: Script,
    signal: asyncio.Event | None,
    *,
    controller: Controller | None = None,
) -> bool:
    from cubeplex.db.engine import async_session_maker

    if signal and signal.is_set():
        raise asyncio.CancelledError
    async with async_session_maker() as session:
        row = await delivery._authorized(session, actor)
        pin = row.data.get("approved_script")
        prefix = project._prefix(row)
    plan = script.plan if isinstance(script, FirstReview) else None
    controlled = (row.data.get("controlled_stage") or {}).get("review_plan") is True
    if controlled:
        if not controller or not plan or script.scenes or script.supplemental_facts:
            raise ValueError("Submit only the plan")
        # The verified package compiles the preview without starting production.
        # No database lease is held while the package runs.
        script = Script.model_validate(await controller.preview(plan, row))
        if signal and signal.is_set():
            raise asyncio.CancelledError
    elif plan is not None:
        raise ValueError("Unexpected plan")
    elif isinstance(script, FirstReview):
        script = Script(scenes=script.scenes, supplemental_facts=script.supplemental_facts)
    base = _base_script(row, script)
    if base is not None:
        data = await project._read(prefix + base["archive"] + "/", base["sha256"])
        if len(data) != base["size"]:
            raise ValueError("Original script size mismatch")
        selected = Script.model_validate_json(data)
    else:
        selected = script
        data = selected.payload()
    if pin:
        if pin["sha256"] != hashlib.sha256(data).hexdigest():
            raise ValueError("Cannot replace approved script")
        return True
    archive = uuid4().hex
    digest = await project._put(prefix + archive + "/", data)
    async with async_session_maker.begin() as session:
        row = await delivery._authorized(session, actor, lock=True)
        if (row.data.get("controlled_stage") or {}).get("review_plan") is True:
            if not controller or not plan:
                raise ValueError("Review binding changed")
            controller.check(row)
        elif plan is not None:
            raise ValueError("Review binding changed")
        if base != _base_script(row, script):
            raise ValueError("Selected script changed during review")
        answer = open_review(
            row, actor.run_id, selected, {"archive": archive, "sha256": digest, "size": len(data)}
        )
        if plan is not None:
            from cubeplex.services.creation_stage import _digest

            patch(
                row, reviewed_plan={"raw": plan, "digest": _digest([row.data["script_pin"], plan])}
            )
    return await wait_for_review(actor, answer, signal)


async def read_script(row: Creation) -> bytes:
    require_review(row)
    pin = row.data["approved_script"]
    data = await project._read(project._prefix(row) + pin["archive"] + "/", pin["sha256"])
    if len(data) != pin["size"] or len(data) > MAX_BYTES:
        raise ValueError("Script size mismatch")
    return data


async def script_receipt(row: Creation, snapshot_id: str, delivery_id: str) -> dict[str, Any]:
    if not row.data.get("intent", {}).get("storyboard_review"):
        return {}
    data = await read_script(row)
    return {
        "script_data": {
            "snapshot_id": snapshot_id,
            "delivery_id": delivery_id,
            "name": "script_data.json",
            "role": "script_data",
            "mime_type": "application/json",
            "sha256": hashlib.sha256(data).hexdigest(),
            "size": len(data),
        }
    }


def tool(
    actor: delivery.DeliveryActor, *, can_reuse: bool = False, controller: Controller | None = None
) -> AgentTool[Script]:
    async def execute(
        tool_call_id: str,
        args: Script,
        *,
        signal: asyncio.Event | None = None,
        on_update: Callable[[StructuredValue], None] | None = None,
    ) -> AgentToolResult:
        try:
            approved = await review(actor, args, signal, controller=controller)
        except ValueError:
            return AgentToolResult(
                content=[TextContent(text="Review unavailable. Do not render.")], is_error=True
            )
        message = "Approved. Continue production." if approved else "Rejected. Stop production."
        return AgentToolResult(content=[TextContent(text=message)])

    return AgentTool(
        name="review_storyboard",
        parameters=RevisionReview
        if can_reuse
        else FirstReview
        if controller and controller.first
        else Script,
        execute=execute,
        execution_mode="sequential",
        description=(
            "Required before production. Submit all scenes and dated supplemental facts, or just plan when required by the skill. "
            "Wait for server approval. The server archives the exact approved script_data.json."
        ),
    )


async def production_tools(
    actor: delivery.DeliveryActor, controller: Controller | None = None
) -> list[AgentTool[Any]]:
    from cubeplex.db.engine import async_session_maker

    async with async_session_maker() as session:
        row = await by_conversation(session, actor.conversation_id)
        if (
            not row
            or not actor.owns(row)
            or not row.data.get("intent", {}).get("storyboard_review")
        ):
            return []
        tools: list[AgentTool[Any]] = [
            tool(
                actor,
                controller=controller,
                can_reuse="base_script" in (row.data.get("project") or {}),
            )
        ]
        if row.data["intent"].get("search_scope"):
            from cubeplex.services import creation_search

            if creation_search.enabled(row):
                tools.append(creation_search.tool(actor))
        return tools
