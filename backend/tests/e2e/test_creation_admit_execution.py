"""Creation identity survives retries and shares the execution admission transaction."""

import asyncio
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlmodel import col

from cubeplex.models import Conversation, ConversationExecutionAdmission
from cubeplex.models.creation import Creation
from cubeplex.services.conversation_execution import ExecutionConflictError, UserMessageIntent
from cubeplex.services.creation_admit import CreationIntent, freeze_input
from cubeplex.services.creation_store import by_conversation, patch
from tests.e2e import test_background_task_reservation as reservations
from tests.e2e.conftest import DEFAULT_ORG_ID, DEFAULT_WS_ID
from tests.e2e.test_background_task_reservation import NOW, ReservationContext
from tests.e2e.test_conversation_execution_control import actor_id, service, snapshot

reservation_context = reservations.reservation_context
MESSAGE = UserMessageIntent(content="synthetic video", model_key="pro")


def video(key: str) -> CreationIntent:
    return CreationIntent.model_validate(
        {
            "key": key,
            "schema_version": 1,
            "kind": "video",
            "skill": "finance-report-video",
            "intent_digest": "digest-A",
            "base_snapshot_id": None,
            "required_roles": ["main"],
        }
    )


@pytest_asyncio.fixture
async def allocation(
    db_session: AsyncSession, reservation_context: ReservationContext
) -> AsyncIterator[Creation]:
    # Allocate a fresh, private conversation; reservation_context already has an admission.
    actor = await actor_id(db_session, reservation_context)
    scope = {"org_id": DEFAULT_ORG_ID, "workspace_id": DEFAULT_WS_ID}
    conv = Conversation(**scope, creator_user_id=actor, title="Synthetic video")
    db_session.add(conv)
    await db_session.flush()
    row = Creation(
        **scope,
        user_id=actor,
        key=str(uuid4()),
        conversation_id=conv.id,
        revision=1,
        state="allocated",
        data={"test": True},
        created_at=NOW,
        updated_at=NOW,
    )
    db_session.add(row)
    await db_session.commit()
    cid = conv.id
    try:
        yield row
    finally:
        await db_session.rollback()
        await db_session.execute(delete(Creation).where(col(Creation.conversation_id) == cid))
        await db_session.execute(
            delete(ConversationExecutionAdmission).where(
                col(ConversationExecutionAdmission.conversation_id) == cid
            )
        )
        from cubeplex.models import ConversationParticipant

        await db_session.execute(
            delete(ConversationParticipant).where(
                col(ConversationParticipant.conversation_id) == cid
            )
        )
        await db_session.execute(delete(Conversation).where(col(Conversation.id) == cid))
        await db_session.commit()


async def freeze(
    session: AsyncSession, row: Creation, message: UserMessageIntent = MESSAGE
) -> str | None:
    return await freeze_input(
        service(session),
        conversation_id=row.conversation_id,
        actor_user_id=row.user_id,
        source_id=row.key,
        intent=message,
        creation=video(row.key),
        target=None,
    )


async def admit(session: AsyncSession, row: Creation) -> str:
    result = await service(session).admit_user_message(
        conversation_id=row.conversation_id,
        actor_user_id=row.user_id,
        namespace="web",
        source_id=row.key,
        intent=MESSAGE,
        snapshot=snapshot(),
        now=datetime.now(UTC),
        creation=video(row.key),
    )
    assert result.admission.run_id
    return result.admission.run_id


async def test_frozen_inputs_and_actor_fence(
    db_session: AsyncSession,
    allocation: Creation,
) -> None:
    row = allocation
    with pytest.raises(ExecutionConflictError):
        await admit(db_session, row)
    with pytest.raises(LookupError):
        await freeze_input(
            service(db_session),
            conversation_id=row.conversation_id,
            actor_user_id="absent",
            source_id=row.key,
            intent=MESSAGE,
            creation=video(row.key),
            target=None,
        )
    with pytest.raises(ExecutionConflictError):
        await freeze_input(
            service(db_session),
            conversation_id=row.conversation_id,
            actor_user_id=row.user_id,
            source_id="changed",
            intent=MESSAGE,
            creation=video(row.key),
            target=None,
        )
    assert "intent" not in row.data
    assert await freeze(db_session, row) is None
    await db_session.commit()
    assert row.data["intent"] == video(row.key).model_dump(mode="json")
    with pytest.raises(ExecutionConflictError):
        await admit(db_session, row)
    with pytest.raises(ExecutionConflictError):
        await freeze_input(
            service(db_session),
            conversation_id=row.conversation_id,
            actor_user_id=row.user_id,
            source_id=row.key,
            intent=MESSAGE,
            creation=video(row.key).model_copy(update={"intent_digest": "changed"}),
            target=None,
        )
    for changed in (
        {"content": "changed"},
        {"model_key": None},
        {"attachment_ids": ("other",)},
    ):
        with pytest.raises(ExecutionConflictError):
            await freeze(db_session, row, MESSAGE.model_copy(update=changed))
    with pytest.raises(ExecutionConflictError):
        await service(db_session).admit_user_message(
            conversation_id=row.conversation_id,
            actor_user_id=row.user_id,
            namespace="web",
            source_id=row.key,
            intent=MESSAGE,
            snapshot=snapshot(),
            now=NOW,
        )
    with pytest.raises(ExecutionConflictError):
        await service(db_session).admit_direct_user_message(
            conversation_id=row.conversation_id,
            actor_user_id=row.user_id,
            namespace="web",
            source_id=row.key,
            intent=MESSAGE,
            operation="skill_install",
            now=NOW,
        )


async def test_binding_and_rollback(
    db_session: AsyncSession,
    allocation: Creation,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    row = allocation
    await freeze(db_session, row)
    patch(row, skill={"files_verified": True}, project={"id": "fixture"})
    await db_session.commit()
    async with session_factory() as tx:
        await admit(tx, row)
        await tx.rollback()
    await db_session.refresh(row)
    assert row.root_run_id is None and row.state == "allocated"
    await db_session.commit()
    barrier = asyncio.Barrier(2)

    async def submit() -> str:
        async with session_factory() as tx, tx.begin():
            await barrier.wait()
            return await admit(tx, row)

    first, second = await asyncio.wait_for(asyncio.gather(submit(), submit()), timeout=10)
    assert first == second
    await db_session.refresh(row)
    assert row.root_run_id == first and row.generation == 0 and row.state == "running"
    locked = await by_conversation(db_session, row.conversation_id, lock=True)
    assert locked is not None
    await service(db_session).require_run_input_actor(
        conversation_id=row.conversation_id, run_id=first, actor_user_id=row.user_id
    )
    locked.state = "delivered"
    patch(locked, delivery={"id": "fixture"})
    await db_session.commit()
    assert await freeze(db_session, row) == first
    assert await admit(db_session, row) == first
    assert row.state == "delivered"


async def test_stop_during_preparation_fences_commit(
    db_session: AsyncSession, allocation: Creation
) -> None:
    await freeze(db_session, allocation)
    await db_session.commit()
    row = await by_conversation(db_session, allocation.conversation_id, lock=True)
    assert row is not None
    patch(row, skill={"files_verified": True}, project={"id": "fixture"})
    row.state = "cancelled"
    patch(row, failure={"code": "cancelled"})
    await db_session.commit()
    with pytest.raises(ExecutionConflictError):
        await admit(db_session, row)
    assert row.root_run_id is None


async def test_exclusive_message_route(
    memory_client: httpx.AsyncClient,
    db_session: AsyncSession,
    allocation: Creation,
    reservation_context: ReservationContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from cubeplex.services import creation_prepare
    from cubeplex.streams.run_manager import RunManager

    row = allocation
    base = f"/api/v1/ws/{DEFAULT_WS_ID}/conversations"
    path = f"{base}/{row.conversation_id}"
    body = {
        "client_message_id": row.key,
        "content": MESSAGE.content,
        "creation": video(row.key).model_dump(mode="json"),
    }
    prepared: list[str] = []
    started: list[str] = []

    async def prepare(conversation_id: str) -> None:
        async with db_session.begin():
            frozen = await by_conversation(db_session, conversation_id, lock=True)
            assert frozen is not None and frozen.root_run_id is None
            assert frozen.data["intent"] == body["creation"]
            patch(frozen, skill={"files_verified": True}, project={"id": "fixture"})
            prepared.append(conversation_id)

    async def start(_self: RunManager, *, run_id: str, **_kwargs: object) -> str:
        async with db_session.begin():
            bound = await by_conversation(db_session, row.conversation_id, lock=True)
            assert bound and bound.root_run_id == run_id
            admission = await db_session.get(
                ConversationExecutionAdmission, bound.data["admission_id"]
            )
            assert admission
            admission.run_start_token = "test-claim"
        started.append(run_id)
        return run_id

    monkeypatch.setattr(creation_prepare, "prepare_creation", prepare)
    monkeypatch.setattr(RunManager, "start_run", start)
    ordinary = await memory_client.post(
        f"{base}/{reservation_context.conversation_id}/messages", json=body
    )
    assert ordinary.status_code == 409, ordinary.text
    for change in (
        {"creation": None},
        {"content": "install demo"},
        {"client_message_id": "other"},
        {"execution_target_type": "desktop_device", "execution_device_id": "other"},
    ):
        result = await memory_client.post(f"{path}/messages", json={**body, **change})
        assert result.status_code == 409, result.text
    for endpoint in ("steer", "steer/cancel"):
        result = await memory_client.post(
            f"{path}/{endpoint}", json={"steer_id": "sample", "content": "extra"}
        )
        assert result.status_code == 409, result.text
    assert not prepared and not started
    first = await memory_client.post(f"{path}/messages", json=body)
    assert first.status_code == 200, first.text
    recovered = await memory_client.get(
        f"{path}/admitted-run", params={"client_message_id": row.key}
    )
    assert recovered.json()["run_id"] == first.json()["run_id"]
    retry = await memory_client.post(f"{path}/messages", json=body)
    assert retry.status_code == 200 and retry.json() == first.json()
    assert started == [first.json()["run_id"]] and prepared == [row.conversation_id]
    changed = await memory_client.post(f"{path}/messages", json={**body, "attachments": ["other"]})
    assert changed.status_code == 409
    assert len(prepared) == len(started) == 1


async def test_ordinary_web_source_cannot_consume_creation_key(
    db_session: AsyncSession, allocation: Creation, reservation_context: ReservationContext
) -> None:
    row = allocation
    ordinary = await db_session.scalar(
        select(ConversationExecutionAdmission).where(
            col(ConversationExecutionAdmission.conversation_id)
            == reservation_context.conversation_id
        )
    )
    assert ordinary
    ordinary.source_id = "web:" + row.key
    ordinary.source_kind = "user_message"
    await db_session.commit()
    assert await freeze(db_session, row) is None
    patch(row, skill={"files_verified": True}, project={"id": "fixture"})
    await db_session.flush()
    started = await admit(db_session, row)
    await db_session.commit()
    assert await freeze(db_session, row) == started


async def test_restore_from_frozen_input(
    db_session: AsyncSession, allocation: Creation, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pathlib import Path
    from tempfile import TemporaryDirectory
    from unittest.mock import AsyncMock

    from cubeplex.services import creation_history, creation_skill
    from cubeplex.services.creation_prepare import prepare_creation
    from tests.unit.test_creation_history import Store, package
    from tests.unit.test_creation_project import Task, publish

    with TemporaryDirectory() as directory:
        from tests.unit.test_creation_project import runtime

        files = runtime.__wrapped__(Path(directory), monkeypatch)
        row = allocation
        parent = Task(
            "previous", org_id=row.org_id, workspace_id=row.workspace_id, user_id=row.user_id
        )
        store = Store()
        packages = [
            package(store, slug, "1.0.1", org_id=row.org_id)
            for slug in (creation_skill.MAIN, *creation_skill.DEPENDENCIES)
        ]
        monkeypatch.setattr(creation_skill, "get_objectstore_client", lambda: store)
        monkeypatch.setattr(creation_skill, "_resolve", AsyncMock(return_value=packages))
        monkeypatch.setattr(creation_history, "_version", AsyncMock(return_value=packages[0]))
        pin = creation_skill.receipt(packages)
        parent.data["intent"]["skill"] = creation_skill.MAIN
        parent.data["skill"] = creation_skill.loaded_receipt(pin, {"python": "3.12"})
        version = await publish(files, parent, editable=True)
        intent = video(row.key).model_copy(update={"base_snapshot_id": version})
        await freeze_input(
            service(db_session),
            conversation_id=row.conversation_id,
            actor_user_id=row.user_id,
            source_id=row.key,
            intent=MESSAGE,
            creation=intent,
            target=None,
        )
        await db_session.commit()
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.creation_recovery import verify_reservation
        from tests.unit.test_creation_project import Guest

        async def guarded_attach(candidate: Creation) -> Guest:
            # The synthetic guest replaces manager.get_or_create. Retain the
            # real reservation transaction and post-attach writer checks.
            async with async_session_maker.begin() as reservation:
                await verify_reservation(
                    reservation, candidate.conversation_id, candidate.data["preparing"]["token"]
                )
            guest: Guest = await files.attach(candidate)
            return guest

        monkeypatch.setattr(files.api, "_attach", guarded_attach)
        await prepare_creation(row.conversation_id)
        await db_session.refresh(row)
        assert row.data["skill"] == pin
        assert row.data["project"]["base_snapshot_id"] == version
        project = (await files.attach(row)).root / "projects/same-name"
        assert (project / "assets/voice.wav").read_bytes() == b"original audio"
        assert (project / "render-source.html").read_bytes() == b"<html>editable renderer</html>"
