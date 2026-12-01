"""E2E tests for streaming + HTTP Range (206) video preview across artifacts and sandbox."""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path
from unittest.mock import patch

import pytest
import pytest_asyncio
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from cubeplex.db.engine import _build_database_url
from cubeplex.objectstore import get_objectstore_client
from cubeplex.sandbox.manager import SandboxAttachment, get_sandbox_manager
from cubeplex.sandbox.providers.local import LocalSandbox
from tests.e2e.conftest import DEFAULT_ORG_ID, DEFAULT_WS_ID

pytestmark = pytest.mark.asyncio

_CONV = "conv-vidrange"
_ART = "art-vidrange"
_PAYLOAD = b"0123456789ABCDEF" * 16  # 256 bytes


@pytest_asyncio.fixture
async def _seed_video_artifact(client: TestClient) -> AsyncIterator[None]:
    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200, me.text
    my_user_id = me.json()["id"]

    engine = create_async_engine(_build_database_url(), poolclass=NullPool)
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    store = get_objectstore_client()
    key = f"artifacts/{_ART}/v1/demo.mp4"
    try:
        async with maker() as s:
            await s.execute(
                text(
                    "INSERT INTO conversations (id, org_id, workspace_id,"
                    " creator_user_id, title, has_messages, is_group_chat,"
                    " reasoning, attributes, created_at, updated_at)"
                    " VALUES (:id, :org, :ws, :uid, 'seed', true, false,"
                    " '{}'::jsonb, '{}'::jsonb, NOW(), NOW())"
                    " ON CONFLICT (id) DO NOTHING"
                ),
                {
                    "id": _CONV,
                    "org": DEFAULT_ORG_ID,
                    "ws": DEFAULT_WS_ID,
                    "uid": my_user_id,
                },
            )
            await s.execute(
                text(
                    "INSERT INTO artifacts (id, org_id, workspace_id, conversation_id,"
                    " name, artifact_type, path, entry_file, mime_type, description,"
                    " version, created_at, updated_at)"
                    " VALUES (:id, :org, :ws, :conv, 'demo.mp4', 'file',"
                    " '/workspace/demo.mp4', NULL, 'video/mp4', NULL,"
                    " 1, NOW(), NOW())"
                    " ON CONFLICT (id) DO UPDATE SET version = 1,"
                    " mime_type = 'video/mp4', conversation_id = EXCLUDED.conversation_id"
                ),
                {
                    "id": _ART,
                    "org": DEFAULT_ORG_ID,
                    "ws": DEFAULT_WS_ID,
                    "conv": _CONV,
                },
            )
            await s.commit()

        await store.upload_file(key, _PAYLOAD, content_type="video/mp4")
        yield
    finally:
        await store.delete_file(key)
        async with maker() as s:
            await s.execute(text("DELETE FROM artifacts WHERE id = :id"), {"id": _ART})
            await s.execute(text("DELETE FROM conversations WHERE id = :id"), {"id": _CONV})
            await s.commit()
        await engine.dispose()


async def test_artifact_preview_range_and_safari_probe(
    client: TestClient, _seed_video_artifact: None
) -> None:
    url = f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{_CONV}/artifacts/{_ART}/preview/v1/demo.mp4"

    # Full request -> 200 with Accept-Ranges: bytes
    full = client.get(url)
    assert full.status_code == 200
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["content-type"].startswith("video/mp4")
    assert int(full.headers["content-length"]) == len(_PAYLOAD)
    assert full.content == _PAYLOAD

    # Safari initial probe: Range: bytes=0-1 -> 206 Partial Content
    probe = client.get(url, headers={"Range": "bytes=0-1"})
    assert probe.status_code == 206
    assert probe.headers["accept-ranges"] == "bytes"
    assert probe.headers["content-range"] == f"bytes 0-1/{len(_PAYLOAD)}"
    assert probe.headers["content-length"] == "2"
    assert probe.content == _PAYLOAD[:2]

    # Timeline seek: Range: bytes=10-25
    seek = client.get(url, headers={"Range": "bytes=10-25"})
    assert seek.status_code == 206
    assert seek.headers["content-range"] == f"bytes 10-25/{len(_PAYLOAD)}"
    assert seek.headers["content-length"] == "16"
    assert seek.content == _PAYLOAD[10:26]

    # Out-of-bounds -> 416 Range Not Satisfiable
    oob = client.get(url, headers={"Range": f"bytes={len(_PAYLOAD)}-"})
    assert oob.status_code == 416
    assert oob.headers["content-range"] == f"bytes */{len(_PAYLOAD)}"


async def test_public_share_video_and_range(client: TestClient, _seed_video_artifact: None) -> None:
    share_res = client.post(
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{_CONV}/artifacts/{_ART}/share-token"
    )
    assert share_res.status_code == 200, share_res.text
    share_url = share_res.json()["share_url"]
    nonce = share_url.rstrip("/").split("/")[-1]

    page = client.get(f"/api/v1/public/artifacts/share/{nonce}")
    assert page.status_code == 200
    assert "<video controls" in page.text

    file_url = f"/api/v1/public/artifacts/share/{nonce}/file/demo.mp4"
    probe = client.get(file_url, headers={"Range": "bytes=0-1"})
    assert probe.status_code == 206
    assert probe.headers["content-range"] == f"bytes 0-1/{len(_PAYLOAD)}"
    assert probe.content == _PAYLOAD[:2]


async def test_sandbox_download_range_and_inline(client: TestClient, tmp_path: Path) -> None:
    video_path = tmp_path / "clip.mp4"
    video_path.write_bytes(_PAYLOAD)
    sandbox = LocalSandbox(workdir=str(tmp_path))

    manager = get_sandbox_manager()

    async def _fake_get_or_create(**_kwargs: object) -> SandboxAttachment:
        return SandboxAttachment(
            sandbox=sandbox,
            user_sandbox_id="sb-vidrange",
        )

    url = f"/api/v1/ws/{DEFAULT_WS_ID}/sandbox/files/download?path={video_path}"
    with (
        patch.object(manager, "get_or_create", side_effect=_fake_get_or_create),
        patch("cubeplex.api.routes.v1.ws_sandbox.resolve_scope_provider", return_value=None),
    ):
        # Default attachment download
        dl = client.get(url)
        assert dl.status_code == 200
        assert dl.headers["accept-ranges"] == "bytes"
        assert dl.headers["content-disposition"].startswith("attachment;")
        assert dl.content == _PAYLOAD

        # Inline preview + Safari probe
        probe = client.get(f"{url}&inline=1", headers={"Range": "bytes=0-1"})
        assert probe.status_code == 206
        assert probe.headers["content-disposition"].startswith("inline;")
        assert probe.headers["content-type"].startswith("video/mp4")
        assert probe.headers["content-range"] == f"bytes 0-1/{len(_PAYLOAD)}"
        assert probe.content == _PAYLOAD[:2]

        # Seek
        seek = client.get(f"{url}&inline=1", headers={"Range": "bytes=16-31"})
        assert seek.status_code == 206
        assert seek.content == _PAYLOAD[16:32]

        # Out-of-bounds
        oob = client.get(f"{url}&inline=1", headers={"Range": "bytes=99999-"})
        assert oob.status_code == 416
        assert oob.headers["content-range"] == f"bytes */{len(_PAYLOAD)}"
