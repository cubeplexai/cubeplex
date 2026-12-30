"""Crash the isolated mount holder, leaving its committed intent behind."""

import asyncio
import sys
from uuid import uuid4

import httpx
import pytest

pytestmark = [pytest.mark.e2e, pytest.mark.asyncio]

_CHILD = """
import asyncio,os,sys
from cubeplex.services.creation_recovery import claim_mount,mount_holder
async def own():
    async with mount_holder.begin() as holder:
        assert await claim_mount(holder,sys.argv[1])
        print("MOUNT-HELD",flush=True)
        if sys.stdin.readline().strip()=="exit":
            os._exit(17)
asyncio.run(own())
"""


async def test_process_exit_releases_mount_owner(
    member_client: tuple[httpx.AsyncClient, str],
) -> None:
    from cubeplex.db.engine import async_session_maker
    from cubeplex.services.creation_store import by_conversation, patch

    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    key = "crash-" + uuid4().hex
    cid = (await client.post(f"{base}/conversations", params={"creation_key": key})).json()["id"]
    token = uuid4().hex
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        _CHILD,
        token,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    assert child.stdin and child.stdout
    try:
        await asyncio.wait_for(child.stdout.readuntil(b"MOUNT-HELD\n"), timeout=30)
        async with async_session_maker.begin() as db:
            row = await by_conversation(db, cid, lock=True)
            assert row
            patch(
                row,
                mount_nonce=token,
                preparing={
                    "token": token,
                    "until": 0,
                    "provisioning": True,
                    "guarded": True,
                    "reserved": False,
                },
            )
        result = await client.post(
            f"{base}/conversations/{cid}/stop-all",
            json={"execution_generation": 0, "creation_key": key},
        )
        assert result.json()["cleanup_pending"]
        url = f"{base}/creations/{key}"
        assert (await client.get(url)).json()["state"] == "stopping"
    finally:
        child.stdin.write(b"exit\n")
        child.stdin.close()
        await asyncio.wait_for(child.wait(), timeout=15)
    assert child.returncode == 17
    for _ in range(20):
        status = (await client.get(url)).json()
        if status["state"] == "cancelled":
            break
        await asyncio.sleep(0.05)
    assert status["state"] == "cancelled", status
    assert status["usage"]["watermark"] == 0
    assert (await client.get(url)).json() == status


async def test_reservation_and_scope_commit_together(
    member_client: tuple[httpx.AsyncClient, str],
) -> None:
    from datetime import UTC, datetime

    from sqlalchemy import event

    from cubeplex.db.engine import async_session_maker
    from cubeplex.repositories.user_sandbox import UserSandboxRepository
    from cubeplex.services.creation_project import ProjectError, project_scope
    from cubeplex.services.creation_recovery import verify_reservation
    from cubeplex.services.creation_store import by_conversation, patch

    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    key = "reserve-" + uuid4().hex
    cid = (await client.post(f"{base}/conversations", params={"creation_key": key})).json()["id"]
    token = uuid4().hex
    async with async_session_maker.begin() as db:
        row = await by_conversation(db, cid, lock=True)
        assert row
        patch(
            row,
            mount_nonce=token,
            preparing={
                "token": token,
                "until": datetime.now(UTC).timestamp() + 60,
                "guarded": True,
                "provisioning": True,
                "reserved": False,
            },
        )
        scope = project_scope(row)
        org, user = row.org_id, row.user_id
    async with async_session_maker() as db:
        await verify_reservation(db, cid, token)
        repo = UserSandboxRepository(db, org_id=org, workspace_id=ws)

        def fail_after_insert(session, context):
            assert any(getattr(obj, "scope_id", None) == scope for obj in session.new)
            raise RuntimeError("injected after insert")

        event.listen(db.sync_session, "after_flush", fail_after_insert, once=True)
        with pytest.raises(RuntimeError, match="injected after insert"):
            await repo.reserve(
                user_id=user, image="synthetic", scope_type="conversation", scope_id=scope
            )
        await db.rollback()
    async with async_session_maker() as db:
        row = await by_conversation(db, cid)
        assert row and not row.data["preparing"]["reserved"]
        repo = UserSandboxRepository(db, org_id=org, workspace_id=ws)
        assert not await repo.get_active_by_scope(scope_type="conversation", scope_id=scope)
        await verify_reservation(db, cid, token)
        await repo.reserve(
            user_id=user, image="synthetic", scope_type="conversation", scope_id=scope
        )
    async with async_session_maker() as db:
        row = await by_conversation(db, cid)
        assert row and row.data["preparing"]["reserved"]
        guest = await UserSandboxRepository(db, org_id=org, workspace_id=ws).get_active_by_scope(
            scope_type="conversation", scope_id=scope
        )
        assert guest and guest.status == "provisioning"
        with pytest.raises(ProjectError, match="duplicate"):
            await verify_reservation(db, cid, token)
        guest.status = "terminated"
        guest.sandbox_id = None
        patch(row, preparing={**row.data["preparing"], "until": 0})
        await db.commit()
    result = await client.post(
        f"{base}/conversations/{cid}/stop-all",
        json={"execution_generation": 0, "creation_key": key},
    )
    assert result.status_code == 202
    assert (await client.get(f"{base}/creations/{key}")).json()["state"] == "stopping"
    async with async_session_maker() as db:
        with pytest.raises(ProjectError, match="fenced"):
            await verify_reservation(db, cid, token, attached=True)


@pytest.mark.parametrize("error_type", ["provider", "timeout"])
async def test_provider_uncertainty_keeps_reservation(
    member_client: tuple[httpx.AsyncClient, str], monkeypatch: pytest.MonkeyPatch, error_type: str
) -> None:
    from unittest.mock import AsyncMock

    from fastapi import HTTPException

    from cubeplex.db.engine import async_session_maker
    from cubeplex.models.creation import Creation
    from cubeplex.sandbox.base import SandboxError
    from cubeplex.services import creation_project, creation_skill
    from cubeplex.services.creation_prepare import prepare_creation
    from cubeplex.services.creation_recovery import verify_reservation
    from cubeplex.services.creation_store import by_conversation, patch

    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    key = "unknown-" + uuid4().hex
    cid = (await client.post(f"{base}/conversations", params={"creation_key": key})).json()["id"]
    async with async_session_maker.begin() as db:
        row = await by_conversation(db, cid, lock=True)
        assert row
        patch(row, intent={"key": key})
    attempts = []

    async def uncertain(candidate: Creation) -> None:
        token = candidate.data["mount_nonce"]
        attempts.append(token)
        async with async_session_maker.begin() as db:
            await verify_reservation(db, cid, token)
        if error_type == "timeout":
            raise TimeoutError("internal address")
        raise SandboxError("internal address")

    monkeypatch.setattr(
        creation_skill, "pin_skill", AsyncMock(return_value={"files_verified": True})
    )
    monkeypatch.setattr(creation_project, "prepare_project", uncertain)
    with pytest.raises(HTTPException) as exc:
        await prepare_creation(cid)
    assert exc.value.status_code == 503
    assert exc.value.detail == {"code": "project_outcome_unknown"}
    async with async_session_maker.begin() as db:
        row = await by_conversation(db, cid, lock=True)
        assert row and row.state == "allocated" and row.root_run_id is None
        assert row.data["preparing"]["reserved"] is True
        assert row.data["mount_nonce"] == attempts[0]
        patch(row, preparing={**row.data["preparing"], "until": 0})
    with pytest.raises(HTTPException) as repeat:
        await prepare_creation(cid)
    assert repeat.value.status_code == 409 and len(attempts) == 1
