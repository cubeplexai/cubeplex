"""Repository for desktop PKCE OAuth codes, devices, and refresh-rotating sessions."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.auth.desktop import (
    DESKTOP_AUTH_CODE_TTL_SECONDS,
    DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
    generate_opaque_token,
    hash_secret_token,
)
from cubeplex.models.desktop import DesktopDevice, DesktopOAuthCode, DesktopSession


@dataclass(frozen=True)
class RefreshRotationResult:
    """Outcome of a desktop refresh-token rotation attempt."""

    status: Literal["ok", "invalid", "expired", "reused", "revoked"]
    session: DesktopSession | None = None
    device: DesktopDevice | None = None
    new_refresh_token: str | None = None


class DesktopAuthRepository:
    """DB operations for desktop PKCE auth and session lifecycle."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def create_oauth_code(
        self,
        *,
        user_id: str,
        org_id: str,
        code_challenge: str,
        redirect_uri: str,
        ttl_seconds: int = DESKTOP_AUTH_CODE_TTL_SECONDS,
    ) -> tuple[DesktopOAuthCode, str]:
        """Persist a single-use hashed authorization code and return `(row, raw_code)`."""
        raw_code = generate_opaque_token("cpdc_")
        now = datetime.now(UTC)
        row = DesktopOAuthCode(
            code_hash=hash_secret_token(raw_code),
            user_id=user_id,
            org_id=org_id,
            code_challenge=code_challenge,
            redirect_uri=redirect_uri,
            expires_at=now + timedelta(seconds=ttl_seconds),
        )
        self._session.add(row)
        await self._session.flush()
        return row, raw_code

    async def consume_oauth_code(self, raw_code: str) -> DesktopOAuthCode | None:
        """Atomically consume an unexpired, unconsumed OAuth code."""
        now = datetime.now(UTC)
        code_hash = hash_secret_token(raw_code)
        stmt = (
            update(DesktopOAuthCode)
            .where(DesktopOAuthCode.code_hash == code_hash)  # type: ignore[arg-type]
            .where(DesktopOAuthCode.consumed_at.is_(None))  # type: ignore[union-attr]
            .where(DesktopOAuthCode.expires_at > now)  # type: ignore[arg-type]
            .values(consumed_at=now, updated_at=now)
            .returning(DesktopOAuthCode)
        )
        result = await self._session.execute(stmt)
        return result.scalars().first()

    async def upsert_device(
        self,
        *,
        org_id: str,
        user_id: str,
        device_name: str,
        platform: str,
        arch: str,
        app_version: str,
        device_id: str | None = None,
    ) -> DesktopDevice:
        """Update an existing non-revoked user device or create a new one."""
        now = datetime.now(UTC)
        if device_id:
            existing = await self._session.get(DesktopDevice, device_id)
            if (
                existing is not None
                and existing.user_id == user_id
                and existing.org_id == org_id
                and existing.status != "revoked"
            ):
                existing.name = device_name
                existing.platform = platform
                existing.arch = arch
                existing.app_version = app_version
                existing.last_seen_at = now
                existing.updated_at = now
                await self._session.flush()
                return existing

        device = DesktopDevice(
            org_id=org_id,
            user_id=user_id,
            name=device_name,
            platform=platform,
            arch=arch,
            app_version=app_version,
            status="offline",
            last_seen_at=now,
        )
        self._session.add(device)
        await self._session.flush()
        return device

    async def create_session(
        self,
        *,
        device_id: str,
        org_id: str,
        user_id: str,
        ttl_seconds: int = DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
    ) -> tuple[DesktopSession, str]:
        """Create a desktop session and return `(row, raw_refresh_token)`."""
        raw_refresh = generate_opaque_token("cpdr_")
        now = datetime.now(UTC)
        row = DesktopSession(
            device_id=device_id,
            org_id=org_id,
            user_id=user_id,
            refresh_token_hash=hash_secret_token(raw_refresh),
            expires_at=now + timedelta(seconds=ttl_seconds),
        )
        self._session.add(row)
        await self._session.flush()
        return row, raw_refresh

    async def rotate_refresh_token(
        self,
        raw_refresh_token: str,
        *,
        ttl_seconds: int = DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
    ) -> RefreshRotationResult:
        """Rotate a refresh token; revoke the whole session on replay of a rotated token."""
        now = datetime.now(UTC)
        token_hash = hash_secret_token(raw_refresh_token)

        # 1. Check active hash first (lock row to serialize concurrent refresh attempts).
        stmt = (
            select(DesktopSession)
            .where(DesktopSession.refresh_token_hash == token_hash)  # type: ignore[arg-type]
            .with_for_update()
        )
        desktop_session = (await self._session.execute(stmt)).scalar_one_or_none()
        if desktop_session is not None:
            if desktop_session.revoked_at is not None:
                return RefreshRotationResult(status="revoked", session=desktop_session)
            device = await self._session.get(DesktopDevice, desktop_session.device_id)
            if device is None or device.status == "revoked":
                desktop_session.revoked_at = now
                desktop_session.updated_at = now
                await self._session.flush()
                return RefreshRotationResult(status="revoked", session=desktop_session)
            if desktop_session.expires_at <= now:
                return RefreshRotationResult(status="expired", session=desktop_session)

            new_refresh = generate_opaque_token("cpdr_")
            desktop_session.previous_refresh_token_hash = desktop_session.refresh_token_hash
            desktop_session.refresh_token_hash = hash_secret_token(new_refresh)
            desktop_session.last_refreshed_at = now
            desktop_session.expires_at = now + timedelta(seconds=ttl_seconds)
            desktop_session.updated_at = now
            device.last_seen_at = now
            device.updated_at = now
            await self._session.flush()
            return RefreshRotationResult(
                status="ok",
                session=desktop_session,
                device=device,
                new_refresh_token=new_refresh,
            )

        # 2. Replay check: was this token previously rotated out of an active session?
        prev_stmt = (
            select(DesktopSession)
            .where(
                DesktopSession.previous_refresh_token_hash == token_hash  # type: ignore[arg-type]
            )
            .with_for_update()
        )
        replayed = (await self._session.execute(prev_stmt)).scalar_one_or_none()
        if replayed is not None:
            if replayed.revoked_at is None:
                replayed.revoked_at = now
                replayed.updated_at = now
                await self._session.flush()
            return RefreshRotationResult(status="reused", session=replayed)

        return RefreshRotationResult(status="invalid")

    async def revoke_session(self, session_id: str, *, user_id: str) -> bool:
        """Revoke a desktop session owned by `user_id`."""
        now = datetime.now(UTC)
        stmt = (
            update(DesktopSession)
            .where(DesktopSession.id == session_id)  # type: ignore[arg-type]
            .where(DesktopSession.user_id == user_id)  # type: ignore[arg-type]
            .where(DesktopSession.revoked_at.is_(None))  # type: ignore[union-attr]
            .values(revoked_at=now, updated_at=now)
            .returning(DesktopSession)
        )
        result = await self._session.execute(stmt)
        return result.scalars().first() is not None

    async def get_active_session_and_device(
        self, *, session_id: str, device_id: str, user_id: str
    ) -> tuple[DesktopSession, DesktopDevice] | None:
        """Return `(session, device)` only if both exist, match `user_id`, and are active."""
        now = datetime.now(UTC)
        desktop_session = await self._session.get(DesktopSession, session_id)
        if (
            desktop_session is None
            or desktop_session.user_id != user_id
            or desktop_session.device_id != device_id
            or desktop_session.revoked_at is not None
            or desktop_session.expires_at <= now
        ):
            return None
        device = await self._session.get(DesktopDevice, device_id)
        if device is None or device.user_id != user_id or device.status == "revoked":
            return None
        return desktop_session, device
