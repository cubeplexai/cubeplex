"""E2E tests for Desktop device CRUD, revocation, and per-turn execution target validation."""

from __future__ import annotations

import secrets
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from cubeplex.auth.desktop import compute_pkce_s256
from tests.e2e.conftest import DEFAULT_WS_ID

pytestmark = pytest.mark.e2e


async def _register_desktop_device(
    async_client: httpx.AsyncClient,
    *,
    device_name: str = "Chris MacBook Pro",
) -> dict[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = compute_pkce_s256(verifier)
    state = secrets.token_urlsafe(16)
    redirect_uri = "cubeplex://auth/callback"

    auth_resp = await async_client.post(
        "/api/v1/auth/desktop/authorize",
        json={
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "redirect_uri": redirect_uri,
            "state": state,
        },
    )
    assert auth_resp.status_code == 200, auth_resp.text
    code = parse_qs(urlparse(auth_resp.json()["redirect_url"]).query)["code"][0]

    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as public_client:
        token_resp = await public_client.post(
            "/api/v1/auth/desktop/token",
            json={
                "grant_type": "authorization_code",
                "code": code,
                "code_verifier": verifier,
                "redirect_uri": redirect_uri,
                "device_name": device_name,
                "platform": "macos",
                "arch": "arm64",
                "app_version": "0.1.0",
            },
        )
        assert token_resp.status_code == 200, token_resp.text
        data = token_resp.json()
        return {
            "access_token": str(data["access_token"]),
            "device_id": str(data["device_id"]),
            "session_id": str(data["session_id"]),
        }


@pytest.mark.asyncio
async def test_desktop_device_crud_and_revocation(async_client: httpx.AsyncClient) -> None:
    issued = await _register_desktop_device(async_client, device_name="Work MacBook")
    device_id = issued["device_id"]
    access_token = issued["access_token"]

    # List devices includes the newly registered device.
    list_resp = await async_client.get("/api/v1/me/desktop/devices")
    assert list_resp.status_code == 200, list_resp.text
    devices = list_resp.json()
    found = [d for d in devices if d["id"] == device_id]
    assert len(found) == 1
    assert found[0]["name"] == "Work MacBook"
    assert found[0]["status"] == "offline"

    # Rename device.
    patch_resp = await async_client.patch(
        f"/api/v1/me/desktop/devices/{device_id}",
        json={"name": "Studio Mac"},
    )
    assert patch_resp.status_code == 200, patch_resp.text
    assert patch_resp.json()["name"] == "Studio Mac"

    # Desktop Bearer token works before revocation.
    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
        headers={"Authorization": f"Bearer {access_token}"},
    ) as desktop_client:
        me_ok = await desktop_client.get("/api/v1/me/desktop/devices")
        assert me_ok.status_code == 200

        # Revoke device via browser session.
        del_resp = await async_client.delete(f"/api/v1/me/desktop/devices/{device_id}")
        assert del_resp.status_code == 204, del_resp.text

        # Revoked device no longer appears in list and its desktop JWT is immediately 401.
        list_after = await async_client.get("/api/v1/me/desktop/devices")
        assert list_after.status_code == 200
        assert all(d["id"] != device_id for d in list_after.json())

        me_revoked = await desktop_client.get("/api/v1/me/desktop/devices")
        assert me_revoked.status_code == 401


@pytest.mark.asyncio
async def test_per_turn_execution_target_validation(async_client: httpx.AsyncClient) -> None:
    conv_resp = await async_client.post(
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations",
        json={"title": "Desktop target test"},
    )
    assert conv_resp.status_code in (200, 201), conv_resp.text
    conv_id = conv_resp.json()["id"]

    # Missing device_id when target is desktop_device -> 400.
    resp_missing = await async_client.post(
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{conv_id}/messages",
        json={
            "client_message_id": f"msg-{secrets.token_hex(6)}",
            "content": "hello",
            "execution_target_type": "desktop_device",
        },
    )
    assert resp_missing.status_code == 400

    # Supplying device_id for cloud_sandbox -> 400.
    resp_mismatch = await async_client.post(
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{conv_id}/messages",
        json={
            "client_message_id": f"msg-{secrets.token_hex(6)}",
            "content": "hello",
            "execution_target_type": "cloud_sandbox",
            "execution_device_id": "ddev-00000000000000",
        },
    )
    assert resp_mismatch.status_code == 400

    # Non-existent device_id -> 404.
    resp_not_found = await async_client.post(
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{conv_id}/messages",
        json={
            "client_message_id": f"msg-{secrets.token_hex(6)}",
            "content": "hello",
            "execution_target_type": "desktop_device",
            "execution_device_id": "ddev-doesnotexist00",
        },
    )
    assert resp_not_found.status_code == 404

    # Revoked device_id -> 400.
    issued = await _register_desktop_device(async_client, device_name="Revoked Mac")
    revoked_id = issued["device_id"]
    del_resp = await async_client.delete(f"/api/v1/me/desktop/devices/{revoked_id}")
    assert del_resp.status_code == 204

    resp_revoked = await async_client.post(
        f"/api/v1/ws/{DEFAULT_WS_ID}/conversations/{conv_id}/messages",
        json={
            "client_message_id": f"msg-{secrets.token_hex(6)}",
            "content": "hello",
            "execution_target_type": "desktop_device",
            "execution_device_id": revoked_id,
        },
    )
    assert resp_revoked.status_code == 400
