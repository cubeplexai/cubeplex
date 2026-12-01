"""Internal front door for context calls from a managed sandbox command.

Sidecar authentication proves the sandbox. The command nonce proves which
managed command inside that sandbox is calling, and the command row must still
be starting or running. Tool calls go through the default-deny adapter. Model
calls go through the shared bridge, which keeps validation, limits, and
timeouts.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.cache import RedisHandle, redis_dep
from cubeplex.db import get_session
from cubeplex.models.membership import Role
from cubeplex.models.sandbox_command import SandboxCommand, SandboxCommandStatus
from cubeplex.sandbox_env.context_bridge import ToolNotAllowed, tool_call, tool_describe, tool_list
from cubeplex.sandbox_env.exchange_auth import SidecarAuthenticator
from cubeplex.services.artifact_bridge import (
    ArtifactBridgeDisabled,
    ArtifactCallFailed,
    ArtifactCallInvalidInput,
    ArtifactCallRateLimited,
    ArtifactFunctionNotFound,
    dispatch,
    sandbox_policy,
)
from cubeplex.services.artifact_bridge.types import ArtifactCallContext
from cubeplex.services.context_bridge import load_command_nonce

router = APIRouter(prefix="/internal/context", tags=["internal-context"])

_LIVE = {SandboxCommandStatus.starting.value, SandboxCommandStatus.running.value}
_LLM_ACTIONS = {"llm_generate": "llm.generate", "llm_classify": "llm.classify"}


class ContextDispatchRequest(BaseModel):
    action: Literal["tool_call", "tool_list", "tool_describe", "llm_generate", "llm_classify"]
    tool_name: str | None = Field(default=None, max_length=128)
    arguments: dict[str, Any] = Field(default_factory=dict)


class ContextDispatchResponse(BaseModel):
    success: bool
    result: Any = None
    error: str | None = None


def _authenticator(request: Request) -> SidecarAuthenticator:
    return request.app.state.sidecar_authenticator  # type: ignore[no-any-return]


def _tool_registry(request: Request) -> Any:
    """A deployment or a test can pin the registry; otherwise it is built per call."""
    return getattr(request.app.state, "context_tool_registry", None)


async def _tools_for_command(command: Any, role: Role) -> Any:
    """Read-only platform tools scoped to the managed command's caller.

    Code mode must not grow a second tool executor, so this reuses the same
    capability registry an agent run uses. Mutations stay closed: a sandbox
    command lists and calls the read tools, and writes keep their own routes.
    """
    from collections.abc import AsyncIterator
    from contextlib import asynccontextmanager

    from cubeplex.agents.actions.context import ScopeContext
    from cubeplex.agents.actions.registry import tools_for_run
    from cubeplex.db.engine import async_session_maker

    @asynccontextmanager
    async def _context() -> AsyncIterator[tuple[ScopeContext, Any]]:
        async with async_session_maker() as session:
            yield (
                ScopeContext(
                    org_id=command.org_id,
                    workspace_id=command.workspace_id,
                    user_id=command.user_id,
                    role=role,
                    conversation_id=command.conversation_id,
                ),
                session,
            )

    return tools_for_run(_context, allow_mutations=False)


@router.post("/dispatch", response_model=ContextDispatchResponse)
async def context_dispatch(
    body: ContextDispatchRequest,
    request: Request,
    session: Annotated[AsyncSession, Depends(get_session)],
    redis: Annotated[RedisHandle, Depends(redis_dep)],
    authenticator: Annotated[SidecarAuthenticator, Depends(_authenticator)],
) -> ContextDispatchResponse:
    try:
        identity = await authenticator.verify(request)
    except PermissionError as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "sidecar auth failed") from exc

    command_id = request.headers.get("x-codemode-command-id", "")
    presented = request.headers.get("x-codemode-nonce", "")
    if not command_id or not presented:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "missing command nonce")
    command = await load_command_nonce(redis, command_id)
    if command is None or command.nonce != presented:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid or expired command nonce")
    if command.sandbox_instance_id != identity.sandbox_id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "sandbox identity mismatch")

    row = await session.get(SandboxCommand, command_id)
    if (
        row is None
        or row.org_id != command.org_id
        or row.workspace_id != command.workspace_id
        or row.status not in _LIVE
    ):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "command is not live")

    if body.action in {"tool_list", "tool_describe", "tool_call"}:
        return await _tools(request, session, command, body)
    return await _llm(session, redis, command, body)


async def _tools(
    request: Request,
    session: AsyncSession,
    command: Any,
    body: ContextDispatchRequest,
) -> ContextDispatchResponse:
    # Code mode runs as the caller, never above them. A membership lookup
    # failure must not widen the role, so an unknown member stays a member.
    role = Role.MEMBER
    try:
        from cubeplex.repositories.membership import MembershipRepository

        role = (
            await MembershipRepository(session).get_role(
                user_id=command.user_id, workspace_id=command.workspace_id
            )
            or Role.MEMBER
        )
    except Exception:
        role = Role.MEMBER
    registry = _tool_registry(request) or await _tools_for_command(command, role)
    try:
        if body.action == "tool_list":
            result = tool_list(registry)
        elif body.action == "tool_describe":
            if not body.tool_name:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "tool_name required")
            result = tool_describe(registry, body.tool_name)
        else:
            if not body.tool_name:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "tool_name required")
            result = await tool_call(registry, body.tool_name, body.arguments)
    except ToolNotAllowed:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "tool is not allowed") from None
    return ContextDispatchResponse(success=True, result=result)


async def _llm(
    session: AsyncSession,
    redis: RedisHandle,
    command: Any,
    body: ContextDispatchRequest,
) -> ContextDispatchResponse:
    context = ArtifactCallContext(
        org_id=command.org_id,
        workspace_id=command.workspace_id,
        user_id=command.user_id,
        role=Role.MEMBER,
        conversation_id=command.conversation_id,
        surface="sandbox",
        session=session,
        run_id=command.run_id,
        command_id=command.command_id,
    )
    try:
        result = await dispatch(
            context,
            _LLM_ACTIONS[body.action],
            body.arguments,
            redis=redis,
            policy=sandbox_policy(context, timeout_seconds=30),
        )
    except ArtifactFunctionNotFound:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, "context function is not available"
        ) from None
    except ArtifactCallInvalidInput as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from None
    except ArtifactCallRateLimited:
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many context calls; try again in a minute",
            headers={"Retry-After": "60"},
        ) from None
    except ArtifactBridgeDisabled:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Context bridge is disabled"
        ) from None
    except ArtifactCallFailed as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(exc)) from None
    return ContextDispatchResponse(success=True, result=result)
