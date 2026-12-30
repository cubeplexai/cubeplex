"""Task-scoped continuation of an approved release, subject to the live installation."""

from __future__ import annotations

import json
from dataclasses import dataclass
from types import MappingProxyType
from typing import TYPE_CHECKING, Any

from sqlalchemy import select
from sqlmodel import col

from cubeplex.models.creation import Creation
from cubeplex.services import creation_execution_pin as execution_pin
from cubeplex.services import creation_skill as skills
from cubeplex.skills.service import ResolvedSkill, SkillCatalogService

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


@dataclass(frozen=True)
class Policy:
    revision: str
    active: ResolvedSkill
    retained: ResolvedSkill
    dependencies: tuple[ResolvedSkill, ...]


# Closed by default. The server operator must review both immutable identities.
APPROVED: MappingProxyType[tuple[str, str], Policy] = MappingProxyType({})


def check(ok: object) -> None:
    if not ok:
        raise skills.CreationSkillError("creation_release_denied")


def policy(row: Creation) -> Policy | None:
    grant = APPROVED.get((row.org_id, row.workspace_id))
    if row.data.get("release_revision") is not None:
        check(grant and grant.revision == row.data["release_revision"])
    if grant and row.data.get("studio_request"):
        check(
            grant.revision
            and grant.active.skill_id == grant.retained.skill_id
            and grant.active.name == grant.retained.name
            and grant.active.skill_version_id != grant.retained.skill_version_id
            and grant.active.version != grant.retained.version
            and grant.active.content_hash != grant.retained.content_hash
        )
        return grant
    check(row.data.get("release_revision") is None)
    return None


def matches(pin: dict[str, Any], grant: Policy) -> bool:
    return all(
        pin.get(k) == v
        for k, v in skills.receipt([grant.retained, *grant.dependencies]).items()
        if k != "loaded"
    )


async def freeze(
    db: AsyncSession, row: Creation, base: str | None, brief: dict[str, Any]
) -> dict[str, Any]:
    grant = APPROVED.get((row.org_id, row.workspace_id))
    if not grant:
        return brief
    if not brief:
        check(not row.key.startswith("studio-"))
        return brief
    check(brief["brief_skill_digest"] == grant.active.content_hash)
    frozen = {**brief, "release_revision": grant.revision}
    if not base:
        return frozen
    # Only select the version for this owner's unique delivery. The existing
    # history and mount checks still verify the immutable manifest independently.
    stmt = select(Creation).where(
        col(Creation.org_id) == row.org_id,
        col(Creation.workspace_id) == row.workspace_id,
        col(Creation.user_id) == row.user_id,
        col(Creation.state) == "delivered",
        col(Creation.data)["delivery"]["snapshot_id"].as_string() == base,
    )
    source = (await db.execute(stmt)).scalar_one_or_none()
    if source is None:
        raise skills.CreationSkillError("creation_release_denied")
    check(
        source.id != row.id
        and source.conversation_id != row.conversation_id
        and (source.org_id, source.workspace_id, source.user_id)
        == (row.org_id, row.workspace_id, row.user_id)
        and source.state == "delivered"
        and source.data["delivery"]["snapshot_id"] == base
        and source.data["delivery"].get("checks") == "passed"
        and source.data["intent"]["skill"] == skills.MAIN
        and source.data.get("studio_request")
        and source.data.get("brief_skill_digest") == source.data["skill"]["digest"]
    )
    if matches(source.data["skill"], grant):
        frozen["brief_skill_digest"] = grant.retained.content_hash
        frozen["release_parent"] = [source.id, source.conversation_id, base]
    else:
        skills.require_pin(source.data["skill"], [grant.active, *grant.dependencies])
    return frozen


async def _prove_source(row: Creation, grant: Policy) -> None:
    from cubeplex.services import creation_history as history
    from cubeplex.services import creation_project as p

    if row.state == "delivered":
        version = row.data["delivery"]["snapshot_id"]
    else:
        version = p._base(row)
    old = await history._version(
        grant.retained.skill_id, grant.retained.skill_version_id, row.org_id
    )
    check(old == grant.retained)
    ids: set[str] = set()
    conversations: set[str] = set()
    depth = 0
    check(version)
    while version:
        check(depth < 64)
        check(version and p._VERSION.fullmatch(version))
        manifest = json.loads(await p._read(p._prefix(row), version.removeprefix("snap-")))
        source = await p._lookup(manifest["conversation_id"])
        if source is None:
            raise skills.CreationSkillError("creation_release_denied")
        check(
            source.state == "delivered"
            and p._owner(source) == p._owner(row)
            and source.id == manifest["source_id"]
            and source.conversation_id == manifest["conversation_id"]
            and source.data.get("studio_request")
            and not source.data.get("failure")
            and not source.data.get("cancel")
            and source.data["brief_skill_digest"] == grant.retained.content_hash
            and source.data["intent"]["skill"] == skills.MAIN
            and p._base(source) == manifest["parent"]
        )
        if depth == 0 and row.state == "delivered":
            check((row.id, row.conversation_id) == (source.id, source.conversation_id))
        else:
            check(row.id != source.id and row.conversation_id != source.conversation_id)
            if depth == 0:
                check(row.data["release_parent"] == [source.id, source.conversation_id, version])
        check(source.id not in ids and source.conversation_id not in conversations)
        ids.add(source.id)
        conversations.add(source.conversation_id)
        p._check_binding(source)
        pin = source.data["skill"]
        check(
            matches(pin, grant)
            and history._stable(pin) == history._stable(manifest["skill"])
            and all(
                item.get(k) is True
                for item in [pin, manifest["skill"]]
                for k in ("loaded", "sandbox_verified", "files_verified")
            )
        )
        delivery = source.data["delivery"]
        check(
            delivery["id"] and delivery["checks"] == "passed" and delivery["snapshot_id"] == version
        )
        (main,) = [f for f in delivery["files"] if f["role"] == "main"]
        files = manifest["files"]
        project_pin = p._project_pin(source, files, main)
        check(
            delivery["project_pin"] == project_pin == manifest["project_pin"]
            and files[project_pin["path"]][:2] == [main["bytes"], main["sha256"]]
        )
        if depth == 0:
            p._require_editable_source(files)
        depth += 1
        version = p._base(source)


async def pick(row: Creation, grant: Policy, current: list[ResolvedSkill]) -> list[ResolvedSkill]:
    check(current == [grant.active, *grant.dependencies])
    digest = row.data.get("brief_skill_digest")
    if digest == grant.active.content_hash:
        check(not row.data.get("release_parent"))
        return current
    check(digest == grant.retained.content_hash)
    pin = row.data.get("skill")
    if row.state == "delivered":
        check(
            pin and matches(pin, grant) and row.data.get("delivery", {}).get("checks") == "passed"
        )
    else:
        check(
            row.data.get("release_revision") == grant.revision
            and row.data["intent"].get("base_snapshot_id")
        )
        if pin is not None:
            check(matches(pin, grant))
    await _prove_source(row, grant)
    result = [grant.retained, *current[1:]]
    return skills.resolve_skills(
        result, org_id=row.org_id, org_slug=grant.active.name.split(":")[0]
    )


class ScopedCatalog(SkillCatalogService):
    def __init__(self, base: SkillCatalogService, row: Creation):
        super().__init__(session=base.session, cache=base.cache)
        self.row = row

    async def _authorized(self, vid: str) -> ResolvedSkill:
        row = self.row
        enabled = await self.list_enabled_for_workspace(row.workspace_id, org_id=row.org_id)
        matches = [item for item in enabled if item.skill_version_id == vid]
        check(len(matches) == 1)
        return matches[0]

    async def fetch_skill_md(self, skill_version_id: str) -> str:
        await self._authorized(skill_version_id)
        return await super().fetch_skill_md(skill_version_id)

    async def list_files_for_sandbox_sync(
        self, skill_version_id: str, *, storage_prefix: str
    ) -> list[tuple[str, bytes]]:
        item = await self._authorized(skill_version_id)
        check(storage_prefix == item.storage_prefix)
        return await super().list_files_for_sandbox_sync(
            skill_version_id, storage_prefix=storage_prefix
        )

    async def list_enabled_for_workspace(
        self, workspace_id: str, *, org_id: str
    ) -> list[ResolvedSkill]:
        row = self.row
        check((row.org_id, row.workspace_id) == (org_id, workspace_id))
        grant = policy(row)
        enabled = await super().list_enabled_for_workspace(workspace_id, org_id=org_id)
        if grant:
            chosen = await resolve(row)
            live = [grant.active, *grant.dependencies]
        else:
            chosen, live = await execution_pin.pick(row)
        check(
            skills.resolve_skills(enabled, org_id=org_id, org_slug=live[0].name.split(":")[0])
            == live
        )
        return [chosen[0] if item.skill_id == live[0].skill_id else item for item in enabled]


def scoped(row: Creation, catalog: SkillCatalogService | None) -> SkillCatalogService | None:
    if catalog is None or not (policy(row) or execution_pin.proof(row)):
        return catalog
    return ScopedCatalog(catalog, row)


async def resolve(row: Creation) -> list[ResolvedSkill]:
    if execution_pin.proof(row):
        check(not policy(row))
        return (await execution_pin.pick(row))[0]
    current = await skills._resolve(row.org_id, row.workspace_id)
    grant = policy(row)
    if not grant:
        return current
    try:
        return await pick(row, grant, current)
    except skills.CreationSkillError:
        raise
    except Exception as exc:
        raise skills.CreationSkillError("creation_release_denied") from exc


def proof(row: Creation) -> str | None:
    """A synchronous fence for locked transitions. No object reads under locks."""
    import hashlib

    from cubeplex.services.creation_brief import current

    try:
        stamp = execution_pin.proof(row)
        if stamp:
            check(not policy(row))
            return stamp
        if current(row) is None:
            if APPROVED and (row.org_id, row.workspace_id) in APPROVED:
                check(not row.key.startswith("studio-"))
            return None
        grant = policy(row)
        if grant:
            pin = row.data["skill"]
            if row.data["brief_skill_digest"] == grant.active.content_hash:
                check(not row.data.get("release_parent"))
                skills.require_pin(pin, [grant.active, *grant.dependencies])
            else:
                parent = row.data.get("release_parent")
                check(
                    matches(pin, grant)
                    and row.data.get("release_revision") == grant.revision
                    and isinstance(parent, list)
                    and len(parent) == 3
                    and all(parent)
                    and parent[2] == row.data["intent"].get("base_snapshot_id")
                )
        elif row.data.get("release_parent"):
            check(False)
        names = (
            "studio_request",
            "brief_skill_digest",
            "release_revision",
            "release_parent",
            "intent",
            "skill",
            "project",
            "mount_nonce",
        )
        blob = json.dumps(
            [
                row.id,
                row.org_id,
                row.workspace_id,
                row.user_id,
                row.conversation_id,
                {k: row.data.get(k) for k in names},
            ],
            allow_nan=False,
            sort_keys=True,
        )
        return hashlib.sha256(blob.encode()).hexdigest()
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        raise skills.CreationSkillError("creation_release_binding_lost") from exc


async def verify_delivery(row: Creation) -> str | None:
    stamp = proof(row)
    if execution_pin.FIELD in row.data:
        check(stamp)
        await execution_pin.pick(row, objects=True)
        check(proof(row) == stamp)
    elif stamp is not None and policy(row):
        pin = row.data["skill"]
        check(pin.get("loaded") is True and pin.get("sandbox_verified") is True)
        items = await resolve(row)
        skills.require_pin(row.data["skill"], items)
        check(proof(row) == stamp)
    return stamp
