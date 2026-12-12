"""Desktop PKCE OAuth helpers and short-lived desktop access JWT minting/parsing."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import jwt

from cubeplex.config import config

DESKTOP_TOKEN_TYPE = "desktop"
DESKTOP_JWT_ISSUER = "cubeplex-desktop"
DESKTOP_AUTH_CODE_TTL_SECONDS = 60
DESKTOP_ACCESS_TOKEN_TTL_SECONDS = 3600
DESKTOP_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600
_PKCE_VERIFIER_RE = re.compile(r"^[A-Za-z0-9._~-]{43,128}$")
_PKCE_CHALLENGE_RE = re.compile(r"^[A-Za-z0-9_-]{43,128}$")
_LOOPBACK_REDIRECT_RE = re.compile(r"^http://127\.0\.0\.1:([1-9][0-9]{3,4})/callback$")


@dataclass(frozen=True)
class DesktopAccessClaims:
    """Validated claims extracted from a desktop Bearer access JWT."""

    user_id: str
    org_id: str
    session_id: str
    device_id: str
    expires_at: datetime


def hash_secret_token(raw: str) -> str:
    """Return the SHA-256 hex digest of an opaque auth code or refresh token."""
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_opaque_token(prefix: str = "") -> str:
    """Generate a high-entropy URL-safe secret token."""
    body = secrets.token_urlsafe(32)
    return f"{prefix}{body}" if prefix else body


def validate_desktop_redirect_uri(redirect_uri: str) -> bool:
    """Allow only `cubeplex://auth/callback` or loopback `http://127.0.0.1:<port>/callback`."""
    if not redirect_uri or len(redirect_uri) > 255:
        return False
    if redirect_uri == "cubeplex://auth/callback":
        return True
    match = _LOOPBACK_REDIRECT_RE.fullmatch(redirect_uri)
    if match is None:
        return False
    port = int(match.group(1))
    return 1024 <= port <= 65535


def validate_code_challenge(code_challenge: str) -> bool:
    """Check RFC 7636 base64url S256 challenge syntax."""
    return _PKCE_CHALLENGE_RE.fullmatch(code_challenge) is not None


def compute_pkce_s256(code_verifier: str) -> str:
    """Compute BASE64URL-ENCODE(SHA256(ASCII(code_verifier))) without padding."""
    digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def verify_pkce_s256(code_verifier: str, expected_challenge: str) -> bool:
    """Constant-time RFC 7636 S256 verification."""
    if _PKCE_VERIFIER_RE.fullmatch(code_verifier) is None:
        return False
    if not validate_code_challenge(expected_challenge):
        return False
    computed = compute_pkce_s256(code_verifier)
    return hmac.compare_digest(computed, expected_challenge)


def _jwt_secret() -> str:
    return str(config.get("auth.jwt_secret", "CHANGE_ME"))


def mint_desktop_access_token(
    *,
    user_id: str,
    org_id: str,
    session_id: str,
    device_id: str,
    lifetime_seconds: int = DESKTOP_ACCESS_TOKEN_TTL_SECONDS,
    secret: str | None = None,
) -> tuple[str, int]:
    """Mint a short-lived desktop Bearer JWT with explicit `iss` and `typ='desktop'`."""
    now = datetime.now(UTC)
    exp = now + timedelta(seconds=lifetime_seconds)
    payload: dict[str, Any] = {
        "iss": DESKTOP_JWT_ISSUER,
        "typ": DESKTOP_TOKEN_TYPE,
        "sub": user_id,
        "org": org_id,
        "sid": session_id,
        "did": device_id,
        "iat": int(now.timestamp()),
        "exp": int(exp.timestamp()),
    }
    signing_key = secret if secret is not None else _jwt_secret()
    encoded = jwt.encode(payload, signing_key, algorithm="HS256")
    return encoded, lifetime_seconds


def decode_desktop_access_token(
    token: str,
    *,
    secret: str | None = None,
) -> DesktopAccessClaims | None:
    """Decode and validate a desktop Bearer JWT; returns None for non-desktop or invalid tokens."""
    signing_key = secret if secret is not None else _jwt_secret()
    try:
        payload = jwt.decode(
            token,
            signing_key,
            algorithms=["HS256"],
            issuer=DESKTOP_JWT_ISSUER,
            options={"require": ["iss", "typ", "sub", "org", "sid", "did", "exp"]},
        )
    except jwt.PyJWTError:
        return None
    if payload.get("typ") != DESKTOP_TOKEN_TYPE:
        return None
    sub = payload.get("sub")
    org = payload.get("org")
    sid = payload.get("sid")
    did = payload.get("did")
    exp = payload.get("exp")
    if (
        not isinstance(sub, str)
        or not sub
        or not isinstance(org, str)
        or not org
        or not isinstance(sid, str)
        or not sid
        or not isinstance(did, str)
        or not did
    ):
        return None
    if not isinstance(exp, (int, float)):
        return None
    return DesktopAccessClaims(
        user_id=sub,
        org_id=org,
        session_id=sid,
        device_id=did,
        expires_at=datetime.fromtimestamp(exp, tz=UTC),
    )


def looks_like_desktop_jwt(token: str) -> bool:
    """Cheap structural check to avoid querying `api_keys` for expired/invalid desktop JWTs."""
    if token.count(".") != 2:
        return False
    try:
        payload = jwt.decode(
            token,
            options={"verify_signature": False, "verify_exp": False},
        )
    except jwt.PyJWTError:
        return False
    return payload.get("typ") == DESKTOP_TOKEN_TYPE and payload.get("iss") == DESKTOP_JWT_ISSUER
