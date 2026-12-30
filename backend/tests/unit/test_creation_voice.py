"""Only a pinned capability and an explicit tool request can close a creation."""

from hashlib import sha256

import pytest
from cubeloop.providers.base import ToolCall

from cubeplex.services import creation_rejections as limits
from cubeplex.services import creation_voice as voice
from tests.unit.test_creation_rejections import fixture

ROOT = "/workspace/.skills/org__finance-report-video/1.2.3"
COMMAND = f"python3 {ROOT}/scripts/studio_delivery.py voice-capability --required"
MARKER = ROOT + "/scripts/studio-capabilities.json"


def test_only_the_verified_main_package_can_disable_new_voice():
    off = sha256(b'{"schema_version":1,"voice_available":false}\n').digest()
    on = sha256(b'{"schema_version":1,"voice_available":true}\n').digest()
    assert not voice.disabled(ROOT, {})
    assert not voice.disabled(ROOT, {MARKER + ".bak": off})
    assert not voice.disabled(ROOT, {MARKER: on})
    assert voice.disabled(ROOT, {MARKER: off})
    with pytest.raises(ValueError):
        voice.disabled(ROOT, {MARKER: sha256(b"{}").digest()})


@pytest.mark.parametrize("command", [COMMAND, COMMAND.replace(ROOT, f"'{ROOT}'")])
def test_only_the_required_mode_checks_the_matching_script(command):
    assert voice.requires_new_voice(
        ROOT, ToolCall(id="c", name="execute", arguments={"command": command})
    )


@pytest.mark.parametrize(
    "command",
    [
        COMMAND.removesuffix(" --required"),
        "echo " + COMMAND,
        "cat " + COMMAND,
        COMMAND + " && echo a",
        COMMAND + "\nother",
        COMMAND.replace("1.2.3", "1.2.4"),
        "'broken",
    ],
)
def test_an_example_or_probe_does_not_close_a_task(command):
    assert not voice.requires_new_voice(
        ROOT, ToolCall(id="c", name="execute", arguments={"command": command})
    )
    assert not voice.requires_new_voice(
        ROOT, ToolCall(id="c", name="ask_user", arguments={"prompt": COMMAND})
    )


def test_voice_failure_stops_only_this_generation():
    row = fixture()
    assert limits.reject(row, limits.observe(row, "root", "voice"), "voice_unavailable")
    with pytest.raises(limits.DeliveryLimitReached, match="voice_unavailable"):
        limits.require_open(row)
    row.generation += 1
    limits.require_open(row)


def test_creative_questions_remain_answerable_but_never_offer_upload_or_diagnostics():
    color = {
        "key": "color",
        "prompt": "主色偏好？",
        "options": [{"label": "深蓝", "value": "blue"}],
    }
    title = {"key": "title", "prompt": "标题如何突出语音行业的变化？"}
    assert voice.creative({"questions": [color, title]})
    assert voice.creative(
        {"questions": [{"key": "focus", "prompt": "已上传的风格参考更偏向哪种配色？"}]}
    )
    for other in [
        {"key": "audio", "prompt": "选择声音"},
        {"key": "color", "prompt": "Edge-TTS 不可用"},
        {
            "key": "style",
            "prompt": "如何处理？",
            "options": [{"label": "上传配音", "value": "file"}],
        },
        {"key": "title", "prompt": "环境故障，是否改为静音？"},
    ]:
        assert not voice.creative({"questions": [color, other]})


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["digest", "generation", "unloaded", "candidate", "root"])
async def test_late_capability_report_cannot_close_changed_work(monkeypatch, change):
    from unittest.mock import AsyncMock

    from cubeplex.services import creation_delivery as delivery
    from tests.unit.test_creation_rejections import bind

    row = fixture()
    row.data["skill"].update(sandbox_verified=True, digest="pin")
    row.data["brief_skill_digest"] = "pin"
    bind(monkeypatch, row)
    actor = delivery.DeliveryActor("conv", "o", "ws", "u", "root", "admission", "started")
    guard = voice.VoiceGuard(actor, 4, "pin", ROOT)
    auth = AsyncMock(return_value=row)
    monkeypatch.setattr(delivery, "_authorized", auth)
    if change == "digest":
        row.data["skill"]["digest"] = "wrong"
    elif change == "generation":
        row.generation += 1
    elif change == "unloaded":
        row.data["skill"]["loaded"] = False
    elif change == "candidate":
        row.data["delivery_candidate"] = {"id": "candidate"}
    else:
        row.root_run_id = "changed"
    with pytest.raises(ValueError, match="Stale creation voice check"):
        await guard.reject(
            ToolCall(id="check", name="execute", arguments={"command": COMMAND}),
            "voice_unavailable",
        )
    assert auth.await_args.kwargs["lock"] is True
    assert row.revision == 1
    limits.require_open(row)
