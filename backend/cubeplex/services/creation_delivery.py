"""Explicit final artifact pins and durable creation settlement."""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import math
import re
import shlex
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any, Literal, Self
from uuid import uuid4

from botocore.exceptions import ClientError
from cubeloop.agent.types import AgentTool, AgentToolResult
from cubeloop.providers.base import TextContent
from cubeloop.types import StructuredValue
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select
from sqlmodel import col

from cubeplex.models.background_task import BackgroundTask, BackgroundTaskEvent
from cubeplex.models.conversation import Conversation
from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Admission
from cubeplex.models.sandbox_command import SandboxCommand
from cubeplex.models.steering_message import SteeringMessage
from cubeplex.sandbox.base import Sandbox
from cubeplex.services import creation_deadline
from cubeplex.services import creation_rejections as rejections

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from cubeplex.models.creation import Creation

_MIME = {
    "main": {".mp4": "video/mp4"},
    "subtitles": {".srt": "application/x-subrip", ".vtt": "text/vtt"},
    "cover": {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
    },
}


class FilePin(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: Literal["main", "subtitles", "cover"]
    artifact_id: str = Field(min_length=1, max_length=20, pattern=r"^[a-zA-Z0-9_-]+$")
    version: int = Field(gt=0, le=2147483647)
    relative_path: str = Field(
        min_length=1,
        max_length=1024,
        description="Saved basename only. Put the MP4 beside index.html and use its basename in video src.",
    )

    @model_validator(mode="after")
    def valid_path(self) -> Self:
        path = PurePosixPath(self.relative_path)
        if (
            path.is_absolute()
            or ".." in path.parts
            or str(path) != self.relative_path
            or any(c in self.relative_path for c in "\\%?#:")
            or not self.relative_path.isprintable()
            or path.suffix.lower() not in _MIME[self.role]
        ):
            raise ValueError("Invalid output path or extension")
        if len(path.parts) != 1:
            raise ValueError(
                "Use the saved basename only. For renders/final.mp4, copy the same MP4 "
                "beside index.html and set video src and relative_path to final.mp4."
            )
        return self

    @property
    def mime(self) -> str:
        return _MIME[self.role][PurePosixPath(self.relative_path).suffix.lower()]


class DeliveryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    files: list[FilePin] = Field(min_length=1, max_length=3)

    @model_validator(mode="after")
    def unique_files(self) -> Self:
        roles = {pin.role for pin in self.files}
        if "main" not in roles or len(roles) != len(self.files):
            raise ValueError("Declare exactly one main video and at most one file per role")
        if len({pin.artifact_id for pin in self.files}) != len(self.files):
            raise ValueError("Use a separate saved artifact for each deliverable")
        return self

    def require(self, roles: list[str]) -> None:
        if not isinstance(roles, list) or not set(roles).issubset(pin.role for pin in self.files):
            raise ValueError("Missing required delivery role")


def check_attachment(pin: FilePin, data: bytes, duration: float | None = None) -> None:
    if pin.role == "cover":
        with Image.open(io.BytesIO(data)) as image:
            if (
                image.format
                != {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP"}[pin.mime]
            ):
                raise ValueError("Incorrect cover format")
            image.load()
        return
    if pin.mime == "application/x-subrip":
        from cubeplex.services.creation_subtitles import validate_srt

        validate_srt(data.decode("utf-8-sig"), None if duration is None else round(duration * 1000))
        return
    body = data.decode("utf-8-sig").replace("\r\n", "\n").strip()
    if pin.mime == "text/vtt":
        if not body.startswith("WEBVTT\n"):
            raise ValueError("Missing WEBVTT header")
        body = body[7:].strip()
    for cue in re.split(r"\n\s*\n", body):
        lines = cue.splitlines()
        if lines and "-->" not in lines[0]:
            lines.pop(0)
        if len(lines) < 2 or not "".join(lines[1:]).strip():
            raise ValueError("Empty subtitle cue")
        stamp = r"(?:\d{2,}:)?[0-5]\d:[0-5]\d" + (
            r"\.\d{3}" if pin.mime == "text/vtt" else r",\d{3}"
        )
        match = re.fullmatch(rf"({stamp}) --> ({stamp})(?: .*)?", lines[0])
        if not match or _seconds(match[1]) >= _seconds(match[2]):
            raise ValueError("Invalid subtitle timing")
        if duration is not None and (
            _seconds(match[1]) >= duration or _seconds(match[2]) > duration + 0.25
        ):
            raise ValueError("Subtitles outside video")


def _seconds(timestamp: str) -> float:
    total = 0.0
    for part in timestamp.replace(",", ".").split(":"):
        total = 60 * total + float(part)
    return total


def check_video(probe: dict[str, Any], report: str, rules: dict[str, Any]) -> float:
    """Require actual decoded video frames, including a complete decoder pass."""
    video = next(
        (
            s
            for s in probe["streams"]
            if s["codec_type"] == "video" and not s.get("disposition", {}).get("attached_pic")
        ),
        None,
    )
    duration = float(probe["format"]["duration"])
    frames = re.findall(r"(?m)^frame=\s*(\d+)$", report)
    if (
        not video
        or "mp4" not in probe["format"]["format_name"].split(",")
        or not math.isfinite(duration)
        or duration <= 0
        or not frames
        or int(frames[-1]) <= 0
        or "progress=end" not in report.splitlines()
    ):
        raise ValueError("No complete video decode")
    # An audio tail can make a truncated video look full length at container level.
    try:
        visual = float(video["duration"])
        start = float(video.get("start_time", 0))
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("Missing video timing evidence") from exc
    if (
        not math.isfinite(visual)
        or visual <= 0
        or not math.isfinite(start)
        or abs(start) > 0.25
        or not math.isclose(visual, duration, abs_tol=0.25)
    ):
        raise ValueError("Video does not cover the presentation")
    width, height = video["width"], video["height"]
    if width <= 0 or height <= 0:
        raise ValueError("Invalid frame size")
    if ratio := rules.get("ratio"):
        w, h = map(int, ratio.split(":"))
        if w <= 0 or h <= 0 or width * h != height * w:
            raise ValueError("Unexpected aspect ratio")
    if "duration_seconds" in rules and not math.isclose(
        visual, float(rules["duration_seconds"]), abs_tol=0.25
    ):
        raise ValueError("Unexpected duration")
    if rules.get("audio_required") and not any(
        s["codec_type"] == "audio" for s in probe["streams"]
    ):
        raise ValueError("Missing audio")
    if "loudness_lufs" in rules:
        levels = re.findall(r"I:\s*(-?\d+(?:\.\d+)?) LUFS", report)
        if not levels or not math.isclose(
            float(levels[-1]), float(rules["loudness_lufs"]), abs_tol=1
        ):
            raise ValueError("Unexpected loudness")
    return visual


@dataclass(frozen=True)
class Execution:
    runs: list[Admission]
    tasks: list[BackgroundTask]
    events: list[BackgroundTaskEvent]
    commands: dict[str, int] = field(default_factory=dict)

    def final_declaration(self, run_id: str, declared_at: datetime) -> bool:
        # A later background continuation may have replaced an intermediate cut.
        owner = next((r for r in self.runs if r.run_id == run_id), None)
        if not owner or not owner.run_started_at or owner.run_started_at > declared_at:
            return False
        if any(not e.delivered_at or e.delivered_at > declared_at for e in self.events):
            return False
        return all(
            r is owner or (r.run_started_at is not None and r.run_started_at < owner.run_started_at)
            for r in self.runs
        )

    def _observed_foreground_error(
        self, failed: BackgroundTask, declaration: tuple[str, datetime] | None
    ) -> bool:
        # A delivered synchronous error is feedback, never evidence of recovery.
        # Only the independently checked, immutable delivery can prove success.
        if not declaration or failed.state != "failed":
            return False
        run_id, declared_at = declaration
        code = self.commands.get(failed.id)
        return bool(
            failed.kind == "command"
            and any(run.run_id == run_id for run in self.runs)
            and failed.parent_task_id is None
            and failed.agent_id is None
            and failed.backgrounded_at is None
            and failed.stop_requested_at is None
            and failed.result_readiness == "ready"
            and failed.finished_at
            and failed.foreground_result_delivered_at
            and failed.finished_at <= failed.foreground_result_delivered_at <= declared_at
            and code is not None
            and code != 0
            and not any(e.task_id == failed.id for e in self.events)
        )

    def outcome(
        self, root: str, user: str, *, declaration: tuple[str, datetime] | None = None
    ) -> str | None:
        """None means ownership, teardown, or handoff is still unproven."""
        runs = {r.run_id: r for r in self.runs}
        tasks = {t.id: t for t in self.tasks}
        events = {e.id: e for e in self.events}
        if not root or root not in runs or len(runs) != len(self.runs):
            return None
        for run in self.runs:
            if (
                not run.run_id
                or run.actor_user_id != user
                or run.execution_kind != "run"
                or run.run_finished_at is None
                or run.run_terminal_at is None
                or run.run_terminal_status not in {"completed", "cancelled", "errored", "failed"}
                or (run.run_terminal_status == "completed" and run.run_started_at is None)
            ):
                return None
            if run.run_id == root:
                if run.source_kind != "user_message":
                    return None
            elif (
                run.source_kind != "background_task"
                or run.source_id not in events
                or events[run.source_id].checkpoint_run_id != run.run_id
            ):
                return None
        # A notice can start another Run or be injected into the existing one.
        # Each new Run must trace back to the original user admission.
        reached = {root}
        while len(reached) < len(runs):
            children = set()
            for run in self.runs:
                if run.run_id and run.run_id not in reached:
                    parent = tasks.get(events[run.source_id].task_id)
                    if parent and parent.originating_run_id in reached:
                        children.add(run.run_id)
            if not children:
                return None
            reached.update(children)
        notified = set()
        discarded = False
        for event in self.events:
            if event.state == "discarded" and event.task_id in tasks:
                # Keep generic discarded notices dominant. Only an independently
                # proven deadline may fall through to background_failed.
                task = tasks[event.task_id]
                if not (
                    event.discard_reason == creation_deadline.REASON
                    and task.originating_run_id == root
                    and creation_deadline.fatal(task, event)
                ):
                    discarded = True
                notified.add(event.task_id)
                continue
            if (
                event.task_id not in tasks
                or event.state != "delivered"
                or not event.delivered_at
                or event.checkpoint_run_id not in runs
            ):
                return None
            if event.dedupe_key in {"completion", "monitor_result"}:
                notified.add(event.task_id)
        for task in self.tasks:
            owner = runs.get(task.originating_run_id)
            if (
                owner is None
                or task.admission_id != owner.id
                or task.started_by_user_id != user
                or task.finished_at is None
                or task.state not in {"succeeded", "failed", "cancelled"}
                or task.result_readiness not in {"ready", "unavailable"}
            ):
                return None
            if (
                task.backgrounded_at
                and task.notify_on_complete
                and not task.foreground_result_delivered_at
                and not task.notifications_cancelled_at
                and task.id not in notified
            ):
                return None
        if discarded:
            return "background_discarded"
        if any(
            r.run_terminal_status != "completed" or r.revoked_at or r.run_stop_requested_at
            for r in self.runs
        ):
            return "execution_failed"
        if any(
            (t.state != "succeeded" and not self._observed_foreground_error(t, declaration))
            or t.result_readiness != "ready"
            or t.stop_requested_at
            for t in self.tasks
        ):
            return "background_failed"
        return "completed"


def can_publish(row: Creation, revision: int) -> bool:
    return (
        row.state == "running"
        and row.revision == revision
        and row.generation is not None
        and bool(row.root_run_id)
        and not row.data.get("delivery")
        and not row.data.get("cancel")
        and not row.data.get("pending_hitl")
        and not row.data.get("cleanup_pending")
    )


def file_receipt(pin: FilePin, size: int, mime: str, digest: str) -> dict[str, Any]:
    if size <= 0 or mime.split(";")[0].lower() not in {
        pin.mime,
        "application/octet-stream",
        "text/plain" if pin.role == "subtitles" else pin.mime,
    }:
        raise ValueError("Invalid object size or MIME")
    return {
        **pin.model_dump(),
        "bytes": size,
        "mime_type": pin.mime,
        "sha256": digest,
    }


async def _decode(sandbox: Sandbox, path: str, digest: str, rules: dict[str, Any]) -> float:
    # save_artifact may have saved an earlier edit. Bind the decoder input to object bytes.
    source = shlex.quote(path)
    verify = f'test "$(sha256sum -- {source} | cut -c1-64)" = {digest}'
    result = await sandbox.execute(
        f"{verify} && ffprobe -v error -protocol_whitelist file -f mov -show_format "
        f"-show_streams -of json -i {source}",
        timeout=60,
    )
    if result.exit_code != 0:
        raise ValueError("Cannot verify saved MP4 against sandbox file")
    probe = json.loads(result.output)
    audio = "-af ebur128=framelog=verbose" if "loudness_lufs" in rules else ""
    level = "info" if audio else "error"
    result = await sandbox.execute(
        f"ffmpeg -nostdin -nostats -v {level} -xerror -protocol_whitelist file -f mov "
        f"-i {source} -map 0:V:0 -map '0:a?' {audio} -progress pipe:1 -f null - "
        f"2>&1 && {verify}",
        timeout=600,
    )
    if result.exit_code != 0:
        raise ValueError("Video or audio cannot be decoded")
    return check_video(probe, result.output, rules)


async def _version_paths(
    session: AsyncSession, row: Creation, request: DeliveryRequest
) -> list[str]:
    from cubeplex.repositories.artifact import ArtifactRepository, ArtifactVersionRepository

    scope = {"org_id": row.org_id, "workspace_id": row.workspace_id}
    artifacts = ArtifactRepository(session, **scope)
    versions = ArtifactVersionRepository(session, **scope)
    paths = []
    for pin in request.files:
        artifact = await artifacts.get_by_id(pin.artifact_id)
        if artifact is None or artifact.conversation_id != row.conversation_id:
            raise ValueError("Artifact outside creation")
        version = await versions.get_version(pin.artifact_id, pin.version)
        if (
            version is None
            or artifact.version != pin.version
            or version.created_at < row.created_at
            or version.version != pin.version
            or version.artifact_id != pin.artifact_id
            or version.entry_file
            or PurePosixPath(version.path).name != pin.relative_path
        ):
            raise ValueError("Declare a saved single file with its exact version and basename")
        if not version.path.startswith("/") or ".." in PurePosixPath(version.path).parts:
            raise ValueError("Invalid artifact path")
        saved_in_run = await session.scalar(
            select(col(Admission.id)).where(
                col(Admission.org_id) == row.org_id,
                col(Admission.workspace_id) == row.workspace_id,
                col(Admission.conversation_id) == row.conversation_id,
                col(Admission.execution_generation) == row.generation,
                col(Admission.actor_user_id) == row.user_id,
                col(Admission.run_id).is_not(None),
                col(Admission.run_started_at) <= version.created_at,
                col(Admission.revoked_at).is_(None),
                col(Admission.run_finished_at).is_(None)
                | (col(Admission.run_finished_at) >= version.created_at),
            )
        )
        if not saved_in_run:
            raise ValueError("Artifact was not saved during the active creation generation")
        paths.append(version.path)
    return paths


async def _inspect_files(
    request: DeliveryRequest,
    paths: list[str],
    *,
    sandbox: Sandbox | None = None,
    rules: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    from cubeplex.objectstore import get_objectstore_client
    from cubeplex.objectstore.artifact_paths import artifact_file_key

    store = get_objectstore_client()
    files = []
    duration = None
    attachments = []
    for pin, path in zip(request.files, paths, strict=True):
        key = artifact_file_key(pin.artifact_id, pin.version, pin.relative_path)
        # Never hold a video in process memory. Keep only its file type header.
        digest = hashlib.sha256()
        size = 0
        data = bytearray()
        async with store.stream_object(key) as (chunks, expected, mime):
            async for chunk in chunks:
                digest.update(chunk)
                size += len(chunk)
                if pin.role == "main":
                    data.extend(chunk[: 8 - len(data)])
                elif sandbox is not None:
                    data.extend(chunk)
        if size != expected:
            raise OSError("Incomplete object read")
        receipt = file_receipt(pin, size, mime, digest.hexdigest())
        if sandbox is not None:
            if pin.role == "main":
                if data[4:8] != b"ftyp":
                    raise ValueError("Missing MP4 file type")
                duration = await _decode(sandbox, path, receipt["sha256"], rules or {})
            else:
                attachments.append((pin, bytes(data)))
        files.append(receipt)
    for attachment, content in attachments:
        await asyncio.to_thread(check_attachment, attachment, content, duration)
    return files


@dataclass(frozen=True)
class DeliveryActor:
    conversation_id: str
    org_id: str
    workspace_id: str
    user_id: str
    run_id: str
    admission_id: str
    start_token: str

    def owns(self, row: Creation) -> bool:
        return (row.conversation_id, row.user_id, row.org_id, row.workspace_id) == (
            self.conversation_id,
            self.user_id,
            self.org_id,
            self.workspace_id,
        )


async def _authorized(
    session: AsyncSession, actor: DeliveryActor, *, lock: bool = False, review_id: str | None = None
) -> Creation:
    from cubeplex.services.conversation_execution import ConversationExecutionService
    from cubeplex.services.creation_store import by_conversation

    if lock:
        await ConversationExecutionService(
            session, org_id=actor.org_id, workspace_id=actor.workspace_id
        ).require_run_authority(admission_id=actor.admission_id, attempt_id=actor.start_token)
    row = await by_conversation(session, actor.conversation_id, lock=lock)
    run = await session.get(Admission, actor.admission_id)
    if (
        not row
        or not actor.owns(row)
        or not (
            can_publish(row, row.revision)
            if review_id is None
            else (
                row.state == "waiting_input"
                and not row.data.get("cancel")
                and not row.data.get("cleanup_pending")
                and any(
                    card.get("question_id") == review_id
                    and card.get("run_id") == actor.run_id
                    and card.get("kind") == "storyboard_quick_review"
                    for card in row.data.get("pending_hitl", [])
                )
            )
        )
        or not run
        or run.run_id != actor.run_id
        or run.actor_user_id != actor.user_id
        or run.conversation_id != actor.conversation_id
        or run.org_id != actor.org_id
        or run.workspace_id != actor.workspace_id
        or run.execution_generation != row.generation
        or run.run_start_token != actor.start_token
        or not run.run_started_at
        or run.run_finished_at
        or run.run_terminal_status
        or run.revoked_at
        or run.run_stop_requested_at
        or (run.run_id != row.root_run_id and run.source_kind != "background_task")
    ):
        raise ValueError("No live creation authority")
    return row


async def preflight_save(actor: DeliveryActor, sandbox: Sandbox, path: str, call_id: str) -> None:
    """Check once before upload. Final declaration still verifies every byte."""
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services import creation_brief, creation_project
    from cubeplex.services.creation_store import patch

    name = PurePosixPath(path)
    if name.suffix.lower() not in {**_MIME["main"], **_MIME["subtitles"]}:
        return
    async with async_session_maker() as session:
        row = await _authorized(session, actor)
        from cubeplex.services.storyboard_runtime import require_review

        require_review(row)
        if not creation_brief.current(row) or rejections.controlled(
            row.data.get("controlled_stage")
        ):
            return
        observed = rejections.observe(row, actor.run_id, call_id)
        pinned = row.data.get("saved_brief_sha256")
        # Do not rescan a whole project for every output. A new subtitle
        # cannot be added after a silent (no sidecar) brief was accepted.
        if pinned and name.name in row.data.get("checked_media", []):
            return
        binding = creation_project._binding(row)

    try:
        inventory = await creation_project._inventory(sandbox, "projects", binding)
        digest, media = await creation_brief.before_save(row, sandbox, inventory, name.name)
    except ValueError as exc:
        async with async_session_maker.begin() as session:
            locked = await _authorized(session, actor, lock=True)
            if locked.data.get("saved_brief_sha256") == pinned:
                rejections.reject(locked, observed, rejections.reason(exc))
        if isinstance(exc, creation_project.ProjectError):
            raise ValueError(f"Project preflight failed ({exc}). {creation_brief.HINT}") from exc
        raise
    async with async_session_maker.begin() as session:
        locked = await _authorized(session, actor, lock=True)
        if (
            locked.id != row.id
            or locked.generation != row.generation
            or creation_project._binding(locked) != binding
            or creation_brief.current(locked) != creation_brief.current(row)
            or locked.data.get("saved_brief_sha256", digest) != digest
        ):
            raise ValueError("The frozen brief changed during preflight")
        rejections.require_open(locked)
        patch(locked, saved_brief_sha256=digest, checked_media=media)


async def record_saved_file(
    actor: DeliveryActor, artifact_id: str, version: int, path: str
) -> None:
    """Bind a single-file tool result to the live admission, never a model claim."""
    from cubeplex.db.engine import async_session_maker
    from cubeplex.objectstore import get_objectstore_client
    from cubeplex.objectstore.artifact_paths import artifact_file_key
    from cubeplex.services.creation_store import patch

    name = PurePosixPath(path).name
    if not any(PurePosixPath(name).suffix.lower() in types for types in _MIME.values()):
        return
    digest = hashlib.sha256()
    size = 0
    async with get_objectstore_client().stream_object(
        artifact_file_key(artifact_id, version, name)
    ) as (chunks, expected, _):
        async for chunk in chunks:
            digest.update(chunk)
            size += len(chunk)
    if not size or size != expected:
        raise ValueError("Incomplete saved file")
    async with async_session_maker.begin() as session:
        row = await _authorized(session, actor, lock=True)
        saves = dict(row.data.get("saved_files", {}))
        saves[artifact_id] = {
            "version": version,
            "name": name,
            "bytes": size,
            "sha256": digest.hexdigest(),
            "generation": row.generation,
            "run_id": actor.run_id,
            "admission": actor.admission_id,
        }
        if (
            row.data.get("intent", {}).get("storyboard_review")
            and PurePosixPath(name).suffix.lower() in _MIME["main"]
        ):
            from cubeplex.services.storyboard_runtime import rendering

            rendering(row)
        patch(row, saved_files=saves)


async def _require_saves(session: AsyncSession, row: Creation, files: list[dict[str, Any]]) -> None:
    for f in files:
        saved = row.data.get("saved_files", {}).get(f["artifact_id"])
        if (
            not saved
            or saved.get("generation") != row.generation
            or saved.get("name") != f["relative_path"]
            or any(saved.get(k) != f[k] for k in ("version", "bytes", "sha256"))
        ):
            raise ValueError(
                "Save each final file with save_artifact in this creation before declaring it"
            )
        run = await session.get(Admission, saved["admission"])
        if (
            not run
            or run.run_id != saved["run_id"]
            or run.execution_generation != row.generation
            or run.conversation_id != row.conversation_id
            or run.actor_user_id != row.user_id
            or run.org_id != row.org_id
            or run.workspace_id != row.workspace_id
            or run.revoked_at
        ):
            raise ValueError("Saved file outside creation admission")


async def _still_current(session: AsyncSession, row: Creation, files: list[dict[str, Any]]) -> bool:
    from cubeplex.models.artifact import Artifact

    if not files:
        return False
    for f in sorted(files, key=lambda pin: pin["artifact_id"]):
        version = await session.scalar(
            select(col(Artifact.version))
            .where(
                col(Artifact.id) == f["artifact_id"],
                col(Artifact.org_id) == row.org_id,
                col(Artifact.workspace_id) == row.workspace_id,
                col(Artifact.conversation_id) == row.conversation_id,
            )
            .with_for_update()
        )
        if version != f["version"]:
            return False
    return True


async def declare_delivery(
    actor: DeliveryActor,
    request: DeliveryRequest,
    sandbox: Sandbox,
    *,
    attempt: dict[str, Any] | None = None,
) -> str:
    """Pin an explicit candidate. Publication requires a later settlement pass."""
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_store import patch

    async with async_session_maker() as session:
        row = await _authorized(session, actor)
        rejections.require_open(row)
        if attempt is not None:
            attempt["observed"] = rejections.observe(row, actor.run_id, attempt["call_id"])
        from cubeplex.services.creation_stage import require_finish
        from cubeplex.services.storyboard_runtime import require_review

        require_review(row)
        require_finish(row)
        intent = row.data["intent"]
        request.require(intent["required_roles"])
        paths = await _version_paths(session, row, request)
        existing = row.data.get("delivery_candidate")
        declared_at = datetime.now(UTC).isoformat()
    from cubeplex.services import creation_execution_pin, creation_release
    from cubeplex.services.creation_project import check_delivery_project

    binding = await creation_release.verify_delivery(row)
    files = await _inspect_files(request, paths, sandbox=sandbox, rules=intent)
    project_pin = await check_delivery_project(
        row, sandbox, next(f for f in files if f["role"] == "main")
    )
    from cubeplex.services import creation_brief, creation_project

    brief_pin = None
    if creation_brief.current(row):
        main = next(f for f in files if f["role"] == "main")
        inventory = await creation_project._inventory(
            sandbox, "projects", creation_project._binding(row), main
        )
        if project_pin != creation_project._project_pin(row, inventory, main):
            raise ValueError("Project changed after preflight")
        brief_pin = await creation_brief.check(row, sandbox, inventory, files)
        require_finish(row, files, inventory)
    async with async_session_maker.begin() as session:
        current = await _authorized(session, actor, lock=True)
        rejections.require_open(current)
        await creation_execution_pin.validate(session, current)
        if (
            creation_release.proof(current) != binding
            or current.data.get("saved_brief_sha256", brief_pin) != brief_pin
            or row.id != current.id
            or row.generation != current.generation
            or intent != current.data["intent"]
            or paths != await _version_paths(session, current, request)
        ):
            raise ValueError("Creation or artifact changed")
        require_finish(current)
        if current.data.get("controlled_stage") != row.data.get(
            "controlled_stage"
        ) or current.data.get("stage_checks") != row.data.get("stage_checks"):
            raise ValueError("Stage changed")
        await _require_saves(session, current, files)
        candidate = current.data.get("delivery_candidate")
        if (
            candidate
            and candidate["run_id"] == actor.run_id
            and candidate.get("source_proof") == binding
            and candidate["files"] == files
            and candidate.get("project_pin") == project_pin
        ):
            latest_notice = await session.scalar(
                select(BackgroundTaskEvent).where(
                    col(BackgroundTaskEvent.conversation_id) == actor.conversation_id,
                    col(BackgroundTaskEvent.org_id) == actor.org_id,
                    col(BackgroundTaskEvent.workspace_id) == actor.workspace_id,
                    col(BackgroundTaskEvent.execution_generation) == current.generation,
                    col(BackgroundTaskEvent.delivered_at)
                    > datetime.fromisoformat(candidate["declared_at"]),
                )
            )
            if not latest_notice:
                return str(candidate["id"])
        if candidate != existing:
            raise ValueError("Concurrent declaration, retry with final pins")
        identifier = uuid4().hex
        patch(
            current,
            delivery_candidate={
                "id": identifier,
                "run_id": actor.run_id,
                "declared_at": declared_at,
                "source_proof": binding,
                "project_pin": project_pin,
                "files": files,
            },
        )
        return identifier


async def delivery_tool(
    actor: DeliveryActor, sandbox: Sandbox
) -> AgentTool[DeliveryRequest] | None:
    """Only the bound top-level user or background continuation can declare."""
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_store import by_conversation

    async with async_session_maker() as session:
        row = await by_conversation(session, actor.conversation_id)
        if not row or not actor.owns(row) or not row.root_run_id or not row.data.get("intent"):
            return None
        roles = row.data["intent"]["required_roles"]

    async def execute(
        tool_call_id: str,
        args: DeliveryRequest,
        *,
        signal: asyncio.Event | None = None,
        on_update: Callable[[StructuredValue], None] | None = None,
    ) -> AgentToolResult:
        del on_update
        attempt: dict[str, Any] = {"call_id": tool_call_id}
        if signal and signal.is_set():
            raise asyncio.CancelledError
        try:
            identifier = await declare_delivery(actor, args, sandbox, attempt=attempt)
        except rejections.DeliveryLimitReached:
            raise
        except Exception as exc:
            message = (
                str(exc) if isinstance(exc, ValueError) else "Delivery verification unavailable"
            )
            if "observed" in attempt:
                # Lock only after slow file/guest checks; never account stale work.
                async with async_session_maker.begin() as session:
                    current = await _authorized(session, actor, lock=True)
                    rejections.reject(current, attempt["observed"], rejections.reason(exc))
                    closed = rejections.limit_reason(current)
                if closed:
                    message = closed
            return AgentToolResult(content=[TextContent(text=message)], is_error=True)
        return AgentToolResult(
            content=[
                TextContent(text=json.dumps({"candidate_id": identifier, "status": "declared"}))
            ]
        )

    from cubeplex.services.creation_project import PROJECT_REQUIREMENTS

    return AgentTool(
        name="declare_creation_delivery",
        description=(
            f"{PROJECT_REQUIREMENTS} "
            "For frozen Studio projects, decide subtitles before freezing and complete frame review and the skill final check before saving. "
            "After save_artifact and all background work, declare only final outputs. "
            "Save each separately. Use the returned artifact id, version and basename as "
            "relative_path. Put the MP4 beside index.html and use its basename in video src. "
            "Exactly one main MP4. No source files, reviews or drafts. "
            f"Required roles: {', '.join(roles)}. Optional cover (PNG/JPEG/WebP) and subtitles "
            "(SRT/VTT). A declaration is not a receipt of successful delivery."
        ),
        parameters=DeliveryRequest,
        execute=execute,
        execution_mode="sequential",
    )


def candidate_request(candidate: dict[str, Any], roles: list[str]) -> DeliveryRequest:
    files = []
    for receipt in candidate["files"]:
        metadata = dict(receipt)
        size = metadata.pop("bytes")
        digest = metadata.pop("sha256")
        mime = metadata.pop("mime_type")
        pin = FilePin.model_validate(metadata)
        if (
            mime != pin.mime
            or type(size) is not int
            or size <= 0
            or not isinstance(digest, str)
            or not re.fullmatch("[0-9a-f]{64}", digest)
        ):
            raise ValueError("Invalid file evidence")
        files.append(pin)
    request = DeliveryRequest(files=files)
    request.require(roles)
    return request


async def _execution(session: AsyncSession, row: Creation) -> Execution | None:
    # Exclusive conversation + generation. Never count an unrelated run as a successor.
    def scoped(model: Any) -> Any:
        return select(model).where(
            model.org_id == row.org_id,
            model.workspace_id == row.workspace_id,
            model.conversation_id == row.conversation_id,
            model.execution_generation == row.generation,
        )

    runs = list(await session.scalars(scoped(Admission)))
    tasks = list(await session.scalars(scoped(BackgroundTask)))
    events = list(await session.scalars(scoped(BackgroundTaskEvent)))
    if not runs:
        return None
    steering = await session.scalar(
        scoped(SteeringMessage).where(
            col(SteeringMessage.state).in_(["queued", "dispatched", "cancel_requested"])
        )
    )
    if steering:
        return None
    if tasks:
        pending = await session.scalar(
            select(SandboxCommand).where(
                col(SandboxCommand.org_id) == row.org_id,
                col(SandboxCommand.workspace_id) == row.workspace_id,
                col(SandboxCommand.conversation_id) == row.conversation_id,
                col(SandboxCommand.task_id).in_([t.id for t in tasks]),
                (col(SandboxCommand.log_state).in_(["pending", "retrying"]))
                | (col(SandboxCommand.status).in_(["starting", "running"])),
            )
        )
        if pending:
            return None
    commands: dict[str, int] = {}
    if any(t.state == "failed" for t in tasks):
        records = await session.scalars(
            select(SandboxCommand).where(
                col(SandboxCommand.org_id) == row.org_id,
                col(SandboxCommand.workspace_id) == row.workspace_id,
                col(SandboxCommand.conversation_id) == row.conversation_id,
                col(SandboxCommand.task_id).in_([t.id for t in tasks]),
            )
        )
        owners = {t.id: t for t in tasks}
        seen: set[str] = set()
        for c in records:
            if c.task_id in seen:
                commands.pop(c.task_id, None)
                continue
            seen.add(c.task_id)
            task = owners[c.task_id]
            if (
                c.status == "exited"
                and c.exit_code is not None
                and c.command.strip()
                and c.sandbox_instance_id
                and c.run_id == task.originating_run_id
                and c.started_by_user_id == row.user_id
                and c.tool_call_id == task.tool_call_id
            ):
                commands[c.task_id] = c.exit_code
    return Execution(runs, tasks, events, commands)


async def _decision(session: AsyncSession, row: Creation) -> str | None:
    execution = await _execution(session, row)
    if execution is None or not row.root_run_id:
        return None
    candidate = row.data.get("delivery_candidate")
    declaration = (
        (candidate["run_id"], datetime.fromisoformat(candidate["declared_at"]))
        if candidate
        else None
    )
    status = execution.outcome(row.root_run_id, row.user_id, declaration=declaration)
    if status is not None and (code := rejections.limit_reason(row)):
        return code
    if status != "completed":
        return status
    if not candidate:
        return "delivery_missing"
    if not execution.final_declaration(
        candidate["run_id"], datetime.fromisoformat(candidate["declared_at"])
    ):
        return "delivery_stale"
    return "completed"


async def _pending(conversation_id: str) -> bool:
    from cubeplex.agents.checkpointer import shared_checkpointer

    async with shared_checkpointer() as cp:
        return await cp.load_pending_request(conversation_id) is not None


async def _prepare(row: Creation) -> dict[str, Any]:
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_project import snapshot_project

    candidate = row.data["delivery_candidate"]
    request = candidate_request(candidate, row.data["intent"]["required_roles"])
    async with async_session_maker() as session:
        paths = await _version_paths(session, row, request)
        await _require_saves(session, row, candidate["files"])
    if await _inspect_files(request, paths) != candidate["files"]:
        raise ValueError("Object differs from declaration")
    snapshot_id = await snapshot_project(
        row,
        project_pin=candidate.get("project_pin"),
        main=next(f for f in candidate["files"] if f["role"] == "main"),
    )
    from cubeplex.services.storyboard_runtime import script_receipt

    if not isinstance(snapshot_id, str) or not snapshot_id.strip():
        raise ValueError("Snapshot not confirmed")
    if await _inspect_files(request, paths) != candidate["files"]:
        raise ValueError("Object changed during snapshot")
    return {
        "id": candidate["id"],
        "files": candidate["files"],
        "snapshot_id": snapshot_id,
        **await script_receipt(row, snapshot_id, candidate["id"]),
        "project_pin": candidate["project_pin"],
        "checks": "passed",
    }


async def reconcile_creation(conversation_id: str) -> None:
    """Issue at most one receipt, even when GET races stop or another reconciler."""
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_store import by_conversation, patch

    async with async_session_maker() as session:
        row = await by_conversation(session, conversation_id)
        if not row or not can_publish(row, row.revision):
            return
        revision = row.revision
        outcome = await _decision(session, row)
    if not outcome or await _pending(conversation_id):
        return
    delivery = None
    if outcome == "completed":
        # Only one reader should materialize a large archive. A crashed reader
        # loses its fence when another reader renews the expired lease.
        async with async_session_maker.begin() as session:
            claimed = await by_conversation(session, conversation_id, lock=True)
            if not claimed or not can_publish(claimed, revision):
                return
            now = datetime.now(UTC).timestamp()
            lease = claimed.data.get("snapshot_lease") or {}
            if lease.get("revision") == revision and lease.get("until", 0) > now:
                return
            patch(claimed, snapshot_lease={"revision": revision + 1, "until": now + 300})
            revision = claimed.revision
        try:
            from cubeplex.services import creation_execution_pin, creation_release

            binding = await creation_release.verify_delivery(row)
            candidate = row.data.get("delivery_candidate")
            if candidate is not None and candidate.get("source_proof") != binding:
                raise ValueError("Creation changed after declaration")
            prepared = await _prepare(row)
            if await creation_release.verify_delivery(row) != binding:
                raise ValueError("Creation changed during snapshot")
            delivery = prepared
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") not in {"404", "NoSuchKey", "NotFound"}:
                return
            outcome = "delivery_invalid"
        except (TimeoutError, OSError):
            return
        except ValueError:
            outcome = "delivery_invalid"
        if await _pending(conversation_id):
            return

    # All potentially slow checkpoint, object and project reads have finished.
    async with async_session_maker.begin() as session:
        conversation = await session.scalar(
            select(Conversation)
            .where(
                col(Conversation.id) == conversation_id,
                col(Conversation.org_id) == row.org_id,
                col(Conversation.workspace_id) == row.workspace_id,
                col(Conversation.deleted_at).is_(None),
            )
            .with_for_update()
        )
        if (
            not conversation
            or conversation.execution_closed_at
            or conversation.execution_generation != row.generation
        ):
            return
        current = await by_conversation(session, conversation_id, lock=True)
        if (
            not current
            or current.id != row.id
            or current.user_id != row.user_id
            or current.org_id != row.org_id
            or current.workspace_id != row.workspace_id
            or current.generation != row.generation
            or current.root_run_id != row.root_run_id
            or not can_publish(current, revision)
        ):
            return
        fresh = await _decision(session, current)
        if fresh != outcome and not (fresh == "completed" and outcome == "delivery_invalid"):
            return
        if delivery and not await _still_current(session, current, delivery.get("files", [])):
            delivery = None
            outcome = "delivery_stale"
        if delivery:
            try:
                await creation_execution_pin.validate(session, current)
                if creation_release.proof(current) != binding:
                    raise ValueError("Creation changed before commit")
            except ValueError:
                delivery = None
                outcome = "delivery_invalid"
        if current.data.get("intent", {}).get("storyboard_review"):
            from cubeplex.services.storyboard_progress import record_stage_progress
            from cubeplex.services.storyboard_runtime import rendering

            if delivery:
                rendering(current)
            record_stage_progress(
                current,
                stage_key=current.data["progress"]["stage_key"],
                status="completed" if delivery else "failed",
            )
        if delivery:
            current.state = "delivered"
            patch(current, delivery=delivery, snapshot_lease=None)
        else:
            current.state = "failed"
            patch(
                current,
                snapshot_lease=None,
                failure={
                    "code": outcome,
                    "attribution": "platform",
                    "retryable": False,
                    "attempt_id": current.root_run_id,
                },
            )
