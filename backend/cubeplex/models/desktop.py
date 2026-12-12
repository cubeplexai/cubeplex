"""Desktop client models: devices, PKCE OAuth codes, sessions, and refresh-token families."""

from __future__ import annotations

from datetime import datetime
from typing import Any, ClassVar

from sqlalchemy import JSON, Column, DateTime, ForeignKey, Index, String
from sqlmodel import Field

from cubeplex.models.mixins import CubeplexBase
from cubeplex.models.public_id import (
    PREFIX_DESKTOP_DEVICE,
    PREFIX_DESKTOP_OAUTH_CODE,
    PREFIX_DESKTOP_REFRESH_TOKEN,
    PREFIX_DESKTOP_SESSION,
)


class DesktopDevice(CubeplexBase, table=True):
    """Registered desktop client installation owned by a single user in an org."""

    _PREFIX: ClassVar[str] = PREFIX_DESKTOP_DEVICE
    __tablename__ = "desktop_devices"
    __table_args__ = (
        Index("ix_desktop_devices_org_user", "org_id", "user_id"),
        Index("ix_desktop_devices_user_status", "user_id", "status"),
    )

    org_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey("organizations.id", name="fk_desktop_devices_org_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    user_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey("users.id", name="fk_desktop_devices_user_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    name: str = Field(max_length=120)
    platform: str = Field(max_length=16)  # "macos" | "windows"
    arch: str = Field(max_length=32)
    app_version: str = Field(max_length=32)
    capabilities_json: dict[str, Any] = Field(default_factory=dict, sa_column=Column(JSON))
    authorized_roots_json: list[dict[str, Any]] = Field(
        default_factory=list, sa_column=Column(JSON)
    )
    status: str = Field(default="offline", max_length=16)  # "online" | "offline" | "revoked"
    last_seen_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


class DesktopSession(CubeplexBase, table=True):
    """Desktop client session owning a refresh-token family for replay detection."""

    _PREFIX: ClassVar[str] = PREFIX_DESKTOP_SESSION
    __tablename__ = "desktop_sessions"
    __table_args__ = (
        Index("ix_desktop_sessions_device_id", "device_id"),
        Index("ix_desktop_sessions_user_id", "user_id"),
        Index("ix_desktop_sessions_org_user", "org_id", "user_id"),
    )

    device_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey(
                "desktop_devices.id", name="fk_desktop_sessions_device_id", ondelete="CASCADE"
            ),
            nullable=False,
        )
    )
    org_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey("organizations.id", name="fk_desktop_sessions_org_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    user_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey("users.id", name="fk_desktop_sessions_user_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    expires_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    revoked_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    last_refreshed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


class DesktopRefreshToken(CubeplexBase, table=True):
    """Individual refresh token in a DesktopSession's rotation family."""

    _PREFIX: ClassVar[str] = PREFIX_DESKTOP_REFRESH_TOKEN
    __tablename__ = "desktop_refresh_tokens"
    __table_args__ = (
        Index("uq_desktop_refresh_tokens_token_hash", "token_hash", unique=True),
        Index("ix_desktop_refresh_tokens_session_id", "session_id"),
    )

    session_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey(
                "desktop_sessions.id",
                name="fk_desktop_refresh_tokens_session_id",
                ondelete="CASCADE",
            ),
            nullable=False,
        )
    )
    token_hash: str = Field(max_length=64)
    consumed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


class DesktopOAuthCode(CubeplexBase, table=True):
    """Short-lived single-use PKCE authorization code for desktop sign-in."""

    _PREFIX: ClassVar[str] = PREFIX_DESKTOP_OAUTH_CODE
    __tablename__ = "desktop_oauth_codes"
    __table_args__ = (
        Index("uq_desktop_oauth_codes_code_hash", "code_hash", unique=True),
        Index("ix_desktop_oauth_codes_user_id", "user_id"),
    )

    code_hash: str = Field(max_length=64)
    user_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey("users.id", name="fk_desktop_oauth_codes_user_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    org_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey(
                "organizations.id", name="fk_desktop_oauth_codes_org_id", ondelete="CASCADE"
            ),
            nullable=False,
        )
    )
    code_challenge: str = Field(max_length=128)
    redirect_uri: str = Field(max_length=255)
    expires_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    consumed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
