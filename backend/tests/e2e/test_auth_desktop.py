"""E2E tests for desktop PKCE OAuth, refresh rotation, replay revocation, and Bearer auth."""

from __future__ import annotations

import secrets
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from cubeplex.auth.desktop import compute_pkce_s256
from tests.e2e.conftest import DEFAULT_WS_ID

pytestmark = pytest.mark.e2e


async def _issue_desktop_tokens(
    async_client: httpx.AsyncClient,
    *,
    redirect_uri: str = "cubeplex://auth/callback",
    device_id: str | None = None,
) -> dict[str, object]:
    verifier = secrets.token_urlsafe(48)
    challenge = compute_pkce_s256(verifier)
    state = secrets.token_urlsafe(16)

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
    redirect_url = auth_resp.json()["redirect_url"]
    parsed = urlparse(redirect_url)
    qs = parse_qs(parsed.query)
    assert qs["state"] == [state]
    code = qs["code"][0]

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
                "device_name": "MacBook Pro",
                "platform": "macos",
                "arch": "arm64",
                "app_version": "0.12.0",
                "device_id": device_id,
            },
        )
    assert token_resp.status_code == 200, token_resp.text
    return token_resp.json()


@pytest.mark.asyncio
async def test_system_info_exposes_desktop_bridge_capability(
    async_client: httpx.AsyncClient,
) -> None:
    resp = await async_client.get("/api/v1/system/info")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["desktop_bridge_enabled"] is True
    assert "min_desktop_version" in body


@pytest.mark.asyncio
async def test_pkce_flow_and_bearer_auth_without_csrf(async_client: httpx.AsyncClient) -> None:
    tokens = await _issue_desktop_tokens(async_client)
    access_token = str(tokens["access_token"])
    device_id = str(tokens["device_id"])
    session_id = str(tokens["session_id"])
    assert device_id.startswith("ddev-")
    assert session_id.startswith("dsess-")

    # Fresh cookie-less client using only Bearer token can call GET and mutating POST without CSRF.
    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
        headers={"Authorization": f"Bearer {access_token}"},
    ) as desktop_client:
        me_resp = await desktop_client.get("/api/v1/auth/me")
        assert me_resp.status_code == 200, me_resp.text

        conv_resp = await desktop_client.post(
            f"/api/v1/ws/{DEFAULT_WS_ID}/conversations",
            json={"title": "desktop-bearer-test", "draft": True},
        )
        assert conv_resp.status_code == 201, conv_resp.text


@pytest.mark.asyncio
async def test_pkce_wrong_verifier_consumes_code_and_rejects(
    async_client: httpx.AsyncClient,
) -> None:
    verifier = secrets.token_urlsafe(48)
    challenge = compute_pkce_s256(verifier)
    auth_resp = await async_client.post(
        "/api/v1/auth/desktop/authorize",
        json={
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "redirect_uri": "http://127.0.0.1:49210/callback",
            "state": "st-1",
        },
    )
    assert auth_resp.status_code == 200
    code = parse_qs(urlparse(auth_resp.json()["redirect_url"]).query)["code"][0]

    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as public_client:
        bad_resp = await public_client.post(
            "/api/v1/auth/desktop/token",
            json={
                "grant_type": "authorization_code",
                "code": code,
                "code_verifier": secrets.token_urlsafe(48),
                "redirect_uri": "http://127.0.0.1:49210/callback",
                "device_name": "MacBook Pro",
                "platform": "macos",
                "arch": "arm64",
                "app_version": "0.12.0",
            },
        )
        assert bad_resp.status_code == 401

        # Replaying the same code even with the right verifier must fail (single-use).
        retry_resp = await public_client.post(
            "/api/v1/auth/desktop/token",
            json={
                "grant_type": "authorization_code",
                "code": code,
                "code_verifier": verifier,
                "redirect_uri": "http://127.0.0.1:49210/callback",
                "device_name": "MacBook Pro",
                "platform": "macos",
                "arch": "arm64",
                "app_version": "0.12.0",
            },
        )
        assert retry_resp.status_code == 401


@pytest.mark.asyncio
async def test_refresh_rotation_and_replay_revokes_session(
    async_client: httpx.AsyncClient,
) -> None:
    tokens1 = await _issue_desktop_tokens(async_client)
    refresh1 = str(tokens1["refresh_token"])

    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as public_client:
        # Legitimate rotation succeeds.
        r2 = await public_client.post(
            "/api/v1/auth/desktop/refresh",
            json={"refresh_token": refresh1},
        )
        assert r2.status_code == 200, r2.text
        tokens2 = r2.json()
        refresh2 = str(tokens2["refresh_token"])
        access2 = str(tokens2["access_token"])
        assert refresh2 != refresh1
        assert tokens2["session_id"] == tokens1["session_id"]
        assert tokens2["device_id"] == tokens1["device_id"]

        # Replaying the already-rotated refresh1 triggers session revocation.
        replay = await public_client.post(
            "/api/v1/auth/desktop/refresh",
            json={"refresh_token": refresh1},
        )
        assert replay.status_code == 401

        # Both the newer refresh2 AND access2 are now rejected.
        r3 = await public_client.post(
            "/api/v1/auth/desktop/refresh",
            json={"refresh_token": refresh2},
        )
        assert r3.status_code == 401

        me_after_revoke = await public_client.get(
            "/api/v1/auth/me",
            headers={"Authorization": f"Bearer {access2}"},
        )
        assert me_after_revoke.status_code == 401


@pytest.mark.asyncio
async def test_desktop_logout_and_device_upsert(async_client: httpx.AsyncClient) -> None:
    tokens1 = await _issue_desktop_tokens(async_client)
    device_id = str(tokens1["device_id"])
    access1 = str(tokens1["access_token"])

    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
        headers={"Authorization": f"Bearer {access1}"},
    ) as desktop_client:
        out = await desktop_client.post("/api/v1/auth/desktop/logout")
        assert out.status_code == 200, out.text
        assert out.json()["revoked"] is True

        # Subsequent Bearer call is immediately rejected.
        me = await desktop_client.get("/api/v1/auth/me")
        assert me.status_code == 401

    # Re-authenticating with the same device_id reuses the existing device row.
    tokens2 = await _issue_desktop_tokens(async_client, device_id=device_id)
    assert tokens2["device_id"] == device_id
    assert tokens2["session_id"] != tokens1["session_id"]


@pytest.mark.asyncio
async def test_authorize_rejects_disallowed_redirect_uri(
    async_client: httpx.AsyncClient,
) -> None:
    verifier = secrets.token_urlsafe(48)
    resp = await async_client.post(
        "/api/v1/auth/desktop/authorize",
        json={
            "code_challenge": compute_pkce_s256(verifier),
            "code_challenge_method": "S256",
            "redirect_uri": "https://attacker.example/steal",
            "state": "s",
        },
    )
    assert resp.status_code == 400
