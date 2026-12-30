"""Interpret the pinned Studio voice capability, never prose or shell output."""

from __future__ import annotations

import hashlib
import shlex
import unicodedata
from dataclasses import dataclass
from typing import Any, Literal

from cubeloop.providers.base import ToolCall

from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_rejections as limits

_KEYS = {
    "style",
    "color",
    "title",
    "focus",
    "audience",
    "duration",
    "aspect_ratio",
    "caption_style",
}


def disabled(root: str, digests: dict[str, bytes]) -> bool:
    # load_pinned verified the package hash and mounted files before supplying these.
    digest = digests.get(f"{root}/scripts/studio-capabilities.json")
    if digest is None:
        return False
    for available in (b"false", b"true"):
        canonical = b'{"schema_version":1,"voice_available":' + available + b"}\n"
        if digest == hashlib.sha256(canonical).digest():
            return available == b"false"
    raise ValueError("Invalid Studio capability declaration")


def requires_new_voice(root: str, call: ToolCall) -> bool:
    cmd = call.arguments.get("command")
    if call.name != "execute" or not isinstance(cmd, str) or "\n" in cmd.strip():
        return False
    try:
        return shlex.split(cmd) == [
            "python3",
            f"{root}/scripts/studio_delivery.py",
            "voice-capability",
            "--required",
        ]
    except ValueError:
        return False


def creative(args: dict[str, Any]) -> bool:
    """Check only the model's proposed card, not the user's brief, answers or history."""
    questions = args.get("questions")
    if not isinstance(questions, list) or not questions:
        return False
    for question in questions:
        if (
            not isinstance(question, dict)
            or not isinstance(question.get("key"), str)
            or question["key"] not in _KEYS
        ):
            return False
        options = question.get("options") or []
        if not isinstance(options, list) or any(not isinstance(o, dict) for o in options):
            return False
        fields = [question.get("prompt"), *(v for option in options for v in option.values())]
        for field in fields:
            if not isinstance(field, str):
                continue
            text = "".join(unicodedata.normalize("NFKC", field).casefold().split())
            if any(
                term in text
                for term in (
                    "edge-tts",
                    "edgetts",
                    "voice_unavailable",
                    "voice-capability",
                    "ffmpeg",
                    "上传配音",
                    "上传音",
                    "上传旁白",
                    "上传录音",
                    "uploadvoice",
                    "uploadaudio",
                    "uploadnarration",
                    "uploadrecording",
                    "改为静音",
                    "改成静音",
                    "提供配音",
                    "提供音频",
                    "配音失败",
                    "配音不可用",
                    "tts服务",
                    "语音服务不可用",
                    "找不到配音",
                    "语音合成失败",
                    "环境故障",
                    "安装依赖",
                )
            ):
                return False
    return True


@dataclass(frozen=True)
class VoiceGuard:
    actor: delivery.DeliveryActor
    generation: int
    digest: str
    root: str

    async def reject(
        self, call: ToolCall, reason: Literal["voice_unavailable", "invalid_question"]
    ) -> None:
        from cubeplex.db.engine import async_session_maker

        async with async_session_maker.begin() as session:
            row = await delivery._authorized(session, self.actor, lock=True)
            pin = row.data.get("skill") or {}
            if (
                row.generation != self.generation
                or row.root_run_id != self.actor.run_id
                or pin.get("digest") != self.digest
                or pin.get("loaded") is not True
                or pin.get("sandbox_verified") is not True
                or row.data.get("brief_skill_digest") != self.digest
                or row.data.get("delivery_candidate")
            ):
                raise ValueError("Stale creation voice check")
            observed = limits.observe(row, self.actor.run_id, call.id)
            if not limits.reject(row, observed, reason):
                raise ValueError("Stale creation check")
