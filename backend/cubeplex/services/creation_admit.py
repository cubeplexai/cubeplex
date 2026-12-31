"""Exclusive video input. The caller owns each short database transaction."""

from __future__ import annotations

import json
from hashlib import sha256
from typing import TYPE_CHECKING, Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from cubeplex.models.attachment import Attachment
from cubeplex.models.conversation import Conversation
from cubeplex.models.conversation_execution import ConversationExecutionAdmission
from cubeplex.repositories.background_task import ConversationExecutionAdmissionRepository
from cubeplex.services.conversation_execution import (
    ConversationExecutionService,
    ExecutionConflictError,
    ExecutionRevokedError,
    UserMessageIntent,
)
from cubeplex.services.creation_brief import freeze as freeze_brief
from cubeplex.services.creation_store import by_conversation, patch

if TYPE_CHECKING:
    from cubeplex.models.creation import Creation

Identifier = Annotated[str, Field(min_length=1, max_length=200, pattern=r"^[A-Za-z0-9_-]+$")]


class SearchScope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    task_id: str = Field(pattern=r"^sv2_[0-9a-f]{32}$")
    tenant_id: Identifier
    user_id: Identifier


class CreationIntent(BaseModel):
    """The caller can select only the versioned video contract, not arbitrary skills."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    key: Identifier
    schema_version: int = Field(ge=1, le=1)
    intent_digest: str = Field(min_length=1, max_length=200, pattern=r"^\S+$")
    kind: Literal["video"]
    skill: Literal["finance-report-video"]
    base_snapshot_id: Identifier | None = None
    required_roles: list[Literal["main", "cover", "subtitles"]] = Field(min_length=1, max_length=3)

    storyboard_review: bool | None = Field(default=None, exclude_if=lambda x: x is None)
    search_scope: SearchScope | None = Field(default=None, exclude_if=lambda x: x is None)

    # Keep the original v1 digest unchanged when no constraints were supplied.
    ratio: str | None = Field(
        default=None, pattern=r"^[1-9][0-9]{0,8}:[1-9][0-9]{0,8}$", exclude_if=lambda x: x is None
    )
    duration_seconds: float | None = Field(
        default=None, gt=0, allow_inf_nan=False, exclude_if=lambda x: x is None
    )
    audio_required: bool | None = Field(default=None, exclude_if=lambda x: x is None)
    loudness_lufs: float | None = Field(
        default=None, allow_inf_nan=False, exclude_if=lambda x: x is None
    )

    @model_validator(mode="after")
    def validate_roles(self) -> Self:
        if self.search_scope and not self.storyboard_review:
            raise ValueError("Search requires a reviewed creation")
        if "main" not in self.required_roles or len(set(self.required_roles)) != len(
            self.required_roles
        ):
            raise ValueError("video requires one main file and distinct delivery roles")
        return self


async def require_ordinary(session: AsyncSession, conversation_id: str) -> None:
    if await by_conversation(session, conversation_id) is not None:
        raise ExecutionConflictError("conversation is reserved for a creation")


def _request_digest(
    creation: CreationIntent,
    intent: UserMessageIntent,
    target: str | None,
) -> str:
    if target not in (None, "cloud_sandbox"):
        raise ExecutionConflictError("creation requires a cloud sandbox")
    if len(set(intent.attachment_ids)) != len(intent.attachment_ids):
        raise ExecutionConflictError("duplicate creation attachment")

    # Bind the upstream digest plus the locally observable request, including ID order.
    payload = creation.model_dump(mode="json")
    return sha256(
        json.dumps(
            {"creation": payload, "message": intent.model_dump(mode="json"), "target": target},
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()


async def check_input(
    service: ConversationExecutionService,
    conversation: Conversation,
    *,
    actor_user_id: str,
    source_id: str,
    intent: UserMessageIntent,
    creation: CreationIntent | None,
    target: str | None,
    freeze: bool = False,
) -> Creation | None:
    """Lock after the authorized conversation, both at freeze and at final admission."""
    row = await by_conversation(service.session, conversation.id, lock=True)
    if row is None:
        if creation is not None:
            raise ExecutionConflictError("creation requires an allocated conversation")
        return None
    if creation is None:
        raise ExecutionConflictError("creation intent required")
    if (
        row.org_id != service.org_id
        or row.workspace_id != service.workspace_id
        or row.user_id != actor_user_id
        or row.conversation_id != conversation.id
    ):
        raise LookupError("conversation not found")
    if row.key != source_id or row.key != creation.key:
        raise ExecutionConflictError("creation key does not match the message")
    if row.data.get("intent_digest", creation.intent_digest) != creation.intent_digest:
        raise ExecutionConflictError("creation digest differs from allocation")
    digest = _request_digest(creation, intent, target)
    if "intent" in row.data or "request_digest" in row.data:
        if (
            row.data.get("intent") != creation.model_dump(mode="json")
            or row.data.get("request_digest") != digest
            or row.data.get("attachment_ids") != list(intent.attachment_ids)
        ):
            raise ExecutionConflictError("creation input changed")
    elif not freeze or row.root_run_id is not None:
        raise ExecutionConflictError("missing frozen creation input")
    if row.root_run_id is None:
        if (
            row.state != "allocated"
            or row.data.get("input_generation", conversation.execution_generation)
            != conversation.execution_generation
            or conversation.execution_closed_at is not None
            or (row.generation is not None and row.generation != conversation.execution_generation)
        ):
            raise ExecutionConflictError("creation is no longer open for admission")
        skill = row.data.get("skill")
        if not freeze:
            from cubeplex.services.creation_release import proof

            try:
                proof(row)
            except ValueError as exc:
                raise ExecutionConflictError("creation preparation is incomplete") from exc
        if not freeze and (
            not isinstance(skill, dict)
            or skill.get("files_verified") is not True
            or (
                row.data.get("studio_request")
                and (
                    not row.data.get("brief_skill_digest")
                    or row.data.get("brief_skill_digest") != skill.get("digest")
                )
            )
            or not row.data.get("project")
        ):
            raise ExecutionConflictError("creation preparation is incomplete")
    return row


def creation_source(conversation_id: str, key: str) -> str:
    """Each exclusive conversation belongs to one actor; web keys are workspace-wide."""
    return f"creation:{conversation_id}:{key}"


async def freeze_input(
    service: ConversationExecutionService,
    *,
    conversation_id: str,
    actor_user_id: str,
    source_id: str,
    intent: UserMessageIntent,
    creation: CreationIntent,
    target: str | None,
) -> str | None:
    """Freeze once, or recover the original response without provisioning again."""
    conversation = await service._lock_authorized_conversation(conversation_id, actor_user_id)
    row = await check_input(
        service,
        conversation,
        actor_user_id=actor_user_id,
        source_id=source_id,
        creation=creation,
        intent=intent,
        target=target,
        freeze=True,
    )
    assert row is not None
    previous = await ConversationExecutionAdmissionRepository(
        service.session, org_id=service.org_id, workspace_id=service.workspace_id
    ).get_source(source_kind="user_message", source_id=creation_source(conversation.id, source_id))
    if row.root_run_id is not None:
        if (
            previous is None
            or not previous.run_id
            or previous.run_id != row.root_run_id
            or previous.conversation_id != conversation.id
            or previous.actor_user_id != actor_user_id
            or previous.execution_kind != "run"
            or previous.execution_generation != row.generation
            or previous.request_fingerprint != service._fingerprint(intent)
        ):
            raise ExecutionConflictError("unproven creation run binding")
        return previous.run_id
    if previous is not None or conversation.has_messages:
        raise ExecutionConflictError("creation requires an unused conversation and source")
    if intent.attachment_ids:
        attachments = await service.session.scalars(
            select(Attachment)
            .where(
                col(Attachment.id).in_(intent.attachment_ids),
                col(Attachment.org_id) == service.org_id,
                col(Attachment.workspace_id) == service.workspace_id,
                col(Attachment.conversation_id) == conversation_id,
                col(Attachment.uploader_user_id) == actor_user_id,
                col(Attachment.status).in_(("pending", "attached")),
            )
            .order_by(col(Attachment.id))
            .with_for_update()
        )
        if len(attachments.all()) != len(intent.attachment_ids):
            raise ExecutionConflictError("creation attachments are unavailable")
    if "intent" not in row.data:
        from cubeplex.services.creation_release import freeze
        from cubeplex.services.creation_skill import CreationSkillError

        try:
            frozen = await freeze(
                service.session, row, creation.base_snapshot_id, freeze_brief(intent.content)
            )
        except CreationSkillError as exc:
            raise ExecutionConflictError("creation release unavailable") from exc
        patch(
            row,
            intent=creation.model_dump(mode="json"),
            request_digest=_request_digest(creation, intent, target),
            attachment_ids=list(intent.attachment_ids),
            input_generation=conversation.execution_generation,
            **frozen,
        )
    return None


def bind_root(row: Creation, admission: ConversationExecutionAdmission) -> None:
    if row.root_run_id is not None or not admission.run_id:
        raise ExecutionConflictError("creation already has a root run")
    row.root_run_id = admission.run_id
    row.generation = admission.execution_generation
    row.state = "running"
    patch(row, admission_id=admission.id)
    if row.data.get("intent", {}).get("storyboard_review"):
        from cubeplex.services.storyboard_progress import record_stage_progress

        record_stage_progress(row, stage_key="script_data")


async def require_continuation(
    session: AsyncSession,
    conversation: Conversation,
    actor_user_id: str,
    admission: ConversationExecutionAdmission | None = None,
) -> None:
    """Only the bound run and durable background descendants may continue."""
    row = await by_conversation(session, conversation.id, lock=True)
    if row is None:
        return
    if (
        row.org_id != conversation.org_id
        or row.workspace_id != conversation.workspace_id
        or row.user_id != actor_user_id
        or not row.root_run_id
        or row.generation != conversation.execution_generation
        or row.state not in ("running", "waiting_input")
        or (
            admission is not None
            and admission.run_id != row.root_run_id
            and admission.source_kind != "background_task"
        )
    ):
        raise ExecutionRevokedError("creation is not live for this execution")
    from cubeplex.services.creation_execution_pin import validate
    from cubeplex.services.creation_release import proof

    try:
        proof(row)
        await validate(session, row)
    except ValueError as exc:
        raise ExecutionRevokedError("creation release unavailable") from exc
