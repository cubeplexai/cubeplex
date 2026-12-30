"""Durable binding of an external creation request to an exclusive conversation."""

from typing import Any, ClassVar

from sqlalchemy import JSON, BigInteger, Column, UniqueConstraint
from sqlmodel import Field

from cubeplex.models.mixins import CubeplexBase, OrgScopedMixin, org_scope_index
from cubeplex.models.public_id import PREFIX_CREATION


class Creation(CubeplexBase, OrgScopedMixin, table=True):
    _PREFIX: ClassVar[str] = PREFIX_CREATION
    __tablename__ = "creations"
    __table_args__ = (
        org_scope_index("creations"),
        UniqueConstraint("workspace_id", "user_id", "key", name="uq_creation_actor_key"),
        UniqueConstraint("conversation_id", name="uq_creation_conversation"),
    )

    user_id: str = Field(foreign_key="users.id", max_length=20)
    key: str = Field(max_length=128)
    conversation_id: str = Field(foreign_key="conversations.id", max_length=20)
    revision: int = Field(default=1, sa_column=Column(BigInteger, nullable=False))
    generation: int | None = Field(default=None, sa_column=Column(BigInteger, nullable=True))
    root_run_id: str | None = Field(default=None, max_length=200)
    state: str = Field(default="allocated", max_length=24)
    data: dict[str, Any] = Field(default_factory=dict, sa_column=Column(JSON, nullable=False))
