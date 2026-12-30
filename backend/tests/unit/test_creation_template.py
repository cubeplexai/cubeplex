"""Real reservation and revival transactions. Synthetic receipts and provider, no I/O."""

from copy import deepcopy
from dataclasses import replace
from datetime import UTC, datetime
from importlib import import_module
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

from cubeplex.models import Creation
from cubeplex.models.user_sandbox import UserSandbox
from cubeplex.sandbox.manager import SandboxManager
from cubeplex.sandbox.providers.cubepod import CubePodProvider
from cubeplex.services import creation_brief as brief
from cubeplex.services import creation_execution_pin as pins
from cubeplex.services import creation_project as project
from cubeplex.services import creation_resume as resume
from cubeplex.services import creation_skill as skills
from cubeplex.services import creation_template as templates
from cubeplex.services.sandbox_policy import EffectivePolicy
from tests.unit.test_creation_execution_pin import scenario
from tests.unit.test_sandbox_manager_create import session_factory  # noqa: F401

DEFAULT = "desktop-default"
VIDEO = "video-runtime-v1"


def fixture(monkeypatch):
    row, admission, current, _, live, _ = scenario(monkeypatch)
    row.data.pop("project")
    row.data.update(
        studio_request="fixture theme",
        brief_skill_digest=current[0].content_hash,
        preparing={"token": "attempt", "until": datetime.now(UTC).timestamp() + 600},
    )
    monkeypatch.setenv(templates.TEMPLATE, VIDEO)
    return row, admission, live


@pytest.mark.parametrize("case", ["off", "provider", "other-key", "workspace", "no-theme", "skill"])
async def test_no_selection_without_studio_binding(monkeypatch, case):
    row, _, _ = fixture(monkeypatch)
    if case == "off":
        monkeypatch.delenv(templates.TEMPLATE)
    elif case == "workspace":
        monkeypatch.setenv(pins.SCOPE, "org/other/install-0")
    elif case == "other-key":
        row.key = "other"
    elif case == "no-theme":
        row.data.pop("studio_request")
    elif case == "skill":
        row.data["intent"]["skill"] = "ordinary"
    provider = "opensandbox" if case == "provider" else "cubepod"
    assert await templates.reserve_template(None, row, None, provider) is None


@pytest.mark.parametrize(
    "case", ["install", "unverified", "wrong-digest", "wrong-scope", "lost", "dependency"]
)
async def test_invalid_binding_denied_before_reserve(monkeypatch, case):
    row, _, live = fixture(monkeypatch)
    locked = deepcopy(row)
    if case == "install":
        monkeypatch.setenv(pins.SCOPE, "org/ws/install-other")
    elif case == "unverified":
        row.data["skill"]["files_verified"] = False
    elif case == "wrong-digest":
        monkeypatch.setenv(pins.ACTIVE, "sha256:" + "a" * 64)
    elif case == "wrong-scope":
        locked.data["mount_nonce"] = "other"
    elif case == "lost":
        locked.data["request_digest"] = "b" * 64
    elif case == "dependency":
        live.items = live.items[:-1]
    with pytest.raises((project.ProjectError, skills.CreationSkillError)):
        await templates.reserve_template(None, row, locked, "cubepod")


@pytest.mark.parametrize(
    "value", ["example/override:latest", "V", "-template", "bad-", "a" * 64, " "]
)
async def test_reject_invalid_template(monkeypatch, value):
    monkeypatch.setenv(templates.TEMPLATE, value)
    with pytest.raises(project.ProjectError, match="policy_denied"):
        await templates.project_policy(
            None,
            EffectivePolicy(DEFAULT),
            SimpleNamespace(default_image=DEFAULT),
            "p-" + "a" * 18,
            "org",
            "ws",
            "u",
            fresh=True,
            template=value,
        )


async def runtime(monkeypatch, factory, backend, row):
    mgr = SandboxManager(factory, backend)
    provider = CubePodProvider()
    monkeypatch.setattr(CubePodProvider, "default_image", property(lambda self: DEFAULT))
    policy = EffectivePolicy(
        DEFAULT,
        resource_cpu="3",
        resource_memory="5Gi",
        storage="18Gi",
        command_rules=[{"action": "deny"}],
    )
    monkeypatch.setattr(
        mgr, "_registry", SimpleNamespace(default=lambda: provider, get=lambda name: provider)
    )
    monkeypatch.setattr(mgr, "_volume_enabled", True)
    monkeypatch.setattr(mgr, "_resolve_policy", AsyncMock(return_value=policy))
    monkeypatch.setattr(mgr, "_apply_egress", AsyncMock())
    calls = []

    async def create(spec, *, on_created):
        calls.append(spec)
        guest = SimpleNamespace(
            id=f"guest-{len(calls)}",
            provider_name="cubepod",
            workdir="/workspace",
            close=AsyncMock(),
            ensure_workspace_owner=AsyncMock(),
        )
        await on_created(guest.id)
        return guest

    monkeypatch.setattr(provider, "create", create)
    monkeypatch.setattr(project, "_runtime", AsyncMock(return_value=(mgr, provider)))
    monkeypatch.setattr(project, "_guest", AsyncMock(return_value="ready"))
    monkeypatch.setattr(import_module("cubeplex.db.engine"), "async_session_maker", factory)
    monkeypatch.setattr(project, "_require_volume", AsyncMock())
    monkeypatch.setattr(project, "_parent", AsyncMock())
    monkeypatch.setattr(brief, "install", AsyncMock())
    monkeypatch.setattr(resume, "preflight", AsyncMock(return_value="pin_match"))
    locked = deepcopy(row.data)
    locked.pop("skill")
    locked["preparing"].update(provisioning=True, guarded=True, reserved=False)
    async with factory.begin() as session:
        session.add(
            Creation(
                id=row.id,
                org_id=row.org_id,
                workspace_id=row.workspace_id,
                user_id=row.user_id,
                key=row.key,
                conversation_id=row.conversation_id,
                data=locked,
            )
        )
    return mgr, policy, calls


@pytest.mark.parametrize("revise", [False, True])
async def test_fresh_pinned_then_lazy_recreate(
    monkeypatch,
    session_factory,  # noqa: F811
    mock_encryption_backend,
    revise,
):
    factory, _ = session_factory
    row, admission, _ = fixture(monkeypatch)
    if revise:
        row.data["intent"]["base_snapshot_id"] = "snap-" + "a" * 64
    mgr, policy, calls = await runtime(monkeypatch, factory, mock_encryption_backend, row)
    original = deepcopy(policy)
    scope = project.project_scope(row)
    assert pins.FIELD not in row.data
    row.data["project"] = await project.prepare_project(row)
    assert row.data["project"]["cubepod_template"] == VIDEO
    assert row.data["project"]["scope_id"] == scope
    row.data.pop("preparing")
    await pins.admit(None, row, admission)
    assert pins.proof(row)
    async with factory.begin() as session:
        box = await session.scalar(select(UserSandbox))
        assert box.image == VIDEO and box.status == "running"
        assert box.scope_id == scope
        dbrow = await session.get(Creation, row.id)
        assert dbrow.data["preparing"]["reserved"] and dbrow.data["preparing"]["instance_seen"]
        dbrow.data = row.data
        dbrow.state = "waiting_input"
        dbrow.generation = row.generation
        dbrow.root_run_id = row.root_run_id
        box.status = "terminated"
        box.sandbox_id = None
        box_id = box.id
    # Changing a tenant policy or removing the grant must not strand a claim.
    mgr._resolve_policy.return_value = replace(policy, default_image="tenant-custom")
    with pytest.raises(project.ProjectError, match="policy_denied"):
        await mgr.ensure_running(box_id)
    mgr._resolve_policy.return_value = policy
    monkeypatch.delenv(templates.TEMPLATE)
    with pytest.raises(project.ProjectError, match="policy_denied"):
        await mgr.ensure_running(box_id)
    async with factory() as session:
        assert (await session.get(UserSandbox, box_id)).status == "terminated"
    monkeypatch.setenv(templates.TEMPLATE, VIDEO)
    await mgr.ensure_running(box_id)
    assert len(calls) == 2 and policy == original
    for spec in calls:
        assert spec.image == VIDEO and spec.volume_key and spec.volume_key == calls[0].volume_key
        assert (spec.resource_cpu, spec.resource_memory, spec.storage) == ("3", "5Gi", "18Gi")
    async with factory.begin() as session:
        box = await session.get(UserSandbox, box_id)
        box.status = "failed"
        box.sandbox_id = None
        dbrow = await session.get(Creation, row.id)
        dbrow.data = {
            **dbrow.data,
            "project": {**dbrow.data["project"], "cubepod_template": "other"},
        }
    monkeypatch.setenv(templates.TEMPLATE, "other")
    with pytest.raises(skills.CreationSkillError):
        await mgr.ensure_running(box_id)
    assert len(calls) == 2


async def test_custom_policy_rejects_before_placeholder(
    monkeypatch,
    session_factory,  # noqa: F811
    mock_encryption_backend,
):
    factory, _ = session_factory
    row, _, _ = fixture(monkeypatch)
    mgr, policy, calls = await runtime(monkeypatch, factory, mock_encryption_backend, row)
    mgr._resolve_policy.return_value = replace(policy, default_image="tenant-custom")
    with pytest.raises(project.ProjectError, match="policy_denied"):
        await project.prepare_project(row)
    async with factory() as session:
        assert await session.scalar(select(UserSandbox)) is None
        assert not (await session.get(Creation, row.id)).data["preparing"]["reserved"]
    assert not calls


@pytest.mark.parametrize("scope", ["chat", "p-" + "a" * 18])
async def test_chat_or_legacy_does_not_inherit_template(
    monkeypatch,
    session_factory,  # noqa: F811
    mock_encryption_backend,
    scope,
):
    factory, _ = session_factory
    row, _, _ = fixture(monkeypatch)
    mgr, policy, calls = await runtime(monkeypatch, factory, mock_encryption_backend, row)
    mgr._resolve_policy.return_value = replace(policy, default_image="tenant-custom")
    await mgr.get_or_create(
        scope_type="conversation", scope_id=scope, org_id="org", workspace_id="ws", user_id="u"
    )
    assert len(calls) == 1 and calls[0].image == "tenant-custom"
