"""Server-only, admission-time skill pins. No backfill, history lookup by caller or roster."""

from __future__ import annotations

import os
import re
from typing import TYPE_CHECKING

from sqlalchemy import or_, select
from sqlmodel import col

from cubeplex.models.membership import Membership
from cubeplex.models.skill import OrgSkillInstall, WorkspaceSkillBinding
from cubeplex.models.user import User
from cubeplex.objectstore import get_objectstore_client
from cubeplex.services import creation_brief as brief
from cubeplex.services import creation_history as history
from cubeplex.services import creation_project as project
from cubeplex.services import creation_skill as skills

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from cubeplex.models.conversation_execution import ConversationExecutionAdmission
    from cubeplex.models.creation import Creation
    from cubeplex.skills.service import ResolvedSkill

FIELD = "execution_pin_v1"
SCOPE = "STUDIO_EXECUTION_INSTALL"
ACTIVE = "STUDIO_BRIEF_SKILL_DIGEST"
PREVIOUS = "STUDIO_EXECUTION_CONTINUE"
LIVE = ("running", "waiting_input")


def require(condition: object) -> None:
    if not condition:
        raise skills.CreationSkillError("creation_execution_pin_denied")


def _scope(row: Creation) -> bool:
    scope = os.environ.get(SCOPE, "")
    return scope.startswith(f"{row.org_id}/{row.workspace_id}/") and row.key.startswith("studio-")


def _stamp(row: Creation, installs: list[str]) -> str:
    """Digest only server-verified immutable fields. Loading may add verified runtime metadata."""
    d = row.data
    require(
        _scope(row)
        and isinstance(installs, list)
        and len(installs) == 1 + len(skills.DEPENDENCIES)
        and all(isinstance(v, str) and v for v in installs)
        and len(set(installs)) == len(installs)
        and os.environ.get(SCOPE) == f"{row.org_id}/{row.workspace_id}/{installs[0]}"
        and row.root_run_id
        and d.get("admission_id")
        and d.get("mount_nonce")
        and type(d.get("input_generation")) is int
        and d["input_generation"] == row.generation
        and re.fullmatch("[0-9a-f]{64}", d.get("request_digest", ""))
        and d["intent"]["skill"] == skills.MAIN
        and d["skill"].get("files_verified") is True
        and "release_revision" not in d
        and "release_parent" not in d
    )
    brief.current(row)
    project.creation_mode(row)
    fields = (
        "admission_id",
        "mount_nonce",
        "request_digest",
        "intent",
        "input_generation",
        "attachment_ids",
        "project",
        "studio_request",
        "brief_skill_digest",
    )
    return project._digest(
        project._encode(
            [
                row.org_id,
                row.workspace_id,
                row.user_id,
                row.id,
                row.key,
                row.conversation_id,
                row.root_run_id,
                row.generation,
                installs,
                {k: d[k] for k in fields if k in d},
                history._stable(d["skill"]),
            ]
        )
    )


def proof(row: Creation) -> str | None:
    """Synchronous checks for a locked creation. Never revive terminal rows."""
    if FIELD not in row.data and not os.environ.get(SCOPE):
        return None
    if row.state not in LIVE:
        return None
    try:
        d = row.data
        if FIELD not in d:
            # Legacy rows gain no eligibility, even when a previous digest is allowed.
            if _scope(row):
                require(d["skill"]["digest"] == os.environ.get(ACTIVE))
            return None
        require(not any(d.get(k) for k in ("cancel", "failure", "delivery", "cleanup_pending")))
        stamp = _stamp(row, d[FIELD]["installs"])
        require(d[FIELD]["stamp"] == stamp)
        active = os.environ.get(ACTIVE)
        digest = d["skill"]["digest"]
        require(
            active
            and digest
            and (digest == active or digest in os.environ.get(PREVIOUS, "").split(","))
        )
        return project._digest(project._encode([stamp, d["skill"]]))
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise skills.CreationSkillError("creation_execution_pin_denied") from exc


async def _installed(
    db: AsyncSession, row: Creation, *, lock: bool
) -> tuple[list[ResolvedSkill], list[str]]:
    # Reuse the catalogue's workspace precedence and all current enablement checks.
    user = await db.get(User, row.user_id, populate_existing=True)
    member = await db.get(Membership, (row.user_id, row.workspace_id), populate_existing=True)
    require(user and user.is_active and user.deletion_pending_at is None and member)
    pin = row.data["skill"]
    ids = [pin["skill_id"], *(item["skill_id"] for item in pin["dependencies"])]
    require(len(ids) == len(set(ids)) == 1 + len(skills.DEPENDENCIES))
    stmt = (
        select(OrgSkillInstall)
        .where(
            col(OrgSkillInstall.org_id) == row.org_id,
            col(OrgSkillInstall.skill_id).in_(ids),
            or_(
                col(OrgSkillInstall.workspace_id).is_(None),
                col(OrgSkillInstall.workspace_id) == row.workspace_id,
            ),
        )
        .order_by(col(OrgSkillInstall.id))
        .execution_options(populate_existing=True)
    )
    if lock:
        stmt = stmt.with_for_update(read=True)
    found = {(i.skill_id, i.workspace_id): i for i in await db.scalars(stmt)}
    current = await skills.resolve_in_session(db, row.org_id, row.workspace_id)
    require([s.skill_id for s in current] == ids)
    installs = []
    for skill in current:
        item = found.get((skill.skill_id, row.workspace_id)) or found.get((skill.skill_id, None))
        if not item or item.installed_version != skill.version:
            raise skills.CreationSkillError("creation_install_unavailable")
        installs.append(item.id)
    # Private installs take precedence but an explicit local disable still wins here.
    disabled = select(WorkspaceSkillBinding).where(
        col(WorkspaceSkillBinding.workspace_id) == row.workspace_id,
        col(WorkspaceSkillBinding.org_id) == row.org_id,
        col(WorkspaceSkillBinding.org_skill_install_id).in_(installs),
    )
    if lock:
        disabled = disabled.with_for_update(read=True)
    require(all(entry.enabled is True for entry in await db.scalars(disabled)))
    return current, installs


async def require_current(db: AsyncSession, row: Creation) -> list[str]:
    """Same locked install check at guarded reservation and run admission."""
    current, installs = await _installed(db, row, lock=True)
    skills.require_pin(row.data["skill"], current)
    require(
        installs
        and os.environ.get(SCOPE) == f"{row.org_id}/{row.workspace_id}/{installs[0]}"
        and current[0].content_hash == os.environ.get(ACTIVE)
        and re.fullmatch(r"sha256:[0-9a-f]{64}", current[0].content_hash)
    )
    return installs


async def admit(db: AsyncSession, row: Creation, admission: ConversationExecutionAdmission) -> None:
    """Within the original authorization and creation lock. No separate writes or object I/O."""
    from cubeplex.services.creation_admit import bind_root
    from cubeplex.services.creation_release import APPROVED

    if not _scope(row):
        bind_root(row, admission)
        return
    require(
        row.state == "allocated"
        and row.root_run_id is None
        and FIELD not in row.data
        and (row.org_id, row.workspace_id) not in APPROVED
        and (row.org_id, row.workspace_id, row.user_id, row.conversation_id)
        == (
            admission.org_id,
            admission.workspace_id,
            admission.actor_user_id,
            admission.conversation_id,
        )
        and row.data["skill"].get("loaded") is False
    )
    installs = await require_current(db, row)
    bind_root(row, admission)
    # Same row, same transaction and revision as bind_root. Never sign an already admitted row.
    row.data = {**row.data, FIELD: {"installs": list(installs), "stamp": _stamp(row, installs)}}


def _check(row: Creation, items: list[ResolvedSkill], installs: list[str]) -> None:
    require(
        proof(row)
        and row.data[FIELD]["installs"] == installs
        and items[0].content_hash == os.environ.get(ACTIVE)
        and row.data["skill"]["skill_id"] == items[0].skill_id
        and row.data["skill"]["canonical_name"] == items[0].name
        and row.data["skill"]["dependencies"] == skills.receipt(items)["dependencies"]
    )


async def validate(db: AsyncSession, row: Creation) -> None:
    if proof(row):
        _check(row, *await _installed(db, row, lock=True))


async def _read(row: Creation) -> tuple[list[ResolvedSkill], list[str]]:
    from cubeplex.db.engine import async_session_maker

    async with async_session_maker() as db:
        return await _installed(db, row, lock=False)


async def pick(
    row: Creation, *, objects: bool = False
) -> tuple[list[ResolvedSkill], list[ResolvedSkill]]:
    """The only historical version selector is the exact, server-pinned, live task."""
    stamp = proof(row)
    require(stamp)
    current, installs = await _read(row)
    _check(row, current, installs)
    pin = row.data["skill"]
    main = current[0]
    if main.content_hash != pin["digest"]:
        main = await history._version(main.skill_id, pin["skill_version_id"], row.org_id)
    chosen = [main, *current[1:]]
    require(
        skills.resolve_skills(chosen, org_id=row.org_id, org_slug=current[0].name.split(":")[0])
        == chosen
    )
    skills.require_pin(pin, chosen)
    if objects:
        require(pin.get("loaded") is True and pin.get("sandbox_verified") is True)
        async with get_objectstore_client().read_session() as reader:
            for item in chosen:
                await history._verify_batch(reader, item)
        require(await _read(row) == (current, installs))
    fresh = await project._lookup(row.conversation_id)
    require(fresh and proof(fresh) == stamp and proof(row) == stamp)
    return chosen, current
