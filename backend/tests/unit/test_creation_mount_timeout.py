from time import time
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest

from cubeplex.services import creation_recovery as recovery


@pytest.mark.parametrize(
    "change",
    [
        "expired",
        "busy",
        "admitted",
        "active",
        "updated",
        "gone",
        "seen",
        "live",
        "cancel",
        "run",
        "usage",
        "skill",
        "project",
        "manual_hold",
        "dispatch_count",
        "other",
        "nonce",
        "reserved",
        "stopping",
        "generation",
        "no_deadline",
        "bool_deadline",
        "string_deadline",
        "no_guard",
        "no_provision",
        "new_lease",
        "delivery",
        "cleanup_pending",
        "already_failed",
    ],
)
async def test_expired_start(monkeypatch, change):
    lease = {
        "token": "t",
        "until": time() - 60,
        "guarded": True,
        "provisioning": True,
        "reserved": True,
    }
    data = {"intent": {"skill": "finance-report-video"}, "mount_nonce": "t", "preparing": lease}
    row = NS(
        state="allocated",
        revision=5,
        generation=None,
        root_run_id=None,
        data=data,
        id="i",
        conversation_id="c",
        workspace_id="w",
        org_id="o",
        user_id="u",
    )
    db = NS(scalar=AsyncMock(return_value=1 if change == "admitted" else None))

    async def lock(*args, **kwargs):
        assert kwargs.get("lock")
        if change == "updated":
            row.revision += 1
        if change == "new_lease":
            row.data["preparing"] = {**lease, "token": "next"}
        return None if change == "gone" else row

    monkeypatch.setattr(recovery, "by_conversation", lock)
    monkeypatch.setattr(recovery, "claim_mount", AsyncMock(return_value=change != "busy"))
    active = AsyncMock(return_value=object() if change == "active" else None)
    monkeypatch.setattr(
        recovery, "UserSandboxRepository", lambda *a, **kw: NS(get_active_by_scope=active)
    )
    if change == "seen":
        lease["instance_seen"] = True
    if change == "live":
        lease["until"] = time() + 600
    if change == "run":
        row.root_run_id = "run"
    if change == "generation":
        row.generation = 1
    if change == "other":
        data["intent"]["skill"] = "other"
    if change == "nonce":
        data["mount_nonce"] = "different"
    if change == "reserved":
        lease["reserved"] = False
    if change == "stopping":
        row.state = "stopping"
    if change == "already_failed":
        row.state = "failed"
    if change == "bool_deadline":
        lease["until"] = True
    if change == "string_deadline":
        lease["until"] = "1"
    if change == "no_deadline":
        lease.pop("until")
    if change == "no_guard":
        lease.pop("guarded")
    if change == "no_provision":
        lease.pop("provisioning")
    if change in (
        "usage",
        "skill",
        "project",
        "manual_hold",
        "dispatch_count",
        "delivery",
        "cancel",
        "cleanup_pending",
    ):
        data[change] = 1
    if change != "expired":
        assert not await recovery.close_expired_start(db, row)
        assert row.data.get("failure") is None
        return
    assert await recovery.close_expired_start(db, row)
    assert row.state == "failed" and row.data["failure"]["code"] == "project_unavailable"
    assert not row.data["failure"]["retryable"] and row.revision == 6
    assert row.data["mount_nonce"] == "t" and not row.data["preparing"]
    assert not await recovery.close_expired_start(db, row)
    assert row.revision == 6 and "usage" not in row.data
    from cubeplex.services.creation_project import ProjectError

    with pytest.raises(ProjectError, match="fenced"):
        await recovery.verify_reservation(db, "c", "t", attached=True)


async def test_status_poll_fences_start_before_confirming_usage(monkeypatch):
    from cubeplex.api.routes.v1 import creations as route
    from cubeplex.services import creation_controls as controls
    from cubeplex.services import creation_store as store

    lease = {
        "token": "t",
        "until": time() - 60,
        "guarded": True,
        "provisioning": True,
        "reserved": True,
    }
    row = NS(
        id="i",
        key="k",
        conversation_id="c",
        workspace_id="w",
        org_id="o",
        user_id="u",
        state="allocated",
        generation=None,
        root_run_id=None,
        revision=5,
        data={"intent": {"skill": "finance-report-video"}, "mount_nonce": "t", "preparing": lease},
    )
    ctx = NS(workspace_id="w", org_id="o", user=NS(id="u"))
    db = NS(
        commit=AsyncMock(), scalar=AsyncMock(return_value=None), scalars=AsyncMock(return_value=[])
    )
    read = AsyncMock(return_value=row)
    for module in (route, store):
        monkeypatch.setattr(module, "lookup", read)
    for module in (recovery, controls):
        monkeypatch.setattr(module, "by_conversation", read)
    claim = AsyncMock(return_value=True)
    monkeypatch.setattr(recovery, "claim_mount", claim)
    monkeypatch.setattr(
        recovery,
        "UserSandboxRepository",
        lambda *a, **kw: NS(get_active_by_scope=AsyncMock(return_value=None)),
    )
    result = await route.creation_status("k", db, ctx)
    assert result["state"] == "failed" and result["usage"]["complete"]
    assert result["failure"]["code"] == "project_unavailable"
    assert await route.creation_status("k", db, ctx) == result
    claim.assert_awaited_once()
