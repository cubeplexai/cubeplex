"""Bound, server-invoked creation stages. No shell transcripts or model verdicts."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from enum import Enum
from pathlib import PurePosixPath
from typing import Any, Literal

from cubeloop.agent.types import AgentTool, AgentToolResult
from cubeloop.providers.base import ImageContent, TextContent
from cubeloop.types import StructuredValue
from pydantic import BaseModel, ConfigDict, Field

from cubeplex.sandbox.base import Sandbox
from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_project as project
from cubeplex.services import creation_rejections as limits
from cubeplex.services.creation_store import patch

CONTRACT = "references/creation-stage.json"
FIRST_CONTRACT = "references/creation-first.json"
FIRST_GUIDE = "references/creation-first.md"
STEPS = ("prepare", "render", "finish")


class _Boundary(Enum):
    """Operation boundaries, not inferences from untrusted exception text."""

    PREPARE = (
        "prepare",
        "Use a JSON plan for prepare",
        "Use a JSON plan matching the requested ratio and duration",
        "Unexpected creation plan",
        "The chart and approved storyboard disagree. Stop production.",
        "Use the requested color",
        "Stage already passed",
        "Request already rejected",
        "invalid stage check",
        "stage check already issued",
        "unexpected stage",
        "stage already passed",
    )
    REVIEW = (
        "review",
        "Review returned images before continuing",
        "Invalid review token",
        "Missing review frames",
        "Wrong review frame",
    )
    PROJECT = (
        "project",
        "Expected an empty initial project",
        "Project changed during validation",
        "Missing verified outputs",
    )
    EXECUTION = (
        "execution",
        "Invalid validator response",
        "Invalid stage",
        "Invalid output",
        "Indeterminate validation",
    )
    UNKNOWN = (
        "unknown",
        "No active controlled creation",
        "Stale stage",
        "No live creation authority",
    )

    def __init__(self, key: str, *hints: str):
        self.key = key
        self.hints = hints

    def prompt(self, exc: Exception) -> str:
        if type(exc) is ValueError and len(exc.args) == 1 and type(exc.args[0]) is str:
            for hint in self.hints:
                if hint == exc.args[0]:
                    return hint
        return "Stage unavailable"


@dataclass
class _Attempt:
    # Per invocation, including while another call is waiting for the controller lock.
    boundary: _Boundary = _Boundary.UNKNOWN


class Request(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage: Literal["prepare", "render", "finish"]
    color: str | None = Field(default=None, pattern="^#[0-9a-fA-F]{6}$")
    plan: str | None = Field(default=None, min_length=2, max_length=16384)
    review: str | None = Field(default=None, pattern="^(take-)?[0-9a-f]{20}$")


_SCRIPT = """
import hashlib, json, pathlib, subprocess, sys
script, digest, marker, request, mode, *args=sys.argv[1:]
root=pathlib.Path('/workspace/projects')
if root.is_symlink() or (root/'.creation').read_text()!=marker:
    raise ValueError()
for path, expected in ((script,digest),('/workspace/.creation-request.txt',request)):
    p=pathlib.Path(path)
    if p.resolve()!=p or hashlib.sha256(p.read_bytes()).hexdigest()!=expected:
        raise ValueError()
if mode=='first' and args[0] in ('probe', 'preview'):
    cwd=root
else:
    if mode=='first' and args[0]=='prepare':
        (root/'first').mkdir(exist_ok=True)
    cwd,=[p for p in root.iterdir() if p.name!='.creation']
    if cwd.is_symlink() or not cwd.is_dir():
        raise ValueError()
    if mode=='first' and (cwd.name!='first' or (args[0]=='prepare' and any(cwd.iterdir()))):
        raise ValueError()
result=subprocess.run([sys.executable,'-I','-B',script,*args],cwd=cwd,
                      stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=420 if mode=='first' and args[0]=='render' else 305)
print(json.dumps([result.returncode,json.loads(result.stdout)]))
"""


_EMPTY = """
import pathlib, sys
root=pathlib.Path('/workspace/projects')
if root.is_symlink() or (root/'.creation').read_text()!=sys.argv[1]:
    raise ValueError()
for item in root.iterdir():
    if item.name!='.creation' and (
        item.name!='first' or item.is_symlink() or not item.is_dir() or any(item.iterdir())
    ):
        raise ValueError()
print('empty')
"""


def _first_supported(row: Any) -> bool:
    intent = row.data["intent"]
    duration = intent.get("duration_seconds")
    return (
        not row.data.get("attachment_ids")
        and intent.get("ratio") in ("16:9", "9:16", "1:1")
        and not intent.get("audio_required")
        and intent.get("loudness_lufs") is None
        and (duration is None or 4 <= duration <= 30)
    )


def _check_plan(raw: str, intent: dict[str, Any]) -> None:
    try:
        data = json.loads(raw)
        w, h, ms = (data[k] for k in ("width", "height", "duration_ms"))
        x, y = map(int, intent["ratio"].split(":"))
        duration = intent.get("duration_seconds")
        if (
            any(type(i) is not int for i in (w, h, ms))
            or w <= 0
            or h <= 0
            or w * y != h * x
            or (duration is not None and ms / 1000 != duration)
        ):
            raise ValueError
    except (KeyError, ValueError, TypeError, RecursionError) as exc:
        raise ValueError("Use a JSON plan matching the requested ratio and duration") from exc


def _check_reviewed_chart(raw: str, approved: bytes) -> None:
    """Validate the reviewed subset on a controlled first chart, before calling the renderer."""
    from cubeplex.services.storyboard_runtime import Script

    script = Script.model_validate_json(approved)
    numbers = [number for scene in script.scenes for number in scene.core_numbers]
    if not numbers:
        return

    error = "The chart and approved storyboard disagree. Stop production."
    plan = json.loads(raw)
    values, unit = plan.get("display"), plan.get("unit")
    if (
        not isinstance(values, list)
        or not values
        or not isinstance(unit, str)
        or not all(isinstance(v, str) and v for v in values)
    ):
        raise ValueError(error)
    try:
        numeric = {Decimal(v) for v in values}
        if not all(value.is_finite() for value in numeric):
            raise ValueError(error)
    except InvalidOperation as exc:
        raise ValueError(error) from exc
    for number in numbers:
        if isinstance(number, str):
            # An explicitly formatted display value must preserve the printed precision.
            text = number.strip()
            if text in values or (
                unit and text.endswith(unit) and text.removesuffix(unit).strip() in values
            ):
                continue
        elif Decimal(str(number)) in numeric:
            continue
        raise ValueError(error)


def _approved_plan(row: Any, requested: str | None) -> str:
    snapshot = row.data.get("reviewed_plan") or {}
    raw = snapshot.get("raw")
    if (
        not isinstance(raw, str)
        or (requested is not None and requested != raw)
        or snapshot.get("digest") != _digest([row.data["approved_script"], raw])
    ):
        raise ValueError("Use the approved plan")
    return raw


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def require_finish(
    row: Any, files: list[dict[str, Any]] | None = None, inventory: Any = None
) -> None:
    binding = row.data.get("controlled_stage")
    if not binding or not limits.controlled(binding):
        return
    state = limits._checks(row)
    if (
        binding["scope"] != limits._scope(row)
        or not state.get("passed")
        or state.get("step") != 3
        or not state.get("outputs")
    ):
        raise ValueError("Run controlled stages through finish before declaring")
    if files is not None and (
        state["outputs"] != {f["role"]: [f["relative_path"], f["sha256"]] for f in files}
        or state["project"] != _digest(inventory)
    ):
        raise ValueError("Saved files or project differ from controlled finish")


class Controller:
    def __init__(self, actor: delivery.DeliveryActor, sandbox: Sandbox, *, first: bool = False):
        self.first = first
        self.guide = ""
        self.actor = actor
        self.sandbox = sandbox
        self.binding: dict[str, Any] = {}
        self.ready = False
        self.lock = asyncio.Lock()

    @property
    def active(self) -> bool:
        return limits.controlled(self.binding)

    async def run(self, *args: str) -> tuple[int, dict[str, Any]]:
        b = self.binding
        out = await project._guest(
            self.sandbox,
            _SCRIPT,
            b["script"],
            b["digest"],
            b["marker"],
            b["request"],
            "first" if self.first else "revise",
            *args,
            timeout=440 if self.first and args[0] == "render" else 320,
        )
        code, result = json.loads(out)
        if type(code) is not int or not isinstance(result, dict) or result.get("stage") != args[0]:
            raise ValueError("Invalid validator response")
        return code, result

    async def source(self, *, empty: bool = False) -> str:
        if empty:
            marker = self.binding["marker"]
            if await project._guest(self.sandbox, _EMPTY, marker) != "empty":
                raise ValueError("Expected an empty initial project")
            return _digest(["empty", marker])
        return _digest(await project._inventory(self.sandbox, "projects", self.binding["marker"]))

    async def bind(self, root: str, digests: dict[str, bytes]) -> None:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services import creation_brief

        async with self.lock:
            if self.ready:
                return
            manifest = f"{root}/{FIRST_CONTRACT if self.first else CONTRACT}"
            if manifest not in digests:
                self.ready = True
                return
            [(name, raw)] = await self.sandbox.download([manifest])
            manifest_data = json.loads(raw)
            if (
                name != manifest
                or hashlib.sha256(raw).digest() != digests[name]
                or manifest_data
                != {
                    "schema_version": 1,
                    "script": "scripts/first.py" if self.first else "scripts/revise.py",
                }
            ):
                raise ValueError("Invalid creation stage contract")
            script = f"{root}/{manifest_data['script']}"
            async with async_session_maker() as session:
                row = await delivery._authorized(session, self.actor)
                theme = creation_brief.current(row)
                if not theme and "controlled_stage" not in row.data:
                    self.ready = True
                    return
                if not theme or project.creation_mode(row) != (
                    "create" if self.first else "revise"
                ):
                    raise ValueError("Missing creation binding")
                if self.first and not _first_supported(row):
                    if "controlled_stage" in row.data:
                        raise ValueError("Changed creation binding")
                    self.ready = True
                    return
                self.binding = {
                    "scope": limits._scope(row),
                    "script": script,
                    "digest": digests[script].hex(),
                    "marker": project._binding(row),
                    "request": hashlib.sha256(theme.encode()).hexdigest(),
                }
                saved = row.data.get("controlled_stage")
            if self.first:
                self.binding["intent"] = _digest(row.data["intent"])
                if saved is None:
                    code, result = await self.run("probe")
                    if (
                        code
                        or result.get("status") != "ok"
                        or type(result.get("eligible")) is not bool
                    ):
                        raise ValueError("Indeterminate first creation eligibility")
                    eligible = result["eligible"]
                    capabilities = result
                else:
                    eligible = saved["first"]
                    capabilities = saved
                self.binding["first"] = eligible
                if eligible and capabilities.get("review_plan") is True:
                    self.binding["review_plan"] = True
                if eligible:
                    guide = f"{root}/{FIRST_GUIDE}"
                    [(name, raw)] = await self.sandbox.download([guide])
                    if (
                        name != guide
                        or hashlib.sha256(raw).digest() != digests[guide]
                        or not raw.strip()
                    ):
                        raise ValueError("Missing verified creation instructions")
                    self.guide = raw.decode()
            elif saved is None:
                code, result = await self.run("probe")
                color = result.get("color")
                if (
                    code != 0
                    or result.get("status") != "ok"
                    or type(result.get("eligible")) is not bool
                    or (result["eligible"] and not re.fullmatch("#[0-9A-F]{6}", str(color)))
                    or (not result["eligible"] and color is not None)
                ):
                    raise ValueError("Indeterminate revision eligibility")
            else:
                color = saved["color"]
            if not self.first:
                self.binding["color"] = color
            async with async_session_maker.begin() as session:
                current = await delivery._authorized(session, self.actor, lock=True)
                limits.require_open(current)
                if (
                    limits._scope(current) != self.binding["scope"]
                    or current.data.get("skill") != row.data.get("skill")
                    or current.data.get("intent") != row.data.get("intent")
                    or current.data.get("attachment_ids") != row.data.get("attachment_ids")
                    or current.data.get("controlled_stage", self.binding) != self.binding
                ):
                    raise ValueError("Changed revision binding")
                if "controlled_stage" not in current.data:
                    patch(current, controlled_stage=self.binding)
            self.ready = True

    async def preview(self, raw: str, row: Any) -> dict[str, Any]:
        self.check(row)
        if not self.first or not self.binding.get("review_plan"):
            raise ValueError("Plan review unavailable")
        _check_plan(raw, row.data["intent"])
        code, result = await self.run("preview", "--plan", raw)
        if code or result.get("status") != "ok" or not isinstance(result.get("script"), dict):
            raise ValueError("Invalid review plan")
        return result["script"]

    async def images(self, paths: Any, prepare: bool) -> list[ImageContent]:
        from cubeplex.services.attachments import resize_to_long_edge

        if (
            not isinstance(paths, list)
            or not 1 <= len(paths) <= (32 if prepare else 9)
            or len(set(paths)) != len(paths)
            or not all(
                re.fullmatch(
                    r"/workspace/hf-review-[a-f0-9]{64}/(?:sheet-\d+\.jpg|decoded-\d+\.png)", p
                )
                for p in paths
            )
        ):
            raise ValueError("Missing review frames")
        frames = []
        for path in paths:
            [(name, data)] = await self.sandbox.download([path])
            if name != path:
                raise ValueError("Wrong review frame")
            jpeg = resize_to_long_edge(data, target=1280, jpeg_quality=88)
            frames.append(
                ImageContent(source=base64.b64encode(jpeg).decode(), media_type="image/jpeg")
            )
        return frames

    def check(self, row: Any) -> None:
        limits.require_open(row)
        if (
            not self.active
            or row.data.get("controlled_stage") != self.binding
            or (
                self.first
                and (
                    not _first_supported(row)
                    or _digest(row.data["intent"]) != self.binding["intent"]
                )
            )
            or self.binding["scope"] != limits._scope(row)
            or not row.data["skill"]["loaded"]
            or row.data.get("delivery_candidate")
        ):
            raise ValueError("No active controlled creation")

    async def fault(self, call_id: str, code: str, *, boundary: _Boundary | None = None) -> None:
        """Count routing and transport failures separately from validator outcomes."""
        from cubeplex.db.engine import async_session_maker

        if not self.active:
            return
        async with async_session_maker.begin() as session:
            row = await delivery._authorized(session, self.actor, lock=True)
            if (
                row.data.get("controlled_stage") != self.binding
                or limits.exhausted(row)
                or limits._scope(row) != self.binding["scope"]
                or row.data.get("delivery_candidate")
            ):
                return
            key = limits.fingerprint(self.actor.run_id, call_id)
            state = limits._checks(row)
            faults = limits.stage_faults(row)
            if key in faults or key in state.get("validated", state.get("events", {})):
                return
            # Only a new event under the current scope may update the histogram.
            # It never partitions the existing retry budget.
            saved = row.data.get("stage_diagnostics") if faults else None
            counts: dict[str, int] = {}
            if isinstance(saved, dict):
                for item in _Boundary:
                    name = item.key
                    value = saved.get(name)
                    if type(value) is int and 0 < value <= limits.TOTAL:
                        counts[name] = value
            if boundary is not None:
                name = boundary.key
                counts[name] = min(limits.TOTAL, counts.get(name, 0) + 1)
            patch(
                row,
                stage_diagnostics=counts,
                stage_faults={
                    "scope": limits._scope(row),
                    "events": {**faults, key: code},
                },
            )

    async def available(self, name: str) -> bool:
        from cubeplex.db.engine import async_session_maker

        if name in {"review_storyboard", "quick_search", "ask_user", "read_file", "view_images"}:
            return True
        async with async_session_maker() as session:
            row = await delivery._authorized(session, self.actor)
            return bool(row.data.get("approved_script"))

    def visible(self, name: str) -> bool:
        if not self.active:
            return name != "run_creation_stage"
        return (not self.first and name == "view_images") or name in (
            "review_storyboard",
            "quick_search",
            "run_creation_stage",
            "save_artifact",
            "declare_creation_delivery",
            "ask_user",
        )

    async def before(self, call: Any) -> None:
        from cubeplex.db.engine import async_session_maker

        if (not self.first and call.name == "view_images") or call.name in (
            "review_storyboard",
            "quick_search",
            "run_creation_stage",
            "declare_creation_delivery",
            "ask_user",
        ):
            return
        if call.name == "save_artifact" and not call.arguments.get("entry_file"):
            async with async_session_maker() as session:
                row = await delivery._authorized(session, self.actor)
                self.check(row)
                state = limits._checks(row)
                if (
                    state.get("step") == 3
                    and state.get("passed")
                    and call.arguments.get("path") in state.get("paths", [])
                ):
                    return
        await self.fault(call.id, "tool_out_of_order")
        raise ValueError("Use run_creation_stage and review the frames before saving final files")

    async def execute(
        self,
        call_id: str,
        args: Request,
        signal: asyncio.Event | None,
        *,
        attempt: _Attempt | None = None,
    ) -> AgentToolResult:
        from cubeplex.db.engine import async_session_maker

        attempt = attempt or _Attempt()

        if signal and signal.is_set():
            raise asyncio.CancelledError
        step = STEPS.index(args.stage) + 1
        from cubeplex.services.storyboard_runtime import read_script, rendering, require_review

        empty = self.first and step == 1
        async with async_session_maker() as session:
            initial = await delivery._authorized(session, self.actor)
            self.check(initial)
        reviewed = None
        plan = args.plan
        if empty and initial.data["intent"].get("storyboard_review"):
            # Do object I/O without a DB connection. Recheck the pin after taking the lock.
            require_review(initial)
            reviewed = dict(initial.data["approved_script"])
            attempt.boundary = _Boundary.PREPARE
            if self.binding.get("review_plan"):
                plan = _approved_plan(initial, plan)
            else:
                # Older skills do not support a preview. Check their numeric claims.
                approved = await read_script(initial)
                if not plan:
                    raise ValueError("Use a JSON plan for prepare")
                _check_plan(plan, initial.data["intent"])
                _check_reviewed_chart(plan, approved)
        attempt.boundary = _Boundary.PROJECT
        before = await self.source(empty=empty)
        attempt.boundary = _Boundary.UNKNOWN
        async with async_session_maker.begin() as session:
            row = await delivery._authorized(session, self.actor, lock=True)
            self.check(row)
            require_review(row)
            if empty and row.data["intent"].get("storyboard_review"):
                if reviewed is None or reviewed != row.data.get("approved_script"):
                    raise ValueError("Stale stage")
                if self.binding.get("review_plan"):
                    _approved_plan(row, plan)
            if step == 2:
                rendering(row)
            prev = limits._checks(row)
            attempt.boundary = _Boundary.PREPARE
            if limits.fingerprint(self.actor.run_id, call_id) in limits.stage_faults(row):
                raise ValueError("Request already rejected")
            if prev.get("passed") and step == prev.get("step"):
                raise ValueError("Stage already passed")
            if self.first and step == 1:
                if not plan or args.color is not None or args.review is not None:
                    raise ValueError("Use a JSON plan for prepare")
                _check_plan(plan, row.data["intent"])
                argv = [args.stage, "--plan", plan]
            elif args.plan is not None:
                raise ValueError("Unexpected creation plan")
            elif step == 1:
                if (
                    not args.color
                    or args.color.upper() != self.binding["color"]
                    or args.review is not None
                ):
                    raise ValueError("Use the requested color")
                argv = [args.stage, "--color", self.binding["color"]]
            else:
                attempt.boundary = _Boundary.REVIEW
                if args.color is not None or not args.review or args.review != prev.get("token"):
                    raise ValueError("Review returned images before continuing")
                argv = [args.stage, "--review", args.review]
            attempt.boundary = _Boundary.PREPARE
            digest = _digest([self.binding, argv, before])
            observed = limits.observe_stage(row, step, digest, self.actor.run_id, call_id)
            attempt.boundary = _Boundary.UNKNOWN
            if step > 1:
                patch(row, stage_checks={**limits._checks(row), "token": args.review})
        if signal and signal.is_set():
            raise asyncio.CancelledError
        attempt.boundary = _Boundary.EXECUTION
        code, result = await self.run(*argv)
        if signal and signal.is_set():
            raise asyncio.CancelledError
        if result.get("stage") != args.stage:
            raise ValueError("Invalid stage")
        fields: dict[str, Any] = {}
        frames: list[ImageContent] = []
        if code == 0 and result.get("status") == "ok":
            verdict = limits.StageResult.PASSED
            if step < 3:
                attempt.boundary = _Boundary.REVIEW
                token = result.get("review" if step == 1 else "confirm")
                if not re.fullmatch(("take-" if step == 1 else "") + "[0-9a-f]{20}", str(token)):
                    raise ValueError("Invalid review token")
                fields["token"] = token
                frames = await self.images(
                    result.get("images" if step == 1 else "decoded"), step == 1
                )
            else:
                outputs = {}
                for role in ("main", "cover", "subtitles"):
                    name = result[role]
                    checksum = result["sha256"][role]
                    if role == "subtitles" and name is None and checksum is None:
                        continue
                    if (
                        not name
                        or PurePosixPath(name).name != name
                        or not re.fullmatch("[0-9a-f]{64}", checksum)
                    ):
                        raise ValueError("Invalid output")
                    outputs[role] = [name, checksum]
                attempt.boundary = _Boundary.PROJECT
                inventory = await project._inventory(
                    self.sandbox, "projects", self.binding["marker"]
                )
                root = PurePosixPath(next(iter(inventory))).parts[0]
                if any(
                    inventory.get(root + "/" + name, [None, None])[1] != checksum
                    for name, checksum in outputs.values()
                ):
                    raise ValueError("Missing verified outputs")
                result["paths"] = [
                    f"/workspace/projects/{root}/{name}" for name, _ in outputs.values()
                ]
                fields.update(
                    outputs=outputs,
                    project=_digest(inventory),
                    paths=result["paths"],
                )
        elif result.get("status") == "error" and (
            (
                code == 2
                and result.get("reason") in ("source_changed", "invalid_input", "review_invalid")
            )
            or (code == 3 and result.get("reason") == "stage_failed")
        ):
            verdict = (
                limits.StageResult.INVALID_INPUT if code == 2 else limits.StageResult.INVALID_OUTPUT
            )
            attempt.boundary = _Boundary.PROJECT
            if await self.source(empty=empty) != before:
                raise ValueError("Project changed during validation")
        else:
            raise ValueError("Indeterminate validation")
        attempt.boundary = _Boundary.UNKNOWN
        async with async_session_maker.begin() as session:
            current = await delivery._authorized(session, self.actor, lock=True)
            self.check(current)
            if signal and signal.is_set():
                raise asyncio.CancelledError
            if not limits.finish_stage(current, observed, digest, verdict):
                raise ValueError("Stale stage")
            if fields:
                patch(current, stage_checks={**limits._checks(current), **fields})
            closed = limits.limit_reason(current)
        return AgentToolResult(
            content=[TextContent(text=closed or json.dumps(result)), *frames], is_error=code != 0
        )

    def tool(self) -> AgentTool[Request]:
        async def execute(
            tool_call_id: str,
            args: Request,
            *,
            signal: asyncio.Event | None = None,
            on_update: Callable[[StructuredValue], None] | None = None,
        ) -> AgentToolResult:
            attempt = _Attempt()
            try:
                async with self.lock:
                    return await self.execute(tool_call_id, args, signal, attempt=attempt)
            except limits.DeliveryLimitReached:
                raise
            except Exception as exc:
                if signal and signal.is_set():
                    raise asyncio.CancelledError from None
                try:
                    await self.fault(tool_call_id, "stage_execution", boundary=attempt.boundary)
                except ValueError as record_error:
                    # Keep failed authorization/recording fatal without echoing its payload.
                    raise ValueError(_Boundary.UNKNOWN.prompt(record_error)) from None
                return AgentToolResult(
                    content=[TextContent(text=attempt.boundary.prompt(exc))],
                    is_error=True,
                )

        return AgentTool(
            name="run_creation_stage",
            description=(
                (
                    "Call prepare with a JSON plan string unless already submitted for review. "
                    if self.first
                    else "Call prepare with requested color. "
                )
                + "Inspect all returned images before render with review. Inspect decoded frames before finish with confirm as review. Save each final file and declare."
            ),
            parameters=Request,
            execute=execute,
            execution_mode="sequential",
        )
