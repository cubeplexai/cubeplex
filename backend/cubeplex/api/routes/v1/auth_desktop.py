"""Desktop client PKCE OAuth authorization, token exchange, refresh rotation, and logout."""

from __future__ import annotations

from typing import Annotated, Literal
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.auth.dependencies import current_active_user, resolve_current_org_id
from cubeplex.auth.desktop import (
    mint_desktop_access_token,
    validate_code_challenge,
    validate_desktop_redirect_uri,
    verify_pkce_s256,
)
from cubeplex.db import get_session
from cubeplex.models import User
from cubeplex.repositories.desktop import DesktopAuthRepository

router = APIRouter(prefix="/auth/desktop", tags=["auth-desktop"])


class DesktopAuthorizeIn(BaseModel):
    code_challenge: str = Field(min_length=43, max_length=128)
    code_challenge_method: Literal["S256"] = "S256"
    redirect_uri: str = Field(min_length=1, max_length=255)
    state: str = Field(min_length=1, max_length=256)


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


@router.post("/authorize", response_model=DesktopAuthorizeOut)
async def authorize_desktop(
    body: DesktopAuthorizeIn,
    user: Annotated[User, Depends(current_active_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopAuthorizeOut:
    """Issue a 60s single-use PKCE authorization code for an already-authenticated browser user."""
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

    org_id = await resolve_current_org_id(user, session)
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
async def exchange_desktop_token(
    body: DesktopTokenExchangeIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopTokenOut:
    """Exchange a PKCE authorization code + verifier for desktop access and refresh tokens."""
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
async def refresh_desktop_token(
    body: DesktopRefreshIn,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> DesktopTokenOut:
    """Rotate a desktop refresh token; replay of a rotated token revokes the entire session."""
    repo = DesktopAuthRepository(session)
    result = await repo.rotate_refresh_token(body.refresh_token)
    if result.status != "ok" or result.session is None or result.device is None:
        # Persist revocation on replay/revoked-device before returning 401.
        await session.commit()
        detail = (
            "Refresh token reuse detected; session revoked"
            if result.status == "reused"
            else "Invalid or expired refresh token"
        )
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)

    user = await session.get(User, result.session.user_id)
    if user is None or not user.is_active:
        await repo.revoke_session(result.session.id, user_id=result.session.user_id)
        await session.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User is not active",
        )

    await session.commit()
    assert result.new_refresh_token is not None
    access_token, expires_in = mint_desktop_access_token(
        user_id=user.id,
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
    return DesktopLogoutOut(revoked=revoked)
