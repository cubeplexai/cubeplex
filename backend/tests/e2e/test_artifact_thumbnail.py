"""E2E tests for video artifact thumbnail registration, serving, and cleanup."""

from __future__ import annotations

import io
from collections.abc import AsyncIterator
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from cubeplex.db.engine import _build_database_url
from cubeplex.objectstore import get_objectstore_client
from cubeplex.objectstore.artifact_paths import artifact_thumbnail_key
from cubeplex.sandbox.base import ExecuteResult
from cubeplex.services.artifact_registration import register_artifact_from_sandbox
from tests.e2e.conftest import DEFAULT_ORG_ID, DEFAULT_WS_ID

pytestmark = pytest.mark.asyncio

_CONV_ID = "conv-vthumb-test"


def _make_frame_jpeg(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (640, 360), color=color).save(buf, format="JPEG")
    return buf.getvalue()


def _make_fake_video_sandbox(frame_bytes: bytes | None) -> AsyncMock:
    sandbox = AsyncMock()

    async def _execute(cmd: str, **kwargs: object) -> ExecuteResult:
        del kwargs
        if cmd.startswith("test -e "):
            return ExecuteResult(output="", exit_code=0)
        if cmd.startswith("test -d "):
            return ExecuteResult(output="", exit_code=1)
        if "ffmpeg" in cmd:
            if frame_bytes is None:
                return ExecuteResult(output="ffmpeg failed", exit_code=1)
            return ExecuteResult(output="", exit_code=0)
        if cmd.startswith("rm -f "):
            return ExecuteResult(output="", exit_code=0)
        return ExecuteResult(output="", exit_code=0)

    sandbox.execute.side_effect = _execute
    sandbox.download.side_effect = lambda paths: (
        [(paths[0], frame_bytes)] if frame_bytes is not None else []
    )
    return sandbox


@pytest_asyncio.fixture
async def _seed_conv(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[str]:
    import importlib

    db_engine_mod = importlib.import_module("cubeplex.db.engine")

    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200, me.text
    my_user_id = me.json()["id"]

    engine = create_async_engine(_build_database_url(), poolclass=NullPool)
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    # Route register_artifact_from_sandbox through the test's NullPool maker so
    # pooled connections on the module-level engine never leak across event loops.
    monkeypatch.setattr(db_engine_mod, "async_session_maker", maker)
    try:
        async with maker() as s:
            await s.execute(
                text(
                    "INSERT INTO conversations (id, org_id, workspace_id,"
                    " creator_user_id, title, has_messages, is_group_chat,"
                    " reasoning, attributes, created_at, updated_at)"
                    " VALUES (:id, :org, :ws, :uid, 'video-thumb-seed', true, false,"
                    " '{}'::jsonb, '{}'::jsonb, NOW(), NOW())"
                    " ON CONFLICT (id) DO NOTHING"
                ),
                {"id": _CONV_ID, "org": DEFAULT_ORG_ID, "ws": DEFAULT_WS_ID, "uid": my_user_id},
            )
            await s.commit()
        yield _CONV_ID
    finally:
        store = get_objectstore_client()
        async with maker() as s:
            rows = (
                (
                    await s.execute(
                        text("SELECT id FROM artifacts WHERE conversation_id = :c"),
                        {"c": _CONV_ID},
                    )
                )
                .scalars()
                .all()
            )
            for art_id in rows:
                try:
                    for key in await store.list_objects(f"artifacts/{art_id}/"):
                        await store.delete_file(key)
                except Exception:
                    pass
            await s.execute(
                text(
                    "DELETE FROM artifact_versions WHERE artifact_id IN"
                    " (SELECT id FROM artifacts WHERE conversation_id = :c)"
                ),
                {"c": _CONV_ID},
            )
            await s.execute(
                text("DELETE FROM artifacts WHERE conversation_id = :c"),
                {"c": _CONV_ID},
            )
            await s.execute(text("DELETE FROM conversations WHERE id = :c"), {"c": _CONV_ID})
            await s.commit()
        await engine.dispose()


async def test_video_artifact_generates_serves_versions_and_cleans_up_thumbnail(
    client: TestClient,
    _seed_conv: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = get_objectstore_client()
    # Stub upload_from_sandbox so we don't need a real tar stream from the fake sandbox;
    # upload_file / download_file / delete_file hit the real rustfs objectstore.
    monkeypatch.setattr(store, "upload_from_sandbox", AsyncMock())

    # v1: video artifact with ffmpeg succeeding -> thumbnail generated
    sandbox_v1 = _make_fake_video_sandbox(_make_frame_jpeg((200, 40, 40)))
    art_v1 = await register_artifact_from_sandbox(
        sandbox=sandbox_v1,
        conversation_id=_CONV_ID,
        org_id=DEFAULT_ORG_ID,
        workspace_id=DEFAULT_WS_ID,
        name="Demo Video",
        artifact_type="video",
        path="/workspace/demo.mp4",
    )
    assert art_v1.thumbnail_object_key == artifact_thumbnail_key(art_v1.id, 1)
    assert art_v1.to_dict()["has_thumbnail"] is True

    # GET /thumbnail returns valid WebP bytes with private, no-cache for unversioned URL
    thumb_url = (
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{_CONV_ID}/artifacts/{art_v1.id}/thumbnail"
    )
    res = client.get(thumb_url)
    assert res.status_code == 200
    assert res.headers["content-type"] == "image/webp"
    assert res.headers["cache-control"] == "private, no-cache"
    with Image.open(io.BytesIO(res.content)) as img:
        assert img.format == "WEBP"

    # Versioned URL is private + immutable
    res_v1 = client.get(f"{thumb_url}?version=1")
    assert res_v1.status_code == 200
    assert res_v1.headers["cache-control"] == "private, max-age=31536000, immutable"

    # Thumbnail is stored outside v{n}/ so /files does not list it
    files_res = client.get(
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{_CONV_ID}/artifacts/{art_v1.id}/files"
    )
    assert files_res.status_code == 200
    assert all("thumbnail" not in f for f in files_res.json()["files"])

    # Workspace list exposes has_thumbnail=True
    ws_list = client.get(f"/api/v1/ws/{DEFAULT_WS_ID}/artifacts")
    assert ws_list.status_code == 200
    listed = next(a for a in ws_list.json()["artifacts"] if a["id"] == art_v1.id)
    assert listed["has_thumbnail"] is True

    # v2: update same artifact when ffmpeg fails -> latest has no thumbnail, v1 still accessible
    sandbox_v2 = _make_fake_video_sandbox(None)
    art_v2 = await register_artifact_from_sandbox(
        sandbox=sandbox_v2,
        conversation_id=_CONV_ID,
        org_id=DEFAULT_ORG_ID,
        workspace_id=DEFAULT_WS_ID,
        name="Demo Video v2",
        artifact_type="video",
        path="/workspace/demo.mp4",
        artifact_id=art_v1.id,
    )
    assert art_v2.version == 2
    assert art_v2.thumbnail_object_key is None
    assert art_v2.to_dict()["has_thumbnail"] is False

    assert client.get(thumb_url).status_code == 404
    assert client.get(f"{thumb_url}?version=1").status_code == 200

    # Deleting the artifact removes the v1 thumbnail from objectstore
    del_res = client.delete(f"/api/v1/ws/{DEFAULT_WS_ID}/artifacts/{art_v1.id}")
    assert del_res.status_code == 204
    remaining = await store.list_objects(f"artifacts/{art_v1.id}/")
    assert remaining == []
