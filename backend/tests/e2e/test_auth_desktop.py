"""E2E tests for desktop PKCE OAuth, refresh rotation, replay revocation, and Bearer auth."""

from __future__ import annotations

import asyncio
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
async def test_refresh_rotation_and_multi_hop_replay_revokes_session(
    async_client: httpx.AsyncClient,
) -> None:
    tokens1 = await _issue_desktop_tokens(async_client)
    refresh1 = str(tokens1["refresh_token"])

    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as public_client:
        # Rotate twice: T1 -> T2 -> T3.
        r2 = await public_client.post(
            "/api/v1/auth/desktop/refresh",
            json={"refresh_token": refresh1},
        )
        assert r2.status_code == 200, r2.text
        tokens2 = r2.json()
        refresh2 = str(tokens2["refresh_token"])
        assert refresh2 != refresh1
        assert tokens2["session_id"] == tokens1["session_id"]
        assert tokens2["device_id"] == tokens1["device_id"]

        r3 = await public_client.post(
            "/api/v1/auth/desktop/refresh",
            json={"refresh_token": refresh2},
        )
        assert r3.status_code == 200, r3.text
        tokens3 = r3.json()
        refresh3 = str(tokens3["refresh_token"])
        access3 = str(tokens3["access_token"])

        # Replaying the older T1 (two rotations behind T3) must STILL revoke the whole session.
        replay = await public_client.post(
            "/api/v1/auth/desktop/refresh",
            json={"refresh_token": refresh1},
        )
        assert replay.status_code == 401

        # Both the latest refresh3 AND access3 are now rejected.
        r4 = await public_client.post(
            "/api/v1/auth/desktop/refresh",
            json={"refresh_token": refresh3},
        )
        assert r4.status_code == 401

        me_after_revoke = await public_client.get(
            "/api/v1/auth/me",
            headers={"Authorization": f"Bearer {access3}"},
        )
        assert me_after_revoke.status_code == 401


@pytest.mark.asyncio
async def test_revoked_bearer_does_not_fallback_to_cookie(
    async_client: httpx.AsyncClient,
) -> None:
    tokens = await _issue_desktop_tokens(async_client)
    access = str(tokens["access_token"])

    # Logout revokes the desktop session.
    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
        headers={"Authorization": f"Bearer {access}"},
    ) as desktop_client:
        out = await desktop_client.post("/api/v1/auth/desktop/logout")
        assert out.status_code == 200

    # Presenting the revoked Bearer alongside valid browser cookies must return 401, not cookie user.
    me = await async_client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {access}"})
    assert me.status_code == 401

    # Malformed empty Bearer alongside valid browser cookies must also return 401.
    empty_bearer = await async_client.get("/api/v1/auth/me", headers={"Authorization": "Bearer   "})
    assert empty_bearer.status_code == 401


@pytest.mark.asyncio
async def test_delete_account_cleans_up_desktop_auth_rows(
    async_client: httpx.AsyncClient,
) -> None:
    from tests.e2e.helpers import csrf_cookie_name

    email = f"desktop-del-{secrets.token_hex(6)}@example.com"
    password = "StrongPassword123!"

    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as user_client:
        reg = await user_client.post(
            "/api/v1/auth/register", json={"email": email, "password": password}
        )
        assert reg.status_code == 201, reg.text
        await user_client.get("/api/v1/auth/me")
        csrf_name = csrf_cookie_name()
        csrf = user_client.cookies.get(csrf_name) or ""
        login = await user_client.post(
            "/api/v1/auth/login",
            data={"username": email, "password": password},
            headers={"X-CSRF-Token": csrf},
        )
        assert login.status_code in (200, 204), login.text
        user_client.headers["X-CSRF-Token"] = user_client.cookies.get(csrf_name) or csrf

        # Invite the new user as an org member (not sole owner) so delete-account is allowed.
        inv = await async_client.post(
            "/api/v1/admin/orgs/invites",
            json={"email": email, "role": "member"},
        )
        assert inv.status_code in (200, 201), inv.text
        inv_token = inv.json()["token"]
        acc = await user_client.post(
            "/api/v1/orgs/invites/accept",
            json={"token": inv_token},
        )
        assert acc.status_code == 200, acc.text

        tokens = await _issue_desktop_tokens(user_client)
        assert str(tokens["device_id"]).startswith("ddev-")

        # Hard-deleting the account must succeed without FK violations.
        del_resp = await user_client.post(
            "/api/v1/auth/delete-account",
            json={"password": password},
        )
        assert del_resp.status_code == 200, del_resp.text
        assert del_resp.json()["deleted"] is True


@pytest.mark.asyncio
async def test_logout_requires_desktop_bearer_and_rejects_cookie_only(
    async_client: httpx.AsyncClient,
) -> None:
    resp = await async_client.post("/api/v1/auth/desktop/logout")
    assert resp.status_code == 400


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


@pytest.mark.asyncio
async def test_concurrent_refresh_race_cannot_double_rotate(
    async_client: httpx.AsyncClient,
) -> None:
    """Two simultaneous /refresh requests with the same token must never both succeed."""
    tokens = await _issue_desktop_tokens(async_client)
    refresh1 = str(tokens["refresh_token"])

    async def _do_refresh() -> httpx.Response:
        async with httpx.AsyncClient(
            transport=async_client._transport,  # type: ignore[attr-defined]
            base_url=async_client.base_url,
        ) as client:
            return await client.post(
                "/api/v1/auth/desktop/refresh",
                json={"refresh_token": refresh1},
            )

    r_a, r_b = await asyncio.gather(_do_refresh(), _do_refresh())
    statuses = sorted([r_a.status_code, r_b.status_code])
    assert statuses == [200, 401], (r_a.status_code, r_b.status_code)


@pytest.mark.asyncio
async def test_remove_org_member_revokes_desktop_tokens(
    async_client: httpx.AsyncClient,
) -> None:
    from tests.e2e.helpers import csrf_cookie_name

    email = f"desktop-rm-{secrets.token_hex(6)}@example.com"
    password = "StrongPassword123!"

    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as member_client:
        reg = await member_client.post(
            "/api/v1/auth/register", json={"email": email, "password": password}
        )
        assert reg.status_code == 201, reg.text
        member_id = reg.json()["id"]

        await member_client.get("/api/v1/auth/me")
        csrf_name = csrf_cookie_name()
        csrf = member_client.cookies.get(csrf_name) or ""
        login = await member_client.post(
            "/api/v1/auth/login",
            data={"username": email, "password": password},
            headers={"X-CSRF-Token": csrf},
        )
        assert login.status_code in (200, 204), login.text
        member_client.headers["X-CSRF-Token"] = member_client.cookies.get(csrf_name) or csrf

        inv = await async_client.post(
            "/api/v1/admin/orgs/invites",
            json={"email": email, "role": "member"},
        )
        assert inv.status_code in (200, 201), inv.text
        acc = await member_client.post(
            "/api/v1/orgs/invites/accept",
            json={"token": inv.json()["token"]},
        )
        assert acc.status_code == 200, acc.text

        tokens = await _issue_desktop_tokens(member_client)
        access = str(tokens["access_token"])
        refresh = str(tokens["refresh_token"])

    # Admin removes member from the org.
    rm = await async_client.delete(f"/api/v1/admin/members/{member_id}")
    assert rm.status_code == 200, rm.text

    # Both the member's desktop Bearer JWT and refresh token must immediately fail with 401.
    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as public_client:
        me = await public_client.get(
            "/api/v1/auth/me", headers={"Authorization": f"Bearer {access}"}
        )
        assert me.status_code == 401
        ref = await public_client.post(
            "/api/v1/auth/desktop/refresh", json={"refresh_token": refresh}
        )
        assert ref.status_code == 401


@pytest.mark.asyncio
async def test_authorize_rejects_desktop_bearer_and_redirect_mismatch(
    async_client: httpx.AsyncClient,
) -> None:
    tokens = await _issue_desktop_tokens(async_client)
    access = str(tokens["access_token"])
    verifier = secrets.token_urlsafe(48)
    challenge = compute_pkce_s256(verifier)

    # Desktop Bearer token must not be allowed to mint new PKCE authorization codes.
    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
        headers={"Authorization": f"Bearer {access}"},
    ) as desktop_client:
        resp = await desktop_client.post(
            "/api/v1/auth/desktop/authorize",
            json={
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "redirect_uri": "cubeplex://auth/callback",
                "state": "s",
            },
        )
        assert resp.status_code == 403

    # redirect_uri mismatch between /authorize and /token must return 401.
    auth_resp = await async_client.post(
        "/api/v1/auth/desktop/authorize",
        json={
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "redirect_uri": "cubeplex://auth/callback",
            "state": "s",
        },
    )
    assert auth_resp.status_code == 200
    code = parse_qs(urlparse(auth_resp.json()["redirect_url"]).query)["code"][0]
    async with httpx.AsyncClient(
        transport=async_client._transport,  # type: ignore[attr-defined]
        base_url=async_client.base_url,
    ) as public_client:
        tok = await public_client.post(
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
        assert tok.status_code == 401
