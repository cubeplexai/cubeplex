"""Select an operator-provisioned CubePod template for pinned Studio projects only."""

from __future__ import annotations

import os
import re
from dataclasses import replace
from typing import TYPE_CHECKING

from sqlalchemy import select
from sqlmodel import col

from cubeplex.models.creation import Creation
from cubeplex.sandbox.provider import resolve_default_image
from cubeplex.services import creation_brief as brief
from cubeplex.services import creation_execution_pin as pins
from cubeplex.services import creation_skill as skills
from cubeplex.services.creation_project import ProjectError, project_scope

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from cubeplex.sandbox.provider import SandboxProvider
    from cubeplex.services.sandbox_policy import EffectivePolicy

TEMPLATE = "STUDIO_CUBEPOD_TEMPLATE"


async def reserve_template(
    session: AsyncSession, row: Creation, locked: Creation, provider: str
) -> str | None:
    """The detached verified receipt is not yet on the lease-locked creation."""
    template = os.environ.get(TEMPLATE)
    if not template or provider != "cubepod" or not pins._scope(row):
        return None
    if row.data["intent"].get("skill") != skills.MAIN or not row.data.get("studio_request"):
        return None
    if (
        project_scope(row) != project_scope(locked)
        or row.key != locked.key
        or locked.state != "allocated"
        or locked.root_run_id
        or row.data.get("skill", {}).get("files_verified") is not True
        or any(
            row.data.get(k) != locked.data.get(k)
            for k in ("intent", "request_digest", "studio_request", "brief_skill_digest")
        )
    ):
        raise ProjectError("project_template_binding_lost")
    try:
        brief.current(row)
    except ValueError as exc:
        raise ProjectError("project_template_binding_lost") from exc
    await pins.require_current(session, row)
    return template


async def project_policy(
    session: AsyncSession,
    policy: EffectivePolicy,
    provider: SandboxProvider,
    scope_id: str,
    org_id: str,
    workspace_id: str,
    user_id: str | None,
    *,
    fresh: bool,
    template: str | None,
) -> EffectivePolicy:
    """Only create/recreate uses this path. Existing live instances stay attached."""
    if not fresh:
        # Lazy attach and background revival do not carry the preparation callback.
        # Scope syntax only narrows the query. The server-side pin binds the template.
        row = await session.scalar(
            select(Creation).where(
                col(Creation.org_id) == org_id,
                col(Creation.workspace_id) == workspace_id,
                col(Creation.data)["project"]["scope_id"].as_string() == scope_id,
                col(Creation.data)["project"]["cubepod_template"].as_string().is_not(None),
            )
        )
        if row is None:
            return policy
        if (
            row.user_id != user_id
            or project_scope(row) != scope_id
            or row.data["project"].get("provider") != "cubepod"
            or not pins.proof(row)
        ):
            raise ProjectError("project_template_binding_lost")
        template = row.data["project"]["cubepod_template"]
    if template is None:
        return policy
    if (
        template != os.environ.get(TEMPLATE)
        or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", template)
        or policy.default_image != resolve_default_image(provider)
    ):
        raise ProjectError("project_template_policy_denied")
    return replace(policy, default_image=template)
