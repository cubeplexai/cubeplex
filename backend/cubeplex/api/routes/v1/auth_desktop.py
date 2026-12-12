"""Desktop client PKCE OAuth authorization, token exchange, refresh rotation, and logout."""

from __future__ import annotations

from typing import Annotated, Literal
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.api.middleware.rate_limit import limiter
from cubeplex.auth.dependencies import current_active_user, resolve_current_org_id
from cubeplex.auth.desktop import (
    mint_desktop_access_token,
    validate_code_challenge,
    validate_desktop_redirect_uri,
    verify_pkce_s256,
)
from cubeplex.db import get_session
from cubeplex.llm.errors import AmbiguousOrgError
from cubeplex.models import OrganizationMembership, User
from cubeplex.repositories import OrganizationMembershipRepository
from cubeplex.repositories.desktop import DesktopAuthRepository

router = APIRouter(prefix="/auth/desktop", tags=["auth-desktop"])


class DesktopAuthorizeIn(BaseModel):
    code_challenge: str = Field(min_length=43, max_length=128)
    code_challenge_method: Literal["S256"] = "S256"
    redirect_uri: str = Field(min_length=1, max_length=255)
    state: str = Field(min_length=1, max_length=256)
    org_id: str | None = Field(default=None, max_length=20)


class DesktopAuthorizeOut(BaseModel):
    redirect_url: str


class DesktopTokenExchangeIn(BaseModel):
    grant_type: Literal["authorization_code"] = "authorization_code"
    code: str = Field(min_length=1, max_length=256)
    code_verifier: str = Field(min_length=43, max_length=128)
    redirect_uri: str = Field(min_length=1, max_length=255)
    device_name: str = Field(min_length=1, max_length=120)
    platform: Literal["macos", "windows"]
    arch: str = Field(min_length=1, max_length=32)
    app_version: str = Field(min_length=1, max_length=32)
    device_id: str | None = Field(default=None, max_length=20)

    @field_validator("device_name", "arch", "app_version")
    @classmethod
    def _strip_non_blank(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("Field must not be blank")
        return stripped


class DesktopTokenOut(BaseModel):
    access_token: str
    token_type: Literal["bearer"] = "bearer"
    expires_in: int
    refresh_token: str
    device_id: str
    session_id: str


class DesktopRefreshIn(BaseModel):
    refresh_token: str = Field(min_length=1, max_length=256)


class DesktopLogoutOut(BaseModel):
    revoked: bool


async def _resolve_desktop_org_id(
    *,
    user: User,
    requested_org_id: str | None,
    session: AsyncSession,
) -> str:
    """Resolve the org for desktop sign-in; require explicit `org_id` for multi-org users."""
    om_repo = OrganizationMembershipRepository(session)
    if requested_org_id is not None:
        role = await om_repo.get_role(user_id=user.id, org_id=requested_org_id)
        if role is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You are not a member of the requested organization",
            )
        return requested_org_id

    org_ids = list(
        (
            await session.execute(
                select(OrganizationMembership.org_id).where(  # type: ignore[call-overload]
                    OrganizationMembership.user_id == user.id
                )
            )
        )
        .scalars()
        .all()
    )
    if len(org_ids) > 1:
        raise AmbiguousOrgError(org_ids=org_ids)
    return await resolve_current_org_id(user, session)


@router.post("/authorize", response_model=DesktopAuthorizeOut)
async def authorize_desktop(
    request: Request,
    body: DesktopAuthorizeIn,
    user: Annotated[User, Depends(current_active_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopAuthorizeOut:
    """Issue a 60s single-use PKCE authorization code for an already-authenticated browser user."""
    auth_header = request.headers.get("authorization") or request.headers.get("Authorization")
    if auth_header and auth_header.lower().startswith("bearer "):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Browser cookie session required to authorize desktop client",
        )
    if not validate_desktop_redirect_uri(body.redirect_uri):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid desktop redirect_uri",
        )
    if not validate_code_challenge(body.code_challenge):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid PKCE code_challenge",
        )

    org_id = await _resolve_desktop_org_id(user=user, requested_org_id=body.org_id, session=session)
    repo = DesktopAuthRepository(session)
    _, raw_code = await repo.create_oauth_code(
        user_id=user.id,
        org_id=org_id,
        code_challenge=body.code_challenge,
        redirect_uri=body.redirect_uri,
    )
    await session.commit()

    query = urlencode({"code": raw_code, "state": body.state})
    return DesktopAuthorizeOut(redirect_url=f"{body.redirect_uri}?{query}")


@router.post("/token", response_model=DesktopTokenOut)
@limiter.limit("30/minute")
async def exchange_desktop_token(
    request: Request,
    body: DesktopTokenExchangeIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopTokenOut:
    """Exchange a PKCE authorization code + verifier for desktop access and refresh tokens."""
    del request
    if not validate_desktop_redirect_uri(body.redirect_uri):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid desktop redirect_uri",
        )

    repo = DesktopAuthRepository(session)
    code_row = await repo.consume_oauth_code(body.code)
    if code_row is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired authorization code",
        )

    if code_row.redirect_uri != body.redirect_uri or not verify_pkce_s256(
        body.code_verifier, code_row.code_challenge
    ):
        # Keep the code consumed so an attacker cannot retry verifier guesses.
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="PKCE verification failed",
        )

    user = await session.get(User, code_row.user_id)
    if user is None or not user.is_active:
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User is not active",
        )

    om_role = await OrganizationMembershipRepository(session).get_role(
        user_id=user.id, org_id=code_row.org_id
    )
    if om_role is None:
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Organization membership revoked",
        )

    device = await repo.upsert_device(
        org_id=code_row.org_id,
        user_id=code_row.user_id,
        device_name=body.device_name,
        platform=body.platform,
        arch=body.arch,
        app_version=body.app_version,
        device_id=body.device_id,
    )
    desktop_session, raw_refresh = await repo.create_session(
        device_id=device.id,
        org_id=code_row.org_id,
        user_id=code_row.user_id,
    )
    await session.commit()

    access_token, expires_in = mint_desktop_access_token(
        user_id=user.id,
        org_id=code_row.org_id,
        session_id=desktop_session.id,
        device_id=device.id,
    )
    return DesktopTokenOut(
        access_token=access_token,
        expires_in=expires_in,
        refresh_token=raw_refresh,
        device_id=device.id,
        session_id=desktop_session.id,
    )


@router.post("/refresh", response_model=DesktopTokenOut)
@limiter.limit("30/minute")
async def refresh_desktop_token(
    request: Request,
    body: DesktopRefreshIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopTokenOut:
    """Rotate a desktop refresh token; replay of any rotated token revokes the entire session."""
    repo = DesktopAuthRepository(session)
    result = await repo.rotate_refresh_token(body.refresh_token)
    if (
        result.status != "ok"
        or result.session is None
        or result.device is None
        or result.new_refresh_token is None
    ):
        # Persist revocation on replay/revoked-device/inactive-user before returning 401.
        await session.commit()
        if result.status in {"reused", "revoked"} and result.session is not None:
            bridge_router = getattr(request.app.state, "desktop_device_router", None)
            if bridge_router is not None:
                await bridge_router.mark_offline(result.session.device_id)
                await bridge_router.disconnect_device(
                    result.session.device_id,
                    reason="refresh_reused" if result.status == "reused" else "session_revoked",
                )
        detail = (
            "Refresh token reuse detected; session revoked"
            if result.status == "reused"
            else "Invalid or expired refresh token"
        )
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)

    await session.commit()
    access_token, expires_in = mint_desktop_access_token(
        user_id=result.session.user_id,
        org_id=result.session.org_id,
        session_id=result.session.id,
        device_id=result.device.id,
    )
    return DesktopTokenOut(
        access_token=access_token,
        expires_in=expires_in,
        refresh_token=result.new_refresh_token,
        device_id=result.device.id,
        session_id=result.session.id,
    )


@router.post("/logout", response_model=DesktopLogoutOut)
async def logout_desktop(
    request: Request,
    user: Annotated[User, Depends(current_active_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopLogoutOut:
    """Revoke the desktop session associated with the caller's Bearer token."""
    desktop_session_id = getattr(request.state, "desktop_session_id", None)
    if not isinstance(desktop_session_id, str) or not desktop_session_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Desktop Bearer session required",
        )
    repo = DesktopAuthRepository(session)
    revoked = await repo.revoke_session(desktop_session_id, user_id=user.id)
    await session.commit()
    desktop_device_id = getattr(request.state, "desktop_device_id", None)
    bridge_router = getattr(request.app.state, "desktop_device_router", None)
    if revoked and isinstance(desktop_device_id, str) and bridge_router is not None:
        await bridge_router.mark_offline(desktop_device_id)
        await bridge_router.disconnect_device(desktop_device_id, reason="logged_out")
    return DesktopLogoutOut(revoked=revoked)
