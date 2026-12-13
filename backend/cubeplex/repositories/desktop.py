"""Repository for desktop PKCE OAuth codes, devices, and refresh-token families."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import col

from cubeplex.auth.desktop import (
    DESKTOP_AUTH_CODE_TTL_SECONDS,
    DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
    generate_opaque_token,
    hash_secret_token,
)
from cubeplex.models.desktop import (
    DesktopDevice,
    DesktopOAuthCode,
    DesktopRefreshToken,
    DesktopSession,
)
from cubeplex.models.organization_membership import OrganizationMembership
from cubeplex.models.user import User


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
        """Create a desktop session with its initial refresh-token family member."""
        raw_refresh = generate_opaque_token("cpdr_")
        now = datetime.now(UTC)
        desktop_session = DesktopSession(
            device_id=device_id,
            org_id=org_id,
            user_id=user_id,
            expires_at=now + timedelta(seconds=ttl_seconds),
        )
        self._session.add(desktop_session)
        await self._session.flush()

        token_row = DesktopRefreshToken(
            session_id=desktop_session.id,
            token_hash=hash_secret_token(raw_refresh),
        )
        self._session.add(token_row)
        await self._session.flush()
        return desktop_session, raw_refresh

    async def _has_org_membership(self, *, user_id: str, org_id: str) -> bool:
        stmt = (
            select(OrganizationMembership)
            .where(OrganizationMembership.user_id == user_id)  # type: ignore[arg-type]
            .where(OrganizationMembership.org_id == org_id)  # type: ignore[arg-type]
        )
        return (await self._session.execute(stmt)).first() is not None

    async def rotate_refresh_token(
        self,
        raw_refresh_token: str,
        *,
        ttl_seconds: int = DESKTOP_REFRESH_TOKEN_TTL_SECONDS,
    ) -> RefreshRotationResult:
        """Rotate a refresh token; replay of any previously consumed token revokes the session."""
        now = datetime.now(UTC)
        token_hash = hash_secret_token(raw_refresh_token)

        # Select scalar session_id only so no DesktopRefreshToken ORM entity enters
        # identity_map before we acquire FOR UPDATE on DesktopSession.
        tok_lookup = select(col(DesktopRefreshToken.session_id)).where(
            col(DesktopRefreshToken.token_hash) == token_hash
        )
        session_id = (await self._session.execute(tok_lookup)).scalar_one_or_none()
        if session_id is None:
            return RefreshRotationResult(status="invalid")

        # Lock the parent DesktopSession to serialize concurrent refresh attempts in this family.
        sess_stmt = (
            select(DesktopSession).where(col(DesktopSession.id) == session_id).with_for_update()
        )
        desktop_session = (await self._session.execute(sess_stmt)).scalar_one_or_none()
        if desktop_session is None:
            return RefreshRotationResult(status="invalid")

        # populate_existing=True guarantees we read post-lock committed state even if
        # DesktopRefreshToken was already cached in this session's identity_map.
        token_stmt = (
            select(DesktopRefreshToken)
            .where(
                col(DesktopRefreshToken.token_hash) == token_hash,
                col(DesktopRefreshToken.session_id) == desktop_session.id,
            )
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        token_row = (await self._session.execute(token_stmt)).scalar_one_or_none()
        if token_row is None:
            return RefreshRotationResult(status="invalid")

        # Replay of any consumed token in the family immediately revokes the whole session.
        if token_row.consumed_at is not None:
            if desktop_session.revoked_at is None:
                desktop_session.revoked_at = now
                desktop_session.updated_at = now
                await self._session.flush()
            return RefreshRotationResult(status="reused", session=desktop_session)

        if desktop_session.revoked_at is not None:
            return RefreshRotationResult(status="revoked", session=desktop_session)

        device = await self._session.get(DesktopDevice, desktop_session.device_id)
        if (
            device is None
            or device.status == "revoked"
            or device.org_id != desktop_session.org_id
            or device.user_id != desktop_session.user_id
        ):
            desktop_session.revoked_at = now
            desktop_session.updated_at = now
            await self._session.flush()
            return RefreshRotationResult(status="revoked", session=desktop_session)

        user = await self._session.get(User, desktop_session.user_id)
        if user is None or not user.is_active:
            desktop_session.revoked_at = now
            desktop_session.updated_at = now
            await self._session.flush()
            return RefreshRotationResult(status="revoked", session=desktop_session)

        if not await self._has_org_membership(
            user_id=desktop_session.user_id, org_id=desktop_session.org_id
        ):
            desktop_session.revoked_at = now
            desktop_session.updated_at = now
            await self._session.flush()
            return RefreshRotationResult(status="revoked", session=desktop_session)

        if desktop_session.expires_at <= now:
            return RefreshRotationResult(status="expired", session=desktop_session)

        new_refresh = generate_opaque_token("cpdr_")
        token_row.consumed_at = now
        token_row.updated_at = now
        self._session.add(
            DesktopRefreshToken(
                session_id=desktop_session.id,
                token_hash=hash_secret_token(new_refresh),
            )
        )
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

    async def revoke_user_org_desktop_access(self, *, user_id: str, org_id: str) -> None:
        """Revoke all desktop sessions and devices for `(user_id, org_id)` on org removal."""
        now = datetime.now(UTC)
        await self._session.execute(
            update(DesktopSession)
            .where(DesktopSession.user_id == user_id)  # type: ignore[arg-type]
            .where(DesktopSession.org_id == org_id)  # type: ignore[arg-type]
            .where(DesktopSession.revoked_at.is_(None))  # type: ignore[union-attr]
            .values(revoked_at=now, updated_at=now)
        )
        await self._session.execute(
            update(DesktopDevice)
            .where(DesktopDevice.user_id == user_id)  # type: ignore[arg-type]
            .where(DesktopDevice.org_id == org_id)  # type: ignore[arg-type]
            .where(DesktopDevice.status != "revoked")  # type: ignore[arg-type]
            .values(status="revoked", updated_at=now)
        )

    async def get_active_session_and_device(
        self,
        *,
        session_id: str,
        device_id: str,
        user_id: str,
        org_id: str,
    ) -> tuple[DesktopSession, DesktopDevice] | None:
        """Return `(session, device)` only if both match `(user_id, org_id)` and are active."""
        now = datetime.now(UTC)
        desktop_session = await self._session.get(DesktopSession, session_id)
        if (
            desktop_session is None
            or desktop_session.user_id != user_id
            or desktop_session.org_id != org_id
            or desktop_session.device_id != device_id
            or desktop_session.revoked_at is not None
            or desktop_session.expires_at <= now
        ):
            return None
        device = await self._session.get(DesktopDevice, device_id)
        if (
            device is None
            or device.user_id != user_id
            or device.org_id != org_id
            or device.status == "revoked"
        ):
            return None
        if not await self._has_org_membership(user_id=user_id, org_id=org_id):
            return None
        return desktop_session, device
