"""Desktop client models: devices, PKCE OAuth codes, and refresh-rotating sessions."""

from __future__ import annotations

from datetime import datetime
from typing import Any, ClassVar

from sqlalchemy import JSON, Column, DateTime, ForeignKey, Index, String
from sqlmodel import Field

from cubeplex.models.mixins import CubeplexBase
from cubeplex.models.public_id import (
    PREFIX_DESKTOP_DEVICE,
    PREFIX_DESKTOP_OAUTH_CODE,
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

    org_id: str = Field(foreign_key="organizations.id", max_length=20)
    user_id: str = Field(foreign_key="users.id", max_length=20)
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
    """Desktop client refresh-token session with single-use rotation & replay detection."""

    _PREFIX: ClassVar[str] = PREFIX_DESKTOP_SESSION
    __tablename__ = "desktop_sessions"
    __table_args__ = (
        Index("ix_desktop_sessions_device_id", "device_id"),
        Index("ix_desktop_sessions_user_id", "user_id"),
        Index("uq_desktop_sessions_refresh_hash", "refresh_token_hash", unique=True),
        Index("ix_desktop_sessions_prev_refresh_hash", "previous_refresh_token_hash"),
    )

    device_id: str = Field(
        sa_column=Column(
            String(20),
            ForeignKey("desktop_devices.id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    org_id: str = Field(foreign_key="organizations.id", max_length=20)
    user_id: str = Field(foreign_key="users.id", max_length=20)
    refresh_token_hash: str = Field(max_length=64)
    previous_refresh_token_hash: str | None = Field(default=None, max_length=64)
    expires_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    revoked_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    last_refreshed_at: datetime | None = Field(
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
    user_id: str = Field(foreign_key="users.id", max_length=20)
    org_id: str = Field(foreign_key="organizations.id", max_length=20)
    code_challenge: str = Field(max_length=128)
    redirect_uri: str = Field(max_length=255)
    expires_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    consumed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
