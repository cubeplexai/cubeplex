"""The client may lose the allocation response before it knows the conversation ID."""

import asyncio
from pathlib import Path

import httpx
import pytest

pytestmark = [pytest.mark.e2e, pytest.mark.asyncio]


async def test_creation_binding_is_atomic(member_client: tuple[httpx.AsyncClient, str]) -> None:
    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    params = {"creation_key": "lost-response", "title": "one"}
    first, second = await asyncio.gather(
        client.post(f"{base}/conversations", params=params),
        client.post(f"{base}/conversations", params=params),
    )
    assert first.status_code == second.status_code == 201
    cid = first.json()["id"]
    assert cid == second.json()["id"]
    changed = await client.post(f"{base}/conversations", params={**params, "title": "two"})
    assert changed.status_code == 409
    status = await client.get(f"{base}/creations/lost-response")
    assert status.status_code == 200
    snapshot = status.json()
    assert snapshot["conversation_id"] == cid
    assert snapshot["state"] == "allocated"
    assert snapshot["revision"] == 1
    assert (await client.get(f"{base}/creations/unknown")).status_code == 404


async def test_only_bound_key_can_close_allocation(
    member_client: tuple[httpx.AsyncClient, str],
) -> None:
    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    key = "test-cancel"
    created = await client.post(f"{base}/conversations", params={"creation_key": key})
    cid = created.json()["id"]
    stop = f"{base}/conversations/{cid}/stop-all"
    for target in (
        {"execution_generation": 0},
        {"execution_generation": 0, "creation_key": "wrong"},
    ):
        assert (await client.post(stop, json=target)).status_code == 409
    assert (await client.get(f"{base}/creations/{key}")).json()["state"] == "allocated"
    for _ in range(2):
        result = await client.post(stop, json={"execution_generation": 0, "creation_key": key})
        assert result.status_code == 202
    task = (await client.get(f"{base}/creations/{key}")).json()
    assert task["state"] == "cancelled"
    assert task["cancel"]["usage_sequence"] == 0
    assert task["usage"]["complete"]
    assert (await client.get(f"{base}/creations/{key}")).json() == task
    assert task["cancel"]["stopped_at"]


async def test_bound_asset_retries(member_client: tuple[httpx.AsyncClient, str]) -> None:
    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    key = "asset"
    created = await client.post(f"{base}/conversations", params={"creation_key": key})
    cid = created.json()["id"]
    url = f"{base}/conversations/{cid}/attachments"

    async def upload(data: bytes) -> httpx.Response:
        return await client.post(
            url, params={"asset_key": "src-1"}, files={"file": ("source.txt", data, "text/plain")}
        )

    original = await upload(b"first")
    assert original.status_code == 201, original.text
    assert (await upload(b"first")).json()["id"] == original.json()["id"]
    assert (await upload(b"changed")).status_code == 409
    assert (await client.get(url)).json()["total"] == 1
    receipt = (await client.get(f"{base}/creations/{key}")).json()["assets"]
    assert receipt["src-1"]["id"] == original.json()["id"]


async def test_topic_scoped_allocation(member_client: tuple[httpx.AsyncClient, str]) -> None:
    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    topic = await client.post(f"{base}/topics", json={"title": "bound"})
    url = f"{base}/topics/{topic.json()['topic']['id']}/conversations"
    body = {"creation_key": "in-topic", "title": "v1"}
    result = await client.post(url, json=body)
    assert result.status_code == 201
    cid = result.json()["conversation"]["id"]
    assert (await client.post(url, json=body)).json()["conversation"]["id"] == cid
    assert (await client.post(f"{base}/conversations", params=body)).status_code == 409


async def test_preflight_failure_has_no_provider_calls(memory_client: httpx.AsyncClient) -> None:
    from tests.e2e.conftest import DEFAULT_WS_ID

    base = f"/api/v1/ws/{DEFAULT_WS_ID}"
    key = "missing-skill"
    created = await memory_client.post(f"{base}/conversations", params={"creation_key": key})
    cid = created.json()["id"]
    path = f"{base}/conversations/{cid}/messages"
    payload = {"client_message_id": key, "content": "synthetic request"}
    assert (await memory_client.post(path, json=payload)).status_code == 409
    intent = {
        "schema_version": 1,
        "kind": "video",
        "skill": "finance-report-video",
        "intent_digest": "digest-A",
        "base_snapshot_id": None,
        "required_roles": ["main"],
    }
    for k in ("different", key, key):
        response = await memory_client.post(path, json={**payload, "creation": dict(intent, key=k)})
        assert response.status_code == 409, response.text
    url = f"{base}/creations/{key}"
    status = (await memory_client.get(url)).json()
    assert status["state"] == "failed", status
    assert status["failure"]["code"] == "skill_unavailable"
    assert status["root_run_id"] is None
    usage = (await memory_client.get(url + "/usage")).json()
    assert usage["complete"] and usage["count"] == 0 and usage["watermark"] == 0
    assert (await memory_client.get(url + "/usage?revision=0")).json()["complete"] is False
    assert (await memory_client.get(url + "/usage?revision=9999")).status_code == 409
    assert (await memory_client.get(url)).json() == status


async def _install_voice_packages(monkeypatch: pytest.MonkeyPatch) -> str:
    from dataclasses import replace
    from unittest.mock import AsyncMock

    from cubeplex.services import creation_skill as skill
    from cubeplex.skills.content_hash import compute_skill_version_hash
    from cubeplex.skills.sandbox_paths import sandbox_skill_dir
    from cubeplex.skills.service import SkillCatalogService
    from tests.unit.test_creation_skill import NAMES, Cloud, package, resolve

    skills = [await resolve(name) for name in NAMES]
    files = {s.skill_version_id: package(n) for s, n in zip(skills, NAMES, strict=True)}
    main = files[skills[0].skill_version_id]
    main["scripts/studio-capabilities.json"] = b'{"schema_version":1,"voice_available":false}\n'
    main["scripts/studio_delivery.py"] = b"raise AssertionError('never execute')"
    skills[0] = replace(skills[0], content_hash=await compute_skill_version_hash(main))
    catalog = AsyncMock(spec=SkillCatalogService)
    sandbox = Cloud()
    for item in skills:
        root = sandbox_skill_dir(item.name, item.version)
        for path, data in files[item.skill_version_id].items():
            sandbox.files[f"{root}/{path}"] = data
    catalog.find_enabled_by_name.side_effect = lambda ws, *, name, org_id: next(
        s for s in skills if s.name == name
    )
    catalog.fetch_skill_md.side_effect = lambda vid: files[vid]["SKILL.md"].decode()
    catalog.list_files_for_sandbox_sync.side_effect = lambda vid, *, storage_prefix: list(
        files[vid].items()
    )
    monkeypatch.setenv("STUDIO_BRIEF_SKILL_DIGEST", skills[0].content_hash)
    monkeypatch.setattr(skill, "_resolve", AsyncMock(return_value=skills))
    monkeypatch.setattr(skill, "pin_skill", AsyncMock(return_value=skill.receipt(skills)))
    monkeypatch.setattr(skill, "runtime_versions", AsyncMock(return_value={"python": "3.12"}))
    factory = skill.creation_skill_for_run
    monkeypatch.setattr(
        skill, "creation_skill_for_run", lambda ctx, *_: factory(ctx, catalog, sandbox)
    )
    return sandbox_skill_dir(skills[0].name, skills[0].version)


@pytest.mark.parametrize(
    "scenario", ["missing", "ask", "deliver", "cancel", "upgrade", "voice", "creative", "redirect"]
)
async def test_creation_terminal_decision(
    scenario: str, memory_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from unittest.mock import AsyncMock

    from cubeloop.middleware.base import Middleware
    from cubeloop.providers.faux import FauxProvider, faux_assistant_message, faux_text

    from tests.e2e.conftest import DEFAULT_WS_ID

    ask = scenario in {"ask", "creative"}
    voice = scenario in {"voice", "creative", "redirect"}
    choice = "color" if voice else "choice"
    provider = FauxProvider()
    from cubeloop.providers.base import Usage

    answer = faux_assistant_message([faux_text("no files")], stop_reason="stop")
    monkeypatch.setattr(
        provider,
        "_compute_cache_usage",
        lambda *_: Usage(input_tokens=12, output_tokens=7, cache_read_tokens=3),
    )
    from cubeloop.providers.faux import faux_tool_call

    question = faux_assistant_message(
        faux_tool_call(
            "ask_user",
            {"questions": [{"key": choice, "prompt": "主色偏好？" if voice else "Continue?"}]},
        ),
        stop_reason="tool_use",
    )

    def build_provider(_snapshot: object, slug: str, **_kwargs: object) -> FauxProvider:
        provider.provider_id = slug
        return provider

    monkeypatch.setattr("cubeplex.llm.builder.build_provider", build_provider)
    monkeypatch.setattr(
        "cubeplex.services.creation_skill.pin_skill",
        AsyncMock(return_value={"files_verified": True, "loaded": True, "sandbox_verified": True}),
    )
    from cubeplex.db.engine import async_session_maker
    from cubeplex.models import Creation
    from cubeplex.services import creation_project
    from cubeplex.services.creation_recovery import verify_reservation
    from tests.unit.test_creation_project import Guest

    async def attach(candidate: Creation) -> Guest:
        # Substitute just the mounted guest. Keep the real project binding, owner
        # lookup and workflow selection on first dispatch and clarification.
        async with async_session_maker.begin() as reservation:
            await verify_reservation(
                reservation, candidate.conversation_id, candidate.data["preparing"]["token"]
            )
        return Guest(tmp_path / creation_project.project_scope(candidate))

    async def download(guest: Guest, paths: list[str]) -> list[tuple[str, bytes]]:
        return [(path, guest.local(path).read_bytes()) for path in paths]

    if voice:
        monkeypatch.setattr(Guest, "download", download, raising=False)
    monkeypatch.setattr(creation_project, "_attach", attach)
    monkeypatch.setattr("cubeplex.streams.run_manager.run_sandbox", AsyncMock(return_value=None))
    content = "synthetic"
    responses = [question, answer] if ask else [answer]
    if voice:
        root = await _install_voice_packages(monkeypatch)
        command = f"python3 {root}/scripts/studio_delivery.py voice-capability --required"
        # The literal example in the request must not trigger the capability check.
        content = f'Studio\n历史材料 JSON：\n[]\n本轮要求 JSON：\n{{"theme":"{command}"}}'
        if not ask:
            check = faux_tool_call("execute", {"description": "检查声音能力", "command": command})
            bad = faux_tool_call(
                "ask_user", {"questions": [{"key": "style", "prompt": "上传配音？"}]}
            )
            responses = [faux_assistant_message([bad, check], stop_reason="tool_use")]
            if scenario == "redirect":
                responses.insert(
                    0,
                    faux_assistant_message(
                        faux_tool_call(
                            "ask_user", {"questions": [{"key": "audio", "prompt": "上传配音？"}]}
                        ),
                        stop_reason="tool_use",
                    ),
                )
    else:
        monkeypatch.setattr(
            "cubeplex.services.creation_skill.creation_skill_for_run", lambda *_: Middleware()
        )
    provider.set_responses(responses)
    base = f"/api/v1/ws/{DEFAULT_WS_ID}"
    key = "decision-" + scenario
    cid = (await memory_client.post(f"{base}/conversations", params={"creation_key": key})).json()[
        "id"
    ]
    path = f"{base}/conversations/{cid}/messages"
    body = {
        "client_message_id": key,
        "content": content,
        "creation": {
            "key": key,
            "schema_version": 1,
            "kind": "video",
            "skill": "finance-report-video",
            "intent_digest": "digest-A",
            "base_snapshot_id": None,
            "required_roles": ["main"],
        },
    }
    if scenario == "missing":
        # Crash after admission.commit() but before claim_run_start().
        manager_before = memory_client._transport.app.state.run_manager  # type: ignore[attr-defined]
        with monkeypatch.context() as crashed:
            lost = AsyncMock(side_effect=RuntimeError("dispatch interrupted"))
            crashed.setattr(manager_before, "start_run", lost)
            assert (await memory_client.post(path, json=body)).status_code == 409
    first = await memory_client.post(path, json=body)
    if scenario == "missing":
        assert first.json()["run_id"] == lost.await_args.kwargs["run_id"]
    assert first.status_code == 200, first.text
    manager = memory_client._transport.app.state.run_manager  # type: ignore[attr-defined]
    await manager.drain(timeout_seconds=30)
    repeat = await memory_client.post(path, json=body)
    assert repeat.json()["run_id"] == first.json()["run_id"], repeat.text
    assert (await memory_client.post(path, json={**body, "content": "changed"})).status_code == 409
    url = f"{base}/creations/{key}"
    if scenario in ("deliver", "cancel", "upgrade"):
        from datetime import UTC, datetime

        from cubeplex.models import Artifact
        from cubeplex.services.creation_store import by_conversation, patch

        entered = asyncio.Event()
        release = asyncio.Event()
        async with async_session_maker.begin() as session:
            row = await by_conversation(session, cid, lock=True)
            assert row and row.root_run_id
            art = Artifact(
                org_id=row.org_id,
                workspace_id=row.workspace_id,
                conversation_id=cid,
                name="movie",
                artifact_type="video",
                path="/workspace/clip.mp4",
            )
            session.add(art)
            await session.flush()
            aid = art.id
            patch(
                row,
                delivery_candidate={
                    "id": "demo",
                    "declared_at": datetime.now(UTC).isoformat(),
                    "run_id": row.root_run_id,
                },
            )

        async def prepare(candidate: Creation) -> dict[str, object]:
            assert not entered.is_set()
            entered.set()
            await asyncio.wait_for(release.wait(), timeout=10)
            return {
                "id": "demo",
                "snapshot_id": "snap-demo",
                "files": [{"artifact_id": aid, "version": 1}],
            }

        monkeypatch.setattr("cubeplex.services.creation_delivery._prepare", prepare)
        pending = asyncio.create_task(memory_client.get(url))
        try:
            await asyncio.wait_for(entered.wait(), timeout=10)
            concurrent = (await memory_client.get(url)).json()
            assert concurrent["state"] == "running"
            stop = f"{base}/conversations/{cid}/stop-all"
            params = {"execution_generation": concurrent["generation"], "creation_key": key}
            if scenario == "upgrade":
                async with async_session_maker.begin() as session:
                    fresh = await session.get(Artifact, aid)
                    assert fresh
                    fresh.version += 1
            if scenario == "cancel":
                stopped = await memory_client.post(stop, json=params)
                assert stopped.status_code == 202, stopped.text
        finally:
            release.set()
            await pending
        final = (await memory_client.get(url)).json()
        if scenario == "upgrade":
            assert final["state"] == "failed" and final["delivery"] is None
            assert final["failure"]["code"] == "delivery_stale"
        elif scenario == "deliver":
            assert final["state"] == "delivered", final
            assert final["delivery"]["snapshot_id"] == "snap-demo"
            assert (await memory_client.post(stop, json=params)).status_code == 409
        else:
            assert final["state"] == "cancelled" and final["delivery"] is None, final
            assert final["cancel"]["usage_sequence"] == 1
        assert (await memory_client.get(url)).json() == final
        return
    status = (await memory_client.get(url)).json()
    if ask:
        assert status["state"] == "waiting_input", status
        (card,) = status["pending_hitl"]
        question_url = f"{base}/conversations/{cid}/ask-user/{card['question_id']}"
        submission = {"answer_revision": card["answer_revision"], "answers": {choice: "yes"}}
        stale = await memory_client.post(
            question_url, json={**submission, "answer_revision": "stale"}
        )
        assert stale.status_code == 409, stale.text
        # Simulate the gap after scheduling a response and before the
        # checkpoint consumes it. Re-delivery must remain possible.
        with monkeypatch.context() as paused:
            paused.setattr(
                manager, "resume_run_with_answer", AsyncMock(return_value=first.json()["run_id"])
            )
            accepted = await memory_client.post(question_url, json=submission)
            assert accepted.status_code == 202
        interrupted = (await memory_client.get(url)).json()
        assert interrupted["state"] == "waiting_input", interrupted
        assert interrupted["pending_hitl"][0]["question_id"] == card["question_id"]
        good = await memory_client.post(question_url, json=submission)
        assert good.status_code == 202, good.text
        await manager.drain(timeout_seconds=30)
        assert (await memory_client.post(question_url, json=submission)).json() == good.json()
        assert (
            await memory_client.post(question_url, json={**submission, "answers": {choice: "no"}})
        ).status_code == 409
        status = (await memory_client.get(url)).json()
        assert not status["pending_hitl"]
    assert status["state"] == "failed" and status["delivery"] is None, status
    usage = (await memory_client.get(url + "/usage")).json()
    count = 1 + int(ask or scenario == "redirect")
    assert usage["count"] == count, usage
    assert usage["items"][0]["result"] == "success", usage
    assert usage["complete"] and usage["watermark"] == count, usage
    assert usage["items"][0]["input_tokens"] == 15, usage
    if voice and not ask:
        assert not status["pending_hitl"]
        assert status["failure"] == {
            "code": "voice_unavailable",
            "attribution": "platform",
            "retryable": False,
            "attempt_id": first.json()["run_id"],
        }
        assert all(item["result"] == "success" for item in usage["items"])
    else:
        assert status["failure"]["code"] == "delivery_missing", status
    assert (await memory_client.get(url)).json() == status


@pytest.mark.parametrize("mounting", [False, True])
async def test_cancel_while_pinning_skill(
    mounting: bool, memory_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from unittest.mock import AsyncMock

    from tests.e2e.conftest import DEFAULT_WS_ID

    entered = asyncio.Event()
    release = asyncio.Event()

    async def mounting_project(_row: object) -> dict[str, bool]:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.creation_store import by_conversation, patch

        async with async_session_maker.begin() as session:
            record = await by_conversation(session, cid, lock=True)
            assert record
            patch(record, preparing={**record.data["preparing"], "until": 0})
        entered.set()
        await asyncio.wait_for(release.wait(), timeout=10)
        return {"mounted": True}

    async def pin(_row: object) -> dict[str, bool]:
        if mounting:
            return {"files_verified": True}
        entered.set()
        await asyncio.wait_for(release.wait(), timeout=10)
        return {"files_verified": True}

    project = AsyncMock(return_value={"project": "should not start"})
    if mounting:
        project.side_effect = mounting_project
    monkeypatch.setattr("cubeplex.services.creation_skill.pin_skill", pin)
    monkeypatch.setattr("cubeplex.services.creation_project.prepare_project", project)
    base = f"/api/v1/ws/{DEFAULT_WS_ID}"
    key = "cancel-mount" if mounting else "cancel-preflight"
    cid = (await memory_client.post(f"{base}/conversations", params={"creation_key": key})).json()[
        "id"
    ]
    body = {
        "client_message_id": key,
        "content": "synthetic",
        "creation": {
            "key": key,
            "schema_version": 1,
            "kind": "video",
            "skill": "finance-report-video",
            "intent_digest": "digest-A",
            "required_roles": ["main"],
        },
    }
    task = asyncio.create_task(
        memory_client.post(f"{base}/conversations/{cid}/messages", json=body)
    )
    try:
        await asyncio.wait_for(entered.wait(), timeout=10)
        stop = await memory_client.post(
            f"{base}/conversations/{cid}/stop-all",
            json={"execution_generation": 0, "creation_key": key},
        )
        assert stop.status_code == 202 and stop.json()["cleanup_pending"], stop.text
        assert (await memory_client.get(f"{base}/creations/{key}")).json()["state"] == "stopping"
    finally:
        release.set()
        response = await task
    assert response.status_code == 409
    assert project.await_count == int(mounting)
    assert (await memory_client.get(f"{base}/creations/{key}")).json()["state"] == "cancelled"


@pytest.mark.parametrize(
    "resource", ["absent", "active", "legacy", "terminated", "inflight", "retiring"]
)
async def test_mount_owner_lost(
    member_client: tuple[httpx.AsyncClient, str], resource: str
) -> None:
    from datetime import UTC, datetime
    from uuid import uuid4

    from cubeplex.db.engine import async_session_maker
    from cubeplex.models.user_sandbox import UserSandbox
    from cubeplex.services.creation_project import project_scope
    from cubeplex.services.creation_store import by_conversation, patch

    client, ws = member_client
    base = f"/api/v1/ws/{ws}"
    key = "dead-mount-" + resource
    cid = (await client.post(f"{base}/conversations", params={"creation_key": key})).json()["id"]
    token = uuid4().hex
    sandbox_id = None
    async with async_session_maker.begin() as db:
        row = await by_conversation(db, cid, lock=True)
        assert row
        lease = {
            "token": token,
            "until": 0,
            "provisioning": True,
            "guarded": resource != "legacy",
            "reserved": False,
        }
        if resource in ("active", "terminated", "inflight", "retiring"):
            lease["reserved"] = True
        patch(row, mount_nonce=token, preparing=lease)
        if resource in ("active", "terminated", "inflight", "retiring"):
            guest = UserSandbox(
                org_id=row.org_id,
                workspace_id=ws,
                user_id=row.user_id,
                scope_id=project_scope(row),
                scope_type="conversation",
                status="terminated" if resource == "inflight" else "running",
                sandbox_id=None if resource == "inflight" else "test-" + token,
                image="fixture",
            )
            db.add(guest)
            sandbox_id = guest.id
    stop = await client.post(
        f"{base}/conversations/{cid}/stop-all",
        json={"execution_generation": 0, "creation_key": key},
    )
    assert stop.status_code == 202
    url = f"{base}/creations/{key}"
    status = (await client.get(url)).json()
    if resource in ("legacy", "inflight"):
        assert status["state"] == "stopping"
        return
    if sandbox_id:
        assert status["state"] == "stopping" and status["cleanup_pending"]
        async with async_session_maker.begin() as db:
            guest_row = await db.get(UserSandbox, sandbox_id)
            assert guest_row
            if resource in ("terminated", "retiring"):
                guest_row.status = "terminated"
                if resource == "terminated":
                    guest_row.sandbox_id = None
            else:
                guest_row.deleted_at = datetime.now(UTC)
    if resource == "retiring":
        assert (await client.get(url)).json()["state"] == "stopping"
        return
    replies = await asyncio.gather(client.get(url), client.get(url))
    for reply in replies:
        assert reply.json()["state"] == "cancelled", reply.text
        assert not reply.json()["cleanup_pending"]
    assert replies[0].json() == replies[1].json()
    from cubeplex.services.creation_project import ProjectError
    from cubeplex.services.creation_recovery import verify_reservation

    async with async_session_maker() as db:
        with pytest.raises(ProjectError, match="fenced"):
            await verify_reservation(db, cid, token)
