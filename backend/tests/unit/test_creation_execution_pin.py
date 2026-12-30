"""Synthetic receipts only, no network or pre-existing grant."""

from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from cubeplex.services import creation_execution_pin as pins
from cubeplex.services import creation_history as history
from cubeplex.services import creation_project as project
from cubeplex.services import creation_release as release
from cubeplex.services import creation_skill as skills
from cubeplex.skills.service import SkillCatalogService
from tests.unit.test_creation_history import setup


def scenario(monkeypatch):
    _, row, prior, latest, store = setup(monkeypatch)
    current = [prior, *latest[1:]]
    row.key = "studio-local"
    row.state = "allocated"
    row.revision = 5
    row.root_run_id = row.generation = None
    row.data.pop("delivery")
    row.data.update(
        skill=skills.receipt(current),
        mount_nonce="attempt",
        request_digest="a" * 64,
        attachment_ids=[],
        input_generation=0,
    )
    row.data["project"] = {"scope_id": project.project_scope(row), "binding": project._binding(row)}
    admission = SimpleNamespace(
        id="admitted",
        run_id="root",
        actor_user_id=row.user_id,
        workspace_id=row.workspace_id,
        org_id=row.org_id,
        execution_generation=0,
        conversation_id=row.conversation_id,
    )
    installed = [f"install-{i}" for i in range(len(current))]
    live = SimpleNamespace(items=current, installation=installed, row=row)

    async def lookup(db, item, *, lock):
        return live.items, live.installation

    monkeypatch.setattr(pins, "_installed", lookup)
    monkeypatch.setattr(
        pins, "_read", AsyncMock(side_effect=lambda item: (live.items, live.installation))
    )
    monkeypatch.setattr(project, "_lookup", AsyncMock(side_effect=lambda cid: live.row))
    monkeypatch.setattr(skills, "_resolve", AsyncMock(side_effect=lambda org, ws: live.items))
    monkeypatch.setattr(pins, "get_objectstore_client", lambda: store)
    monkeypatch.setenv(pins.SCOPE, "org/ws/install-0")
    monkeypatch.setenv(pins.ACTIVE, prior.content_hash)
    monkeypatch.delenv(pins.PREVIOUS, raising=False)
    return row, admission, current, latest, live, store


async def started(monkeypatch, themed=False):
    row, admission, current, latest, live, store = scenario(monkeypatch)
    if themed:
        row.data.update(studio_request="fixture theme", brief_skill_digest=current[0].content_hash)
    await pins.admit(None, row, admission)
    assert pins.FIELD in row.data and "fixture theme" not in str(row.data[pins.FIELD])
    skills.require_pin(row.data["skill"], await release.resolve(row))
    row.data["skill"] = skills.loaded_receipt(row.data["skill"], {"python": "3.12"})
    row.state = "waiting_input"
    monkeypatch.setenv(pins.ACTIVE, latest[0].content_hash)
    monkeypatch.setenv(pins.PREVIOUS, current[0].content_hash)
    live.items = latest
    return row, current, latest, live, store


@pytest.mark.parametrize("themed", [False, True])
async def test_upgraded_current_and_resumed_execution_never_borrow_each_others_pin(
    monkeypatch, themed
):
    row, current, latest, live, store = await started(monkeypatch, themed)
    before = deepcopy(row)
    await pins.validate(None, row)
    assert await release.resolve(row) == current
    assert await release.verify_delivery(row) == release.proof(row) is not None
    assert row == before
    monkeypatch.setattr(
        SkillCatalogService, "list_enabled_for_workspace", AsyncMock(return_value=latest)
    )
    catalog = release.scoped(row, SimpleNamespace(session=None, cache=None))
    assert await catalog.list_enabled_for_workspace("ws", org_id="org") == current
    with pytest.raises(skills.CreationSkillError):
        await catalog.fetch_skill_md(latest[0].skill_version_id)
    with pytest.raises(skills.CreationSkillError):
        await catalog.list_enabled_for_workspace("other", org_id="org")
    row.state = "running"
    row.revision += 1
    assert await release.resolve(row) == current
    live.items = current
    monkeypatch.setenv(pins.ACTIVE, current[0].content_hash)
    monkeypatch.delenv(pins.PREVIOUS)
    assert await release.resolve(row) == current


@pytest.mark.parametrize(
    "change",
    [
        "role",
        "installation",
        "uninstall",
        "scope",
        "workspace",
        "owner",
        "org",
        "root",
        "admission",
        "generation",
        "request",
        "pin",
        "brief",
        "attachment",
        "mount",
        "key",
        "missing",
        "later",
        "permission",
        "old",
        "dep",
        "object",
        "while_reading",
        "active",
        "cancel",
        "parent",
        "terminal",
        "same-skill-new-owner",
        "stale-live",
    ],
)
async def test_reject_drift_and_refuse_lost_authority(monkeypatch, change):
    row, current, latest, live, store = await started(monkeypatch, True)
    if change == "role":
        monkeypatch.setattr(
            pins, "_read", AsyncMock(side_effect=skills.CreationSkillError("revoked"))
        )
    if change == "installation":
        live.installation[0] = "reinstall"
    if change == "uninstall":
        live.installation.pop()
    if change == "scope":
        monkeypatch.delenv(pins.SCOPE)
    if change == "workspace":
        row.workspace_id = "foreign"
    if change == "owner":
        row.user_id = "foreign"
    if change == "org":
        row.org_id = "foreign"
    if change == "root":
        row.root_run_id = "reassigned"
    if change == "admission":
        row.data["admission_id"] = "other"
    if change == "generation":
        row.generation += 1
    if change == "request":
        row.data["request_digest"] = "f" * 64
    if change == "pin":
        row.data["skill"]["loaded"] = False
    if change == "brief":
        del row.data["studio_request"]
    if change == "attachment":
        row.data["attachment_ids"].append("changed")
    if change == "mount":
        row.data["mount_nonce"] = "replacement"
    if change == "key":
        row.key = "studio-other"
    if change == "missing":
        del row.data[pins.FIELD]
    if change == "later":
        live.row = deepcopy(row)
        live.row.state = "delivered"
    if change == "permission":
        monkeypatch.delenv(pins.PREVIOUS)
    if change == "old":
        monkeypatch.setattr(history, "_version", AsyncMock(return_value=latest[0]))
    if change == "dep":
        live.items[1] = replace(live.items[1], skill_version_id="wrong")
    if change == "object":
        store.data[current[0].storage_prefix + "SKILL.md"] += b"change"
    if change == "while_reading":
        read = store.read_exact

        async def revoke(key, size):
            monkeypatch.delenv(pins.PREVIOUS, raising=False)
            return await read(key, size)

        store.read_exact = revoke
    if change == "active":
        monkeypatch.setenv(pins.ACTIVE, current[0].content_hash)
    if change == "cancel":
        row.data["cancel"] = {"requested": True}
    if change == "parent":
        row.data["release_parent"] = ["a"]
    if change == "terminal":
        row.state = "delivered"
    if change == "same-skill-new-owner":
        live.items[0] = replace(latest[0], skill_id="other")
    if change == "stale-live":
        monkeypatch.setattr(pins, "_read", AsyncMock(return_value=(current, live.installation)))
    with pytest.raises(skills.CreationSkillError):
        await release.verify_delivery(row)


@pytest.mark.parametrize("state", ["delivered", "failed", "cancelled"])
async def test_terminal_never_resolves_old_or_grants_migration(monkeypatch, state):
    row, current, latest, live, store = await started(monkeypatch)
    row.state = state
    assert await release.resolve(row) == latest
    base = object()
    assert release.scoped(row, base) is base
    with pytest.raises(skills.CreationSkillError):
        skills.require_pin(row.data["skill"], await release.resolve(row))


@pytest.mark.parametrize(
    "change",
    [
        "upgrade",
        "new_install_id",
        "disable_binding",
        "deprecate",
        "remove_user",
        "remove_member",
        "tombstone",
        "shadow_private",
        "old_workspace",
        "lost_version",
        "archived",
        "dependency_reinstall",
    ],
)
async def test_real_workspace_effective_installation_and_revocation(
    sso_session, monkeypatch, change
):
    from datetime import UTC, datetime

    from cubeplex.models.membership import Membership
    from cubeplex.models.organization import Organization
    from cubeplex.models.skill import (
        OrgPreinstalledTombstone,
        OrgSkillInstall,
        Skill,
        SkillVersion,
        WorkspaceSkillBinding,
    )
    from cubeplex.models.user import User
    from cubeplex.models.workspace import Workspace

    db = sso_session
    installed = pins._installed
    row, admission, current, latest, live, store = scenario(monkeypatch)
    monkeypatch.setattr(pins, "_installed", installed)
    member = Membership(workspace_id="ws", user_id="u", role="member")
    user = User(id="u", email="test@example.invalid", hashed_password="fixture")
    ws = Workspace(id="ws", name="fixture", org_id="org")
    db.add_all([Organization(id="org", slug="studio", name="test"), ws, member, user])
    installs = []
    for idx, skill in enumerate(current):
        db.add(
            Skill(
                id=skill.skill_id,
                name=skill.name,
                description="fixture",
                source="uploaded",
                owner_org_id="org",
                current_version=skill.version,
            )
        )
        item = OrgSkillInstall(
            id=live.installation[idx],
            org_id="org",
            skill_id=skill.skill_id,
            workspace_id=None,
            auto_bind=True,
            installed_version=skill.version,
        )
        db.add(item)
        installs.append(item)
    for skill in [*current, latest[0]]:
        db.add(
            SkillVersion(
                id=skill.skill_version_id,
                skill_id=skill.skill_id,
                version=skill.version,
                description=skill.description,
                storage_prefix=skill.storage_prefix,
                content_hash=skill.content_hash,
            )
        )
    await db.flush()
    await pins.admit(db, row, admission)
    row.state = "waiting_input"
    row.data["skill"] = skills.loaded_receipt(row.data["skill"], {"os": "fixture"})
    main = await db.get(Skill, current[0].skill_id)
    main.current_version = latest[0].version
    installs[0].installed_version = latest[0].version
    monkeypatch.setenv(pins.ACTIVE, latest[0].content_hash)
    monkeypatch.setenv(pins.PREVIOUS, current[0].content_hash)
    await db.flush()
    assert (await installed(db, row, lock=True))[0] == latest
    if change == "upgrade":
        await pins.validate(db, row)
        other = deepcopy(row)
        other.id, other.key = "second", "studio-new-request"
        other.state, other.root_run_id, other.generation = "allocated", None, None
        del other.data[pins.FIELD]
        other.data.pop("admission_id")
        other.data["project"] = {
            "scope_id": project.project_scope(other),
            "binding": project._binding(other),
        }
        other.data["skill"] = skills.receipt(current)
        with pytest.raises(skills.CreationSkillError):
            await pins.admit(db, other, admission)
        other.data["skill"] = skills.receipt(latest)
        await pins.admit(db, other, admission)
        assert other.data["skill"]["digest"] == latest[0].content_hash
        return
    if change == "new_install_id":
        installs[0].id = "new"
    if change == "dependency_reinstall":
        installs[2].id = "new"
    if change == "disable_binding":
        db.add(
            WorkspaceSkillBinding(
                workspace_id="ws", org_id="org", org_skill_install_id=installs[0].id, enabled=False
            )
        )
    if change == "deprecate":
        main.deprecated_at = datetime.now(UTC)
    if change == "remove_user":
        user.is_active = False
    if change == "remove_member":
        await db.delete(member)
    if change == "tombstone":
        db.add(OrgPreinstalledTombstone(org_id="org", skill_id=current[0].skill_id))
    if change == "shadow_private":
        from sqlalchemy import text

        # SQLite ignores postgresql_where; recreate just the in-memory fixture's partial index.
        assert db.bind.dialect.name == "sqlite"
        await db.execute(text("drop index uq_org_skill_install_org_wide"))
        await db.execute(
            text(
                "create unique index uq_org_skill_install_org_wide on org_skill_installs(org_id,skill_id) where workspace_id is null"
            )
        )
        db.add(
            OrgSkillInstall(
                id="different",
                org_id="org",
                workspace_id="ws",
                skill_id=main.id,
                installed_version=latest[0].version,
            )
        )
    if change == "old_workspace":
        ws.org_id = "other"
    if change == "lost_version":
        installs[0].installed_version = "missing"
    if change == "archived":
        ws.archived_at = datetime.now(UTC)
    await db.flush()
    with pytest.raises(skills.CreationSkillError):
        await pins.validate(db, row)


@pytest.mark.parametrize(
    "change", ["prior", "replay", "scope", "ongoing", "prepared", "old_row", "owner", "commit"]
)
async def test_conditions_that_must_not_create_a_pin(monkeypatch, change):
    row, admission, current, latest, live, _ = scenario(monkeypatch)
    if change == "prior":
        live.items = latest
        monkeypatch.setenv(pins.ACTIVE, latest[0].content_hash)
        monkeypatch.setenv(pins.PREVIOUS, current[0].content_hash)
    if change == "replay":
        await pins.admit(None, row, admission)
    if change == "scope":
        monkeypatch.setenv(pins.SCOPE, "org/ws/new-install")
    if change == "ongoing":
        row.state = "running"
    if change == "prepared":
        row.data[pins.FIELD] = {"stamp": "invented"}
    if change == "old_row":
        row.data["skill"]["loaded"] = True
    if change == "owner":
        admission.actor_user_id = "someone-else"
    if change == "commit":
        monkeypatch.setenv(pins.ACTIVE, latest[0].content_hash)
    with pytest.raises(skills.CreationSkillError):
        await pins.admit(None, row, admission)


async def test_opt_in_is_private_and_distinct_from_granting_legacy(monkeypatch):
    row, admission, current, latest, live, _ = scenario(monkeypatch)
    monkeypatch.delenv(pins.SCOPE)
    await pins.admit(None, row, admission)
    assert pins.FIELD not in row.data and row.root_run_id == admission.run_id
    monkeypatch.setenv(pins.SCOPE, "org/ws/install-0")
    monkeypatch.setenv(pins.ACTIVE, latest[0].content_hash)
    monkeypatch.setenv(pins.PREVIOUS, current[0].content_hash)
    live.items = latest
    with pytest.raises(skills.CreationSkillError):
        await release.resolve(row)


async def test_activation_between_declaration_and_publish_keeps_the_same_proof(monkeypatch):
    row, current, latest, live, store = await started(monkeypatch)
    first = await release.verify_delivery(row)
    assert first
    live.items = current
    monkeypatch.setenv(pins.ACTIVE, current[0].content_hash)
    monkeypatch.delenv(pins.PREVIOUS)
    assert await release.verify_delivery(row) == first


async def test_many_waiters_resume_independently_without_counting_or_scanning(monkeypatch):
    import asyncio

    sample, template, current, latest, live, store = scenario(monkeypatch)
    tasks = {}
    for i in range(37):
        row = deepcopy(sample)
        row.id = f"task-{i}"
        row.key = f"studio-task-{i}"
        row.conversation_id = f"conversation-{i}"
        row.data["mount_nonce"] = f"attempt-{i}"
        row.data["project"] = {
            "scope_id": project.project_scope(row),
            "binding": project._binding(row),
        }
        admission = deepcopy(template)
        admission.conversation_id = row.conversation_id
        admission.id, admission.run_id = f"admit-{i}", f"run-{i}"
        if i % 3 == 1:
            row.data.update(studio_request="fixed", brief_skill_digest=current[0].content_hash)
        elif i % 3 == 2:
            row.data["attachment_ids"] = [f"image-{i}"]
        await pins.admit(None, row, admission)
        row.data["skill"] = skills.loaded_receipt(row.data["skill"], {"os": "fixture"})
        row.state = "waiting_input"
        tasks[row.conversation_id] = row
    monkeypatch.setattr(project, "_lookup", AsyncMock(side_effect=tasks.__getitem__))
    monkeypatch.setenv(pins.ACTIVE, latest[0].content_hash)
    monkeypatch.setenv(pins.PREVIOUS, current[0].content_hash)
    live.items = latest
    first, second, *others = tasks.values()
    first.state = "delivered"
    second.data["execution_pin_v1"] = deepcopy(first.data["execution_pin_v1"])
    with pytest.raises(skills.CreationSkillError):
        await release.resolve(second)
    assert await release.resolve(first) == latest
    actual = await asyncio.gather(*(release.resolve(row) for row in others))
    assert len(actual) == 35 and all(v == current for v in actual)


async def test_no_switch_between_database_and_completing_admission(monkeypatch):
    row, admission, current, latest, live, _ = scenario(monkeypatch)
    monkeypatch.setenv(pins.SCOPE, "org/ws/wrong-id")
    before = deepcopy(row)
    with pytest.raises(skills.CreationSkillError):
        await pins.admit(None, row, admission)
    assert row == before
