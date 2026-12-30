"""Read-only history preflight. This is not a sandbox loader or a restore grant."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from cubeplex.models.skill import Skill, SkillVersion
from cubeplex.services import creation_project as project
from cubeplex.services import creation_skill as skills
from cubeplex.skills.service import ResolvedSkill

if TYPE_CHECKING:
    from cubeplex.models.creation import Creation
    from cubeplex.objectstore.client import ObjectReadSession


@dataclass(frozen=True)
class HistoricalPackage:
    name: str
    version: str
    version_id: str
    content_hash: str


@dataclass(frozen=True)
class HistoryEvidence:
    packages: tuple[HistoricalPackage, ...]
    matches_active: bool
    # Only matching pins may proceed through the existing runtime guards.
    # This decision never replaces _parent, _restore, or pin_skill.
    requires_migration: bool


def _stable(pin: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in pin.items() if k not in {"runtime", "loaded", "sandbox_verified"}}


async def _version(sid: str, vid: str, org: str) -> ResolvedSkill:
    from sqlalchemy import text

    from cubeplex.db.engine import async_session_maker

    async with async_session_maker() as db:
        await db.execute(text("SET TRANSACTION READ ONLY"))
        skill = await db.get(Skill, sid)
        version = await db.get(SkillVersion, vid)
        if (
            not skill
            or skill.deprecated_at is not None
            or not version
            or version.skill_id != sid
            or skill.id != sid
            or version.id != vid
            or skill.owner_org_id != (org if ":" in skill.name else None)
        ):
            raise skills.CreationSkillError("history_version_unavailable")
        return ResolvedSkill(
            skill_id=skill.id,
            skill_version_id=version.id,
            name=skill.name,
            description=version.description,
            version=version.version,
            storage_prefix=version.storage_prefix,
            entry_file=version.entry_file,
            content_hash=version.content_hash,
        )


async def inspect_parent(row: Creation) -> HistoryEvidence:
    """Only call with an authorized creation row loaded by the service.

    No user-supplied version IDs, owner overrides, installation changes, or
    fallback to the active package. Historical files are verified as bytes
    and never returned or executed. Re-read on each attempt.
    """
    try:
        return await _inspect(row)
    except (skills.CreationSkillError, project.ProjectError):
        raise
    except Exception as exc:
        raise skills.CreationSkillError("history_unavailable") from exc


async def _inspect(row: Creation) -> HistoryEvidence:
    version = project._base(row)
    if not version or row.data["intent"].get("skill") != skills.MAIN:
        raise project.ProjectError("history_base_required")
    from cubeplex.services.creation_release import resolve

    current = await resolve(row)
    active = skills.receipt(current)
    if "skill" in row.data:
        skills.require_pin(row.data["skill"], current)
    if row.data.get("studio_request") and row.data.get("brief_skill_digest") != active["digest"]:
        raise skills.CreationSkillError("history_brief_mismatch")

    raw = await project._read(project._prefix(row), version.removeprefix("snap-"))
    doc = json.loads(raw)
    source = await project._lookup(doc["conversation_id"])
    if (
        source is None
        or source.id != doc["source_id"]
        or source.conversation_id != doc["conversation_id"]
        or source.conversation_id == row.conversation_id
        or source.id == row.id
        or project._owner(source) != project._owner(row)
        or source.state != "delivered"
        or source.data["delivery"]["snapshot_id"] != version
        or source.data["intent"].get("skill") != skills.MAIN
    ):
        raise project.ProjectError("project_source_unavailable")
    return await verify_source(source, doc, current)


async def _verify_batch(reader: ObjectReadSession, skill: ResolvedSkill) -> None:
    """Read bounded groups, rejecting changed inventory and verifying every file."""
    items = []
    seen: set[str] = set()
    total = 0
    for key, size in await reader.list_sizes(skill.storage_prefix):
        rel = key.removeprefix(skill.storage_prefix)
        if not rel:
            continue
        skills._require_package_path(skill, key, rel)
        if rel in seen or type(size) is not int or size < 0:
            raise skills.CreationSkillError("invalid_package_inventory")
        seen.add(rel)
        total += size
        if total > skills.MAX_TOTAL_BYTES:
            raise skills.CreationSkillError("creation_skill_package_too_large")
        items.append((key, rel, size))
    files: dict[str, bytes] = {}
    width = 4
    for offset in range(0, len(items), width):
        async with asyncio.TaskGroup() as group:
            downloads = {
                rel: group.create_task(reader.read_exact(key, size))
                for key, rel, size in items[offset : offset + width]
            }
        files.update({rel: task.result() for rel, task in downloads.items()})
    await skills.verify_package(skill, files)


async def verify_source(
    source: Creation, doc: dict[str, Any], current: list[ResolvedSkill]
) -> HistoryEvidence:
    """Verify package history for an already-authorized and bound source."""
    active = skills.receipt(current)
    pin = doc["skill"]
    if not all(
        pin.get(k) is True for k in ("files_verified", "loaded", "sandbox_verified")
    ) or _stable(pin) != _stable(source.data["skill"]):
        raise skills.CreationSkillError("history_pin_mismatch")
    # Only the main version may vary. Never silently change a dependency or
    # accept a similarly named replacement belonging to another workspace.
    if (
        pin["dependencies"] != active["dependencies"]
        or pin["canonical_name"] != active["canonical_name"]
        or pin["name"] != skills.MAIN
        or pin["skill_id"] != active["skill_id"]
    ):
        raise skills.CreationSkillError("history_scope_changed")
    old = await _version(pin["skill_id"], pin["skill_version_id"], source.org_id)
    exact = [old, *current[1:]]
    org_slug, sep, slug = current[0].name.partition(":")
    if not sep or slug != skills.MAIN:
        raise skills.CreationSkillError("history_scope_changed")
    resolved = skills.resolve_skills(exact, org_id=source.org_id, org_slug=org_slug)
    if _stable(pin) != _stable(skills.receipt(resolved)):
        raise skills.CreationSkillError("history_pin_mismatch")
    async with skills.get_objectstore_client().read_session() as reader:
        for item in resolved:
            await _verify_batch(reader, item)
    # Repeat the live authorization check after object reads. No cached grants.
    from cubeplex.services.creation_release import resolve

    if skills.receipt(await resolve(source)) != active:
        raise skills.CreationSkillError("history_binding_changed")
    same = _stable(pin) == _stable(active)
    return HistoryEvidence(
        tuple(
            HistoricalPackage(s.name, s.version, s.skill_version_id, s.content_hash)
            for s in resolved
        ),
        matches_active=same,
        requires_migration=not same,
    )
