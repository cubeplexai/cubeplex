"""Unit tests for desktop PKCE OAuth helpers and desktop JWT claims."""

from __future__ import annotations

import secrets

import jwt
import pytest

from cubeplex.auth.desktop import (
    compute_pkce_s256,
    decode_desktop_access_token,
    mint_desktop_access_token,
    validate_desktop_redirect_uri,
    verify_pkce_s256,
)


@pytest.mark.parametrize(
    "uri",
    [
        "cubeplex://auth/callback",
        "http://127.0.0.1:1024/callback",
        "http://127.0.0.1:49210/callback",
        "http://127.0.0.1:65535/callback",
    ],
)
def test_validate_desktop_redirect_uri_allows_expected(uri: str) -> None:
    assert validate_desktop_redirect_uri(uri) is True


@pytest.mark.parametrize(
    "uri",
    [
        "",
        "https://evil.example.com/callback",
        "http://localhost:49210/callback",
        "http://127.0.0.1:80/callback",
        "http://127.0.0.1/callback",
        "http://127.0.0.1:49210/other",
        "http://127.0.0.1:49210/callback?foo=1",
        "http://127.0.0.1:49210/callback?",
        "http://127.0.0.1:49210/callback#frag",
        "http://127.0.0.1:49210/callback#",
        "http://127.0.0.1:49210/callback;x=1",
        "http://127.0.0.1:49210/callback\n",
        "http://127.0.0.1:49210/callback\r\n",
        "http://127.0.0.1:99999/callback",
        "http://127.0.0.1:abc/callback",
        "http://127.0.0.1:-1/callback",
        "cubeplex://other/callback",
        "javascript:alert(1)",
    ],
)
def test_validate_desktop_redirect_uri_rejects_unsafe(uri: str) -> None:
    assert validate_desktop_redirect_uri(uri) is False


def test_pkce_s256_roundtrip_and_mismatch() -> None:
    verifier = secrets.token_urlsafe(48)
    challenge = compute_pkce_s256(verifier)

    assert verify_pkce_s256(verifier, challenge) is True
    assert verify_pkce_s256(verifier + "x", challenge) is False
    assert verify_pkce_s256("too-short", challenge) is False
    assert verify_pkce_s256(verifier, "bad!challenge") is False


def test_desktop_jwt_mint_decode_and_rejects_non_desktop_tokens() -> None:
    secret = "test-desktop-jwt-secret-32-bytes-minimum"
    token, expires_in = mint_desktop_access_token(
        user_id="usr-12345678901234",
        org_id="org-12345678901234",
        session_id="dsess-12345678901234",
        device_id="ddev-12345678901234",
        lifetime_seconds=3600,
        secret=secret,
    )
    assert expires_in == 3600

    claims = decode_desktop_access_token(token, secret=secret)
    assert claims is not None
    assert claims.user_id == "usr-12345678901234"
    assert claims.org_id == "org-12345678901234"
    assert claims.session_id == "dsess-12345678901234"
    assert claims.device_id == "ddev-12345678901234"

    # Wrong secret must fail.
    assert decode_desktop_access_token(token, secret="other-secret-32-bytes-minimum!!") is None

    # Expired token must fail.
    expired, _ = mint_desktop_access_token(
        user_id="usr-1",
        org_id="org-1",
        session_id="dsess-1",
        device_id="ddev-1",
        lifetime_seconds=-10,
        secret=secret,
    )
    assert decode_desktop_access_token(expired, secret=secret) is None

    # Non-desktop JWT (e.g. web cookie token without typ='desktop') must be ignored.
    web_jwt = jwt.encode({"sub": "usr-1", "exp": 9999999999}, secret, algorithm="HS256")
    assert decode_desktop_access_token(web_jwt, secret=secret) is None

    # Wrong issuer must also fail.
    wrong_iss = jwt.encode(
        {
            "iss": "other-issuer",
            "typ": "desktop",
            "sub": "usr-1",
            "org": "org-1",
            "sid": "dsess-1",
            "did": "ddev-1",
            "exp": 9999999999,
        },
        secret,
        algorithm="HS256",
    )
    assert decode_desktop_access_token(wrong_iss, secret=secret) is None
