"""Internal front door for context calls from a managed sandbox command.

Sidecar authentication proves the sandbox. The command nonce proves which
managed command inside that sandbox is calling, and the command row must still
be starting or running. Tool calls go through the default-deny adapter, then
the same per-command rate limit and timeout as model calls. Model calls go
through the shared bridge, which keeps validation, limits, and timeouts.
"""

from __future__ import annotations

import asyncio
import hmac
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from loguru import logger
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from cubeplex.cache import RedisHandle, redis_dep
from cubeplex.config import config
from cubeplex.db import get_session
from cubeplex.models.membership import Role
from cubeplex.models.sandbox_command import SandboxCommand, SandboxCommandStatus
from cubeplex.sandbox_env.context_bridge import (
    ToolNotAllowed,
    tool_allowed,
    tool_call,
    tool_describe,
    tool_list,
)
from cubeplex.sandbox_env.exchange_auth import SidecarAuthenticator
from cubeplex.services.call_bridge import (
    BridgeDisabled,
    CallContext,
    CallFailed,
    CallInvalidInput,
    CallRateLimited,
    DispatchPolicy,
    FunctionNotFound,
    dispatch,
    enforce_rate_limit,
    sandbox_policy,
)
from cubeplex.services.context_bridge import load_command_nonce, record_nested_step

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


_DEFAULT_TOOL_TIMEOUT_SECONDS = 30.0
_DEFAULT_LLM_TIMEOUT_SECONDS = 30.0


def _tool_is_allowed(name: str) -> bool:
    return tool_allowed(name)


def _command_deadline(command: Any, row: Any | None = None) -> datetime | None:
    """Resolve the command's deadline from the DB row or the command nonce."""
    raw = getattr(row, "monitor_deadline_at", None) if row is not None else None
    if raw is None:
        raw = getattr(command, "monitor_deadline_at", None) or getattr(command, "deadline_at", None)
    if raw is None:
        return None
    if isinstance(raw, str):
        if not raw:
            return None
        try:
            deadline = datetime.fromisoformat(raw)
        except ValueError:
            return None
    elif isinstance(raw, datetime):
        deadline = raw
    else:
        return None
    if deadline.tzinfo is None:
        return deadline.replace(tzinfo=UTC)
    return deadline


def _remaining_timeout_seconds(
    command: Any,
    row: Any | None = None,
    *,
    cap: float,
) -> float:
    """The shorter of ``cap`` and the command's remaining deadline."""
    deadline = _command_deadline(command, row)
    if deadline is None:
        return cap
    remaining = float((deadline - datetime.now(UTC)).total_seconds())
    if remaining <= 0:
        return 0.0
    return min(cap, remaining)


def _tool_timeout_seconds(command: Any, row: Any | None = None) -> float:
    """The shorter of the per-call cap and the command's remaining deadline."""
    cap = float(config.get("codemode.tool_timeout_seconds", _DEFAULT_TOOL_TIMEOUT_SECONDS))
    return _remaining_timeout_seconds(command, row, cap=cap)


def _llm_timeout_seconds(command: Any, row: Any | None = None) -> float:
    """The shorter of the per-call cap and the command's remaining deadline."""
    cap = float(config.get("codemode.llm_timeout_seconds", _DEFAULT_LLM_TIMEOUT_SECONDS))
    return _remaining_timeout_seconds(command, row, cap=cap)


def _tool_policy(command: Any, row: Any | None = None) -> DispatchPolicy:
    """Same per-command window as ``llm.*``. Tools are not registered functions."""
    return sandbox_policy(
        CallContext(
            org_id=command.org_id,
            workspace_id=command.workspace_id,
            user_id=command.user_id,
            role=Role.MEMBER,
            conversation_id=command.conversation_id,
            surface="sandbox",
            run_id=command.run_id,
            command_id=command.command_id,
        ),
        timeout_seconds=_tool_timeout_seconds(command, row),
    )


def _tool_registry(request: Request) -> Any:
    """A test can pin the registry. Production builds it per command."""
    return getattr(request.app.state, "context_tool_registry", None)


async def _tools_for_command(
    request: Request,
    command: Any,
    *,
    sandbox: Any | None = None,
    session: AsyncSession | None = None,
) -> list[Any]:
    """The four read-only native tools plus the workspace's MCP tools.

    ``tools_for_run`` only builds capability groups (scheduled tasks, artifacts).
    None of those names are on the sandbox whitelist, so using it here made
    every production tool call 403. The native tools and MCP tools are the same
    objects an agent run registers; the adapter still drops anything else.
    ``sandbox`` is the command's reconnected instance, held open by the caller
    for the whole call so ``read`` is not bound to a handle that already closed.
    """
    memory_enabled = await _is_workspace_memory_enabled(command, session=session)
    tools: list[Any] = []
    tools.extend(_native_tools(command, sandbox=sandbox, memory_enabled=memory_enabled))
    tools.extend(await _mcp_tools(request, command))
    return tools


async def _is_workspace_memory_enabled(
    command: Any,
    *,
    session: AsyncSession | None = None,
) -> bool:
    """Read-only workspace memory check; fails closed on DB error."""
    try:
        from cubeplex.services.agent_config import is_memory_enabled

        if session is not None:
            return await is_memory_enabled(session, command.org_id, command.workspace_id)

        from cubeplex.db import async_session_maker

        async with async_session_maker() as own_session:
            return await is_memory_enabled(own_session, command.org_id, command.workspace_id)
    except Exception:
        logger.opt(exception=True).warning(
            "Failed to read workspace memory_enabled for ws={}; failing closed",
            getattr(command, "workspace_id", None),
        )
        return False


def _native_tools(
    command: Any,
    sandbox: Any | None = None,
    *,
    memory_enabled: bool = True,
) -> list[Any]:
    """calculator, datetime, read, and memory_search. Writes are not built.

    ``read`` is the same file tool an agent run registers, bound to the command's
    sandbox. Without that handle the tool is omitted rather than pointed at a
    sandbox the command does not own.
    """
    from collections.abc import AsyncIterator
    from contextlib import asynccontextmanager

    from cubeplex.db.engine import async_session_maker
    from cubeplex.middleware.sandbox import _make_file_read_tool
    from cubeplex.repositories.memory import MemoryRepository
    from cubeplex.services.memory import MemoryService
    from cubeplex.tools.builtin.memory import create_memory_tools
    from cubeplex.tools.registry import list_builtin_tools

    tools = [tool for tool in list_builtin_tools() if tool.name in {"calculator", "datetime"}]

    if memory_enabled:

        @asynccontextmanager
        async def _memory_service() -> AsyncIterator[MemoryService]:
            async with async_session_maker() as session:
                repo = MemoryRepository(
                    session,
                    user_id=command.user_id,
                    org_id=command.org_id,
                    workspace_id=command.workspace_id,
                )
                yield MemoryService(
                    repo,
                    user_id=command.user_id,
                    org_id=command.org_id,
                    workspace_id=command.workspace_id,
                )

        tools.extend(
            tool
            for tool in create_memory_tools(
                service_factory=_memory_service,
                conversation_id=command.conversation_id,
                run_id=command.run_id,
            )
            if tool.name == "memory_search"
        )
    if sandbox is not None:
        tools.append(_make_file_read_tool(sandbox, command.conversation_id))
    return tools


async def _command_sandbox(command: Any) -> Any:
    """Attach to the instance recorded for this command, then close it.

    The context route runs on the exchange listener, which may not be the worker
    that started the command, so this reconnects instead of reusing a live handle.
    The nonce carries the instance id; the provider name lives on the command
    row, because ``provider_ref`` is the process handle, not the provider.
    A provider that cannot reconnect, or an instance that is gone, leaves ``read``
    off the list. The other three native tools do not need a sandbox.
    """
    from contextlib import asynccontextmanager

    from cubeplex import db as db_engine
    from cubeplex.models.sandbox_command import SandboxCommand
    from cubeplex.sandbox.base import SandboxError
    from cubeplex.sandbox.manager import get_sandbox_manager_or_none

    manager = get_sandbox_manager_or_none()
    instance_id = getattr(command, "sandbox_instance_id", None)
    if manager is None or not instance_id:
        return None
    try:
        async with db_engine.async_session_maker() as session:
            row = await session.get(SandboxCommand, command.command_id)
    except Exception:
        logger.warning("context bridge sandbox lookup failed", exc_info=True)
        return None
    if row is None:
        return None
    try:
        provider = manager.registry.get(row.provider)
    except LookupError:
        return None
    if not provider.capabilities.reconnect:
        return None

    @asynccontextmanager
    async def _open() -> Any:
        backend = None
        try:
            backend = await provider.connect(instance_id)
            if getattr(backend, "id", None) not in (None, instance_id):
                raise SandboxError("provider attached a different sandbox instance")
            yield backend
        finally:
            if backend is not None:
                await backend.close()

    return _open


async def _mcp_tools(request: Request, command: Any) -> list[Any]:
    """Workspace MCP tools under the same ``{slug}__{tool}`` names an agent sees.

    One bad connector is skipped inside the loader. A failure of the whole
    lookup must not take the native tools down with it.
    """
    encryption = getattr(request.app.state, "encryption_backend", None)
    signer = getattr(request.app.state, "mcp_user_token_signer", None)
    redis = getattr(request.app.state, "redis", None)
    if encryption is None or signer is None or redis is None:
        return []
    try:
        import httpx

        from cubeplex.credentials.dependencies import build_credential_service
        from cubeplex.db import async_session_maker
        from cubeplex.mcp.cubeloop_runtime import load_workspace_mcp_tools_for_cubeloop
        from cubeplex.mcp.effective import MCPEffectiveConnectorService
        from cubeplex.mcp.oauth.metadata import OAuthMetadataDiscovery
        from cubeplex.mcp.oauth.token_manager import OAuthTokenManager
        from cubeplex.repositories.credential import CredentialRepository
        from cubeplex.repositories.mcp import (
            MCPConnectorRepository,
            MCPConnectorTemplateRepository,
            MCPCredentialGrantRepository,
            MCPTemplateSettingsRepository,
            MCPWorkspaceConnectorStateRepository,
        )

        http_client = getattr(request.app.state, "_mcp_oauth_http_client", None)
        if http_client is None:
            http_client = httpx.AsyncClient(timeout=30.0)
            request.app.state._mcp_oauth_http_client = http_client
        metadata = getattr(request.app.state, "_mcp_oauth_metadata_discovery", None)
        if metadata is None:
            metadata = OAuthMetadataDiscovery(http_client)
            request.app.state._mcp_oauth_metadata_discovery = metadata

        async with async_session_maker() as session:
            cred_service = build_credential_service(
                session,
                encryption,
                org_id=command.org_id,
                actor_user_id=command.user_id,
            )
            token_manager = OAuthTokenManager(
                http_client=http_client,
                redis=redis,
                encryption_backend=encryption,
                credential_repo=CredentialRepository(session, org_id=command.org_id),
                metadata=metadata,
            )
            grant_repo = MCPCredentialGrantRepository(session, org_id=command.org_id)
            effective = MCPEffectiveConnectorService(
                template_repo=MCPConnectorTemplateRepository(session),
                settings_repo=MCPTemplateSettingsRepository(session, org_id=command.org_id),
                install_repo=MCPConnectorRepository(session, org_id=command.org_id),
                state_repo=MCPWorkspaceConnectorStateRepository(session, org_id=command.org_id),
                grant_repo=grant_repo,
                org_id=command.org_id,
                token_manager=token_manager,
            )
            loaded, _citations = await load_workspace_mcp_tools_for_cubeloop(
                effective_service=effective,
                token_manager=token_manager,
                workspace_id=command.workspace_id,
                org_id=command.org_id,
                user_id=command.user_id,
                cred_service=cred_service,
                signer=signer,
                grant_repo=grant_repo,
            )
        return list(loaded)
    except Exception:
        logger.warning("context bridge MCP tools unavailable", exc_info=True)
        return []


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
    if command is None or not hmac.compare_digest(command.nonce, presented):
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
        return await _tools(request, command, body, redis, row, session=session)
    return await _llm(request, session, redis, command, body, row)


async def _tools(
    request: Request,
    command: Any,
    body: ContextDispatchRequest,
    redis: RedisHandle,
    row: Any | None = None,
    *,
    session: AsyncSession | None = None,
) -> ContextDispatchResponse:
    # Code mode runs as the caller, never above them. A membership lookup
    # failure must not widen the role, so an unknown member stays a member.
    registry = _tool_registry(request)
    sandbox_cm = None if registry is not None else await _command_sandbox(command)
    if sandbox_cm is None:
        if registry is None:
            if session is not None:
                registry = await _tools_for_command(request, command, session=session)
            else:
                registry = await _tools_for_command(request, command)
        return await _dispatch_tool(registry, body, command, redis, row)
    async with sandbox_cm() as sandbox:
        if session is not None:
            registry = await _tools_for_command(request, command, sandbox=sandbox, session=session)
        else:
            registry = await _tools_for_command(request, command, sandbox=sandbox)
        return await _dispatch_tool(registry, body, command, redis, row)


async def _dispatch_tool(
    registry: Any,
    body: ContextDispatchRequest,
    command: Any,
    redis: RedisHandle,
    row: Any | None = None,
) -> ContextDispatchResponse:
    step_id = ""
    try:
        if body.action == "tool_list":
            result: Any = tool_list(registry)
        elif body.action == "tool_describe":
            if not body.tool_name:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "tool_name required")
            result = tool_describe(registry, body.tool_name)
        else:
            if not body.tool_name:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, "tool_name required")
            policy = _tool_policy(command, row)
            # The allow-list check happens inside tool_call. Count only calls
            # that are about to run, so a denied name cannot burn the budget.
            # One bucket for every tool: a script that rotates names must not
            # get a fresh 64/minute for each name.
            if not _tool_is_allowed(body.tool_name):
                raise ToolNotAllowed(body.tool_name)
            await enforce_rate_limit(
                redis,
                name="tool",
                policy=policy,
                limit=policy.quota_limit,
            )
            step_id = await _note_step(
                redis, command, kind="tool", name=body.tool_name, phase="start"
            )
            try:
                async with asyncio.timeout(policy.timeout_seconds):
                    result = await tool_call(registry, body.tool_name, body.arguments)
            except TimeoutError:
                raise CallFailed("timed out") from None
            await _note_step(
                redis,
                command,
                kind="tool",
                name=body.tool_name,
                phase="end",
                step_id=step_id,
                summary=result,
            )
    except (CallRateLimited, CallFailed, CallInvalidInput) as exc:
        code, detail, headers = _llm_failure(exc)
        await _note_step(
            redis,
            command,
            kind="tool",
            name=body.tool_name or "tool",
            phase="error",
            step_id=step_id,
            summary=detail,
        )
        raise HTTPException(code, detail, headers=headers) from None
    except ToolNotAllowed:
        await _note_step(
            redis,
            command,
            kind="tool",
            name=body.tool_name or "tool",
            phase="error",
            step_id=step_id,
            summary="tool is not allowed",
        )
        raise HTTPException(status.HTTP_403_FORBIDDEN, "tool is not allowed") from None
    except HTTPException:
        raise
    except Exception as exc:
        if step_id:
            await _note_step(
                redis,
                command,
                kind="tool",
                name=body.tool_name or "tool",
                phase="error",
                step_id=step_id,
                summary=str(exc) or "tool call failed",
            )
        raise
    return ContextDispatchResponse(success=True, result=result)


async def _llm(
    request: Request,
    session: AsyncSession,
    redis: RedisHandle,
    command: Any,
    body: ContextDispatchRequest,
    row: Any | None = None,
) -> ContextDispatchResponse:
    context = CallContext(
        org_id=command.org_id,
        workspace_id=command.workspace_id,
        user_id=command.user_id,
        role=Role.MEMBER,
        conversation_id=command.conversation_id,
        surface="sandbox",
        session=session,
        encryption_backend=getattr(request.app.state, "encryption_backend", None),
        tracer=getattr(request.app.state, "tracer", None),
        run_id=command.run_id,
        command_id=command.command_id,
    )
    name = _LLM_ACTIONS.get(body.action, body.action)
    step_id = ""
    try:
        name = _LLM_ACTIONS[body.action]
        step_id = await _note_step(redis, command, kind="llm", name=name, phase="start")
        result = await dispatch(
            context,
            name,
            body.arguments,
            redis=redis,
            policy=sandbox_policy(context, timeout_seconds=_llm_timeout_seconds(command, row)),
        )
    except KeyError:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND, "context function is not available"
        ) from None
    except Exception as exc:
        await _close_llm_step(redis, command, name=name, step_id=step_id, exc=exc)
        raise
    else:
        # The SDK returns the payload directly. Unwrap only these two.
        payload: Any = result
        if name == "llm.generate" and isinstance(result, dict):
            payload = result.get("text")
        elif name == "llm.classify" and isinstance(result, dict):
            payload = result.get("label")
        await _note_step(
            redis, command, kind="llm", name=name, phase="end", step_id=step_id, summary=payload
        )
        return ContextDispatchResponse(success=True, result=payload)


def _llm_failure(exc: Exception) -> tuple[int, str, dict[str, str] | None]:
    if isinstance(exc, FunctionNotFound):
        return status.HTTP_404_NOT_FOUND, "context function is not available", None
    if isinstance(exc, CallInvalidInput):
        return status.HTTP_400_BAD_REQUEST, str(exc), None
    if isinstance(exc, CallRateLimited):
        return (
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many context calls; try again in a minute",
            {"Retry-After": "60"},
        )
    if isinstance(exc, BridgeDisabled):
        return status.HTTP_503_SERVICE_UNAVAILABLE, "Context bridge is disabled", None
    if isinstance(exc, CallFailed):
        return status.HTTP_502_BAD_GATEWAY, str(exc), None
    return status.HTTP_502_BAD_GATEWAY, str(exc) or "context call failed", None


async def _close_llm_step(
    redis: RedisHandle,
    command: Any,
    *,
    name: str,
    step_id: str,
    exc: Exception,
) -> None:
    """Finish the start row with the same id, then re-raise as HTTP."""
    code, detail, headers = _llm_failure(exc)
    if step_id:
        await _note_step(
            redis,
            command,
            kind="llm",
            name=name,
            phase="error",
            step_id=step_id,
            summary=detail,
        )
    raise HTTPException(code, detail, headers=headers) from None


async def _note_step(
    redis: RedisHandle,
    command: Any,
    *,
    kind: str,
    name: str,
    phase: str,
    step_id: str = "",
    summary: Any = "",
) -> str:
    """Record one nested step. A recording failure must not fail the call."""
    from uuid import uuid4

    chosen = step_id or uuid4().hex
    try:
        await record_nested_step(
            redis,
            command_id=command.command_id,
            run_id=command.run_id,
            conversation_id=command.conversation_id,
            parent_tool_call_id=command.tool_call_id,
            kind=kind,
            name=name,
            phase=phase,
            step_id=chosen,
            summary="" if summary is None else summary,
        )
    except Exception:
        logger.warning("nested step was not recorded", exc_info=True)
    return chosen
