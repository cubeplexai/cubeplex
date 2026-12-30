"""W3 video intent is a closed contract; ordinary messages retain their defaults."""

from typing import Any

import pytest
from pydantic import ValidationError

from cubeplex.api.routes.v1.conversations import SendMessageRequest

VIDEO: dict[str, Any] = {
    "key": "task-01",
    "schema_version": 1,
    "kind": "video",
    "skill": "finance-report-video",
    "intent_digest": "digest-A",
    "base_snapshot_id": None,
    "required_roles": ["main", "subtitles"],
}


def message(**changes: object) -> SendMessageRequest:
    return SendMessageRequest.model_validate(
        {"client_message_id": VIDEO["key"], "content": "render", "creation": VIDEO, **changes}
    )


def test_creation_is_optional_and_round_trips() -> None:
    assert message(creation=None).creation is None
    assert message().model_dump(mode="json")["creation"] == VIDEO


@pytest.mark.parametrize(
    "change",
    [
        {"kind": "html"},
        {"schema_version": True},
        {"schema_version": "1"},
        {"schema_version": 2},
        {"key": "web:task-01"},
        {"key": " "},
        {"skill": "other"},
        {"intent_digest": ""},
        {"intent_digest": 1},
        {"base_snapshot_id": "../private"},
        {"required_roles": []},
        {"required_roles": ["subtitles"]},
        {"required_roles": ["main", "main"]},
        {"required_roles": ["main", "html"]},
        {"workspace_id": "override"},
        {"project_path": "/tmp/other"},
    ],
)
def test_creation_rejects_malformed_or_untrusted_fields(change: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        message(creation={**VIDEO, **change})


def test_video_constraints_reach_decoder() -> None:
    rules = {
        "ratio": "16:9",
        "duration_seconds": 36.5,
        "audio_required": True,
        "loudness_lufs": -16.0,
    }
    assert message(creation={**VIDEO, **rules}).model_dump(mode="json")["creation"] == {
        **VIDEO,
        **rules,
    }
    for invalid in (
        {"ratio": "0:9"},
        {"duration_seconds": -1},
        {"audio_required": "yes"},
        {"loudness_lufs": float("inf")},
    ):
        with pytest.raises(ValidationError):
            message(creation={**VIDEO, **invalid})


@pytest.mark.asyncio
async def test_prepared_creation_rechecks_frozen_skill() -> None:
    from types import SimpleNamespace
    from unittest.mock import patch

    from cubeplex.services import creation_admit as admission

    intent: Any = SimpleNamespace(
        attachment_ids=[], model_dump=lambda **kw: {"content": "original"}
    )
    service: Any = SimpleNamespace(session=None, org_id="org", workspace_id="ws")
    conv: Any = SimpleNamespace(id="cid", execution_generation=0, execution_closed_at=None)
    creation = admission.CreationIntent.model_validate(VIDEO)
    data: dict[str, Any] = {
        "request_digest": admission._request_digest(creation, intent, None),
        "attachment_ids": [],
        "intent": VIDEO,
        "project": {"ok": True},
        "studio_request": "original",
        "brief_skill_digest": "wanted",
        "skill": {"files_verified": True, "digest": "other"},
    }
    row = SimpleNamespace(
        id="task",
        org_id="org",
        workspace_id="ws",
        user_id="user",
        conversation_id="cid",
        key=creation.key,
        state="allocated",
        generation=None,
        root_run_id=None,
        data=data,
    )

    async def admit() -> Any:
        return await admission.check_input(
            service,
            conv,
            actor_user_id="user",
            source_id=creation.key,
            intent=intent,
            creation=creation,
            target=None,
        )

    with patch.object(admission, "by_conversation", return_value=row):
        with pytest.raises(admission.ExecutionConflictError):
            await admit()
        data["skill"]["digest"] = "wanted"
        assert await admit() is row
        data.pop("brief_skill_digest")
        data["skill"].pop("digest")
        with pytest.raises(admission.ExecutionConflictError):
            await admit()
