"""System routes: /system/info (public)."""

from typing import Annotated

from fastapi import APIRouter, Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.api.schemas.system import SystemInfoResponse
from cubeplex.db import get_session

router = APIRouter(prefix="/system", tags=["system"])

# v1 hardcoded; bump on release. Kept in sync with backend/pyproject.toml.
_CUBEPLEX_VERSION = "0.11.0"


@router.get("/info", response_model=SystemInfoResponse)
async def get_system_info(
    request: Request,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> SystemInfoResponse:
    mode = getattr(request.app.state, "deployment_mode", "single_tenant")
    from cubeplex.auth.password_policy import get_password_policy
    from cubeplex.config import config
    from cubeplex.plugins.license import get_edition, get_features

    return SystemInfoResponse(
        deployment_mode=mode,  # type: ignore[arg-type]
        version=_CUBEPLEX_VERSION,
        sandbox_enabled=config.get("sandbox.enabled", False),
        password_policy=get_password_policy(),  # type: ignore[arg-type]
        edition=get_edition(),
        features=get_features(),
        public_base_url=str(config.get("public_base_url", "")).rstrip("/"),
        desktop_bridge_enabled=bool(config.get("desktop.bridge_enabled", True)),
        min_desktop_version=config.get("desktop.min_version", None),
    )
