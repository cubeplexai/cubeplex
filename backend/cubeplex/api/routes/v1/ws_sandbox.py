"""Workspace-scope sandbox endpoints.

- ``/status`` — read-only sandbox status for the workspace sandbox page.
- ``/files`` — list direct children of a sandbox directory.
- ``/files/content`` — read a text file for inline preview.
- ``/files/download`` — stream a file as a download.
- ``/files/preview-token`` — issue nonce for Office Online Viewer.
- ``/terminal`` — start ttyd and return a signed URL.

Scope-isolated: no admin counterpart — admins see fleet-wide info via a
different surface.
"""

import mimetypes
import posixpath
import secrets
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from typing import Annotated, Any, cast
from urllib.parse import quote

import orjson
from fastapi import (
    APIRouter,
    Depends,
    File,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import StreamingResponse
from loguru import logger
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from cubeplex.api.range_response import (
    RangeNotSatisfiableError,
    build_range_streaming_response,
    guess_media_type,
    parse_byte_range,
    range_not_satisfiable_response,
)
from cubeplex.api.schemas.sandbox_policy import (
    SandboxCapabilitiesOut,
    SandboxStatusOut,
    SandboxStatusValue,
)
from cubeplex.auth.context import RequestContext
from cubeplex.auth.dependencies import require_member
from cubeplex.cache import RedisHandle, redis_dep
from cubeplex.db.session import get_session
from cubeplex.models.membership import Role
from cubeplex.models.user_sandbox import UserSandbox
from cubeplex.repositories.user_sandbox import UserSandboxRepository
from cubeplex.sandbox import (
    SandboxCapabilities,
    SandboxCapabilityUnsupportedError,
    SandboxConflictError,
    SandboxError,
    SandboxFileTooLargeError,
    SandboxNotFoundError,
    close_sandbox_handle,
    closing_sandbox,
)
from cubeplex.sandbox.manager import SandboxManager, get_sandbox_manager
from cubeplex.sandbox.provider import SandboxProvider
from cubeplex.sandbox.registry import UnknownSandboxProviderError
from cubeplex.sandbox.scope import get_workspace_sandbox_mode, resolve_sandbox_target_pure
from cubeplex.utils.http import content_disposition
from cubeplex.utils.time import utc_isoformat

router = APIRouter(prefix="/ws/{workspace_id}/sandbox", tags=["ws-sandbox"])


def resolve_provider_and_caps(
    manager: SandboxManager, provider_name: str | None
) -> tuple[str, SandboxCapabilities]:
    """Return ``(provider_name, capabilities)`` for a row, falling back safely."""
    registry = getattr(manager, "registry", None)
    if registry is not None:
        try:
            provider = registry.get(provider_name)
            return provider.name, provider.capabilities
        except UnknownSandboxProviderError:
            return (provider_name or "unknown", SandboxCapabilities())
    default_provider = getattr(manager, "default_provider", None)
    if default_provider is not None and provider_name in (None, default_provider.name):
        return default_provider.name, default_provider.capabilities
    return (provider_name or "unknown", SandboxCapabilities())


def resolve_row_provider_and_caps(
    manager: SandboxManager, row: UserSandbox | None
) -> tuple[str, SandboxCapabilities]:
    """Return ``(provider_name, capabilities)`` for *row* or default for revivable rows."""
    if row is None or row.status in ("terminated", "failed"):
        provider = manager.default_provider
        return provider.name, provider.capabilities
    return resolve_provider_and_caps(manager, row.provider)


def build_sandbox_status_out(manager: SandboxManager, row: UserSandbox | None) -> SandboxStatusOut:
    """Serialize *row* (or absent state) into ``SandboxStatusOut``."""
    provider_name, caps = resolve_row_provider_and_caps(manager, row)
    if row is None:
        return SandboxStatusOut(
            status="absent",
            provider=provider_name,
            capabilities=SandboxCapabilitiesOut.from_capabilities(caps),
            default_image=None,
            last_activity_at=None,
            browser_url=None,
        )
    return SandboxStatusOut(
        status=cast(SandboxStatusValue, row.status),
        provider=provider_name,
        capabilities=SandboxCapabilitiesOut.from_capabilities(caps),
        default_image=row.image,
        last_activity_at=utc_isoformat(row.last_activity_at),
        browser_url=None,
    )


async def resolve_scope_provider(
    session: AsyncSession | None,
    manager: SandboxManager,
    *,
    org_id: str,
    workspace_id: str,
    scope_type: str,
    scope_id: str,
) -> SandboxProvider | None:
    """Resolve the active provider for a scope, defaulting for absent/revivable rows."""
    registry = getattr(manager, "registry", None)
    if session is not None and registry is not None:
        repo = UserSandboxRepository(session, org_id=org_id, workspace_id=workspace_id)
        row = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
        if row is not None and row.status not in ("terminated", "failed"):
            try:
                return cast(SandboxProvider, registry.get(row.provider))
            except UnknownSandboxProviderError:
                return None
    return cast(SandboxProvider | None, getattr(manager, "default_provider", None))


def _validate_path_within(raw_path: str, workdir: str) -> str:
    root = posixpath.normpath(workdir)
    normalized = posixpath.normpath(raw_path)
    prefix = "/" if root == "/" else f"{root.rstrip('/')}/"
    if normalized != root and not normalized.startswith(prefix):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="path outside workspace",
        )
    return normalized


async def _assert_personal_or_conv_access(
    session: AsyncSession,
    ctx: RequestContext,
    conversation_id: str,
    creator_user_id: str,
) -> None:
    """Caller must be the creator OR a conversation_participant. 404 on miss."""
    if creator_user_id == ctx.user.id:
        return
    from cubeplex.models.conversation_participant import ConversationParticipant

    cp_stmt = select(cast(Any, ConversationParticipant.user_id)).where(
        cast(Any, ConversationParticipant.conversation_id) == conversation_id,
        cast(Any, ConversationParticipant.user_id) == ctx.user.id,
    )
    if (await session.execute(cp_stmt)).scalar_one_or_none() is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Conversation not found")


async def _assert_topic_access(
    session: AsyncSession,
    ctx: RequestContext,
    topic_id: str,
    conversation_id: str,
) -> None:
    """Caller must be a topic_participant OR a conversation_participant.

    Covers two routes into a topic conv: full topic membership AND the
    single-conv invite case where only the specific conversation has the
    user as an actor.
    """
    from cubeplex.models.conversation_participant import ConversationParticipant
    from cubeplex.models.topic import TopicParticipant

    tp_stmt = select(cast(Any, TopicParticipant.user_id)).where(
        cast(Any, TopicParticipant.topic_id) == topic_id,
        cast(Any, TopicParticipant.user_id) == ctx.user.id,
    )
    if (await session.execute(tp_stmt)).scalar_one_or_none() is not None:
        return
    cp_stmt = select(cast(Any, ConversationParticipant.user_id)).where(
        cast(Any, ConversationParticipant.conversation_id) == conversation_id,
        cast(Any, ConversationParticipant.user_id) == ctx.user.id,
    )
    if (await session.execute(cp_stmt)).scalar_one_or_none() is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Conversation not found")


async def _resolve_sandbox_scope(
    session: AsyncSession | None, ctx: RequestContext, conversation_id: str | None
) -> tuple[str, str, str | None]:
    """Resolve ``(scope_type, scope_id, owner_user_id)`` for a sandbox lookup.

    Conversation/topic ACL checks always run FIRST when ``conversation_id`` is
    supplied so non-participants consistently receive 404 even in workspaces
    with ``sandbox_mode == 'workspace'``. When ``session is None`` and
    ``conversation_id is None`` (pure unit tests), treats the workspace as
    ``'per_user'``.
    """
    if conversation_id is None:
        try:
            ws_mode = await get_workspace_sandbox_mode(session, ctx.workspace_id)
        except LookupError as exc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Workspace not found") from exc
        target = resolve_sandbox_target_pure(
            workspace_id=ctx.workspace_id,
            workspace_sandbox_mode=ws_mode,
            caller_user_id=ctx.user.id,
        )
        return target.scope_type, target.scope_id, target.owner_user_id

    if session is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Conversation not found")

    from cubeplex.models.conversation import Conversation
    from cubeplex.models.topic import Topic
    from cubeplex.services.creation_store import by_conversation

    conv_stmt = select(
        cast(Any, Conversation.topic_id),
        cast(Any, Conversation.creator_user_id),
        cast(Any, Conversation.is_group_chat),
    ).where(
        cast(Any, Conversation.id) == conversation_id,
        cast(Any, Conversation.workspace_id) == ctx.workspace_id,
    )
    row = (await session.execute(conv_stmt)).first()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Conversation not found")
    # The ordinary panel, browser and artifact write-back share this resolver.
    # A creation must never map to a workspace or topic sandbox through these paths.
    if await by_conversation(session, conversation_id) is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Sandbox not found")
    topic_id, creator_user_id, is_group_chat = row
    creator_user_id_s = str(creator_user_id)
    if topic_id is None:
        await _assert_personal_or_conv_access(session, ctx, conversation_id, creator_user_id_s)
        try:
            ws_mode = await get_workspace_sandbox_mode(session, ctx.workspace_id)
        except LookupError as exc:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Workspace not found") from exc
        target = resolve_sandbox_target_pure(
            workspace_id=ctx.workspace_id,
            workspace_sandbox_mode=ws_mode,
            caller_user_id=ctx.user.id,
            conversation_id=conversation_id,
            is_group_chat=bool(is_group_chat),
            conversation_creator_user_id=creator_user_id_s,
        )
        return target.scope_type, target.scope_id, target.owner_user_id

    await _assert_topic_access(session, ctx, str(topic_id), conversation_id)
    topic_stmt = select(
        cast(Any, Topic.sandbox_mode),
        cast(Any, Topic.creator_user_id),
    ).where(
        cast(Any, Topic.id) == topic_id,
        cast(Any, Topic.is_archived).is_(False),
    )
    topic_row = (await session.execute(topic_stmt)).first()
    if topic_row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Conversation not found")
    mode, topic_creator_user_id = topic_row
    topic_creator_user_id_s = str(topic_creator_user_id or ctx.user.id)

    try:
        ws_mode = await get_workspace_sandbox_mode(session, ctx.workspace_id)
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Workspace not found") from exc
    target = resolve_sandbox_target_pure(
        workspace_id=ctx.workspace_id,
        workspace_sandbox_mode=ws_mode,
        caller_user_id=ctx.user.id,
        conversation_id=conversation_id,
        topic_id=str(topic_id),
        topic_sandbox_mode=mode,
        topic_creator_user_id=topic_creator_user_id_s,
    )
    return target.scope_type, target.scope_id, target.owner_user_id


@router.get("/status", response_model=SandboxStatusOut)
async def get_sandbox_status(
    workspace_id: str,
    session: Annotated[AsyncSession, Depends(get_session)],
    ctx: Annotated[RequestContext, Depends(require_member)],
    conversation_id: str | None = Query(default=None),
) -> SandboxStatusOut:
    """Return the active sandbox row for this scope, or absent.

    With ``conversation_id`` set to a dedicated-mode topic conversation,
    returns the topic-keyed sandbox row instead of the caller's personal
    one so the panel reflects what the agent is actually using.
    """
    manager = get_sandbox_manager()
    repo = UserSandboxRepository(session, org_id=ctx.org_id, workspace_id=workspace_id)
    scope_type, scope_id, _owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    row = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
    return build_sandbox_status_out(manager, row)


# ── File listing ────────────────────────────────────────────────────


class SandboxFileEntry(BaseModel):
    path: str
    name: str
    is_dir: bool
    size: int
    modified_at: str


@router.get("/files", response_model=list[SandboxFileEntry])
async def list_sandbox_files(
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    path: str | None = Query(default=None),
    conversation_id: str | None = Query(default=None),
) -> list[SandboxFileEntry]:
    """List direct children of a directory in the sandbox."""
    manager = get_sandbox_manager()
    scope_type, scope_id, owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    provider = await resolve_scope_provider(
        session,
        manager,
        org_id=ctx.org_id,
        workspace_id=ctx.workspace_id,
        scope_type=scope_type,
        scope_id=scope_id,
    )
    if path is not None and provider is not None:
        _validate_path_within(path, provider.default_workdir)
    try:
        attachment = await manager.get_or_create(
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=owner_user_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
        )
        async with closing_sandbox(attachment.sandbox) as sandbox:
            normalized = (
                posixpath.normpath(sandbox.workdir)
                if path is None
                else _validate_path_within(path, sandbox.workdir)
            )
            await manager.touch(
                sandbox.id,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
            )
            entries = await sandbox.list_dir(normalized)
    except HTTPException:
        raise
    except SandboxCapabilityUnsupportedError as exc:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=str(exc),
        ) from exc
    except FileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="directory not found",
        ) from None
    except SandboxError as exc:
        logger.warning(
            "sandbox file listing failed for ws {}: {}",
            ctx.workspace_id,
            exc,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="sandbox unavailable; please retry",
        ) from exc

    result: list[SandboxFileEntry] = []
    for e in entries:
        if not e.name or e.name.startswith("."):
            continue
        result.append(
            SandboxFileEntry(
                path=e.path,
                name=e.name,
                is_dir=e.is_dir,
                size=0 if e.is_dir else e.size,
                modified_at=utc_isoformat(e.modified_at),
            )
        )
    result.sort(key=lambda r: (not r.is_dir, r.name.lower()))
    return result


# ── File content & download ────────────────────────────────────────

MAX_PREVIEW_BYTES = 1_048_576  # 1 MB


class SandboxFileContent(BaseModel):
    content: str
    mime_type: str


@router.get("/files/content", response_model=SandboxFileContent)
async def get_sandbox_file_content(
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    path: str = Query(...),
    conversation_id: str | None = Query(default=None),
) -> SandboxFileContent:
    """Read a text file from the sandbox for inline preview."""
    manager = get_sandbox_manager()
    scope_type, scope_id, owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    provider = await resolve_scope_provider(
        session,
        manager,
        org_id=ctx.org_id,
        workspace_id=ctx.workspace_id,
        scope_type=scope_type,
        scope_id=scope_id,
    )
    if provider is not None:
        _validate_path_within(path, provider.default_workdir)
    try:
        attachment = await manager.get_or_create(
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=owner_user_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
        )
        async with closing_sandbox(attachment.sandbox) as sandbox:
            normalized = _validate_path_within(path, sandbox.workdir)
            content = await sandbox.read_text(normalized, max_bytes=MAX_PREVIEW_BYTES)
    except HTTPException:
        raise
    except SandboxFileTooLargeError:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="file too large for preview; use download instead",
        ) from None
    except SandboxCapabilityUnsupportedError as exc:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=str(exc),
        ) from exc
    except FileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="file not found",
        ) from None
    except SandboxError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="sandbox unavailable",
        ) from exc

    mime, _ = mimetypes.guess_type(normalized)
    return SandboxFileContent(content=content, mime_type=mime or "text/plain")


@router.get("/files/download")
async def download_sandbox_file(
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    path: str = Query(...),
    conversation_id: str | None = Query(default=None),
    inline: bool = Query(default=False),
    request: Request = cast(Request, None),
) -> Response:
    """Stream a file from the sandbox (supports HTTP Range for media seeking)."""
    manager = get_sandbox_manager()
    scope_type, scope_id, owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    provider = await resolve_scope_provider(
        session,
        manager,
        org_id=ctx.org_id,
        workspace_id=ctx.workspace_id,
        scope_type=scope_type,
        scope_id=scope_id,
    )
    if provider is not None:
        _validate_path_within(path, provider.default_workdir)
    stack = AsyncExitStack()
    streaming = False
    try:
        attachment = await manager.get_or_create(
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=owner_user_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
        )
        sandbox = attachment.sandbox
        stack.push_async_callback(close_sandbox_handle, sandbox)
        normalized = _validate_path_within(path, sandbox.workdir)
        filename = posixpath.basename(normalized)
        media_type = guess_media_type(filename)
        disposition_header = {"Content-Disposition": content_disposition(filename, inline=inline)}

        try:
            entry = await sandbox.stat_file(normalized)
        except NotImplementedError:
            entry = None

        if entry is None:
            stream = await stack.enter_async_context(sandbox.stream_file(normalized))

            async def _plain_chunks() -> AsyncIterator[bytes]:
                try:
                    async for chunk in stream:
                        yield chunk
                finally:
                    await stack.aclose()

            response = StreamingResponse(
                _plain_chunks(),
                media_type=media_type,
                headers=disposition_header,
                background=BackgroundTask(stack.aclose),
            )
            streaming = True
            return response

        if entry.is_dir:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="path is a directory",
            )

        total_size = entry.size
        range_header = request.headers.get("range") if request is not None else None
        try:
            byte_range = parse_byte_range(range_header, total_size)
        except RangeNotSatisfiableError as exc:
            return range_not_satisfiable_response(exc.total_size)

        if total_size == 0:
            return Response(
                content=b"",
                status_code=status.HTTP_200_OK,
                media_type=media_type,
                headers={**disposition_header, "Accept-Ranges": "bytes", "Content-Length": "0"},
            )

        offset = byte_range[0] if byte_range is not None else 0
        length = (byte_range[1] - byte_range[0] + 1) if byte_range is not None else None
        stream = await stack.enter_async_context(
            sandbox.stream_file_range(normalized, offset=offset, length=length)
        )

        async def chunks() -> AsyncIterator[bytes]:
            try:
                async for chunk in stream:
                    yield chunk
            finally:
                await stack.aclose()

        response = build_range_streaming_response(
            chunks(),
            total_size=total_size,
            byte_range=byte_range,
            media_type=media_type,
            headers=disposition_header,
            background=BackgroundTask(stack.aclose),
        )
        streaming = True
        return response
    except HTTPException:
        raise
    except SandboxCapabilityUnsupportedError as exc:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=str(exc),
        ) from exc
    except FileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="file not found",
        ) from None
    except SandboxError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="sandbox unavailable",
        ) from exc
    finally:
        if not streaming:
            await stack.aclose()


# ── Programmatic exec + upload (for automation / benchmark harnesses) ──
#
# The agent's `execute` tool already runs commands and writes files in the
# sandbox, but only the LLM can drive it. External automation (benchmark
# harnesses, CI, ops scripts) needs to put files and run commands out-of-band,
# authenticated by the user's own API key. These two endpoints expose exactly
# the backend capabilities the agent uses, and refresh the sandbox TTL so a
# sequence of out-of-band calls isn't reaped between steps. No new privilege:
# the caller can already run anything in their own sandbox via the agent.


class SandboxExecRequest(BaseModel):
    command: str
    timeout: int | None = None
    envs: dict[str, str] | None = None


class SandboxExecResponse(BaseModel):
    output: str
    exit_code: int | None


@router.post("/exec", response_model=SandboxExecResponse)
async def exec_in_sandbox(
    body: SandboxExecRequest,
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    conversation_id: str | None = Query(default=None),
) -> SandboxExecResponse:
    """Run a shell command in the workspace sandbox; return combined output + exit code."""
    manager = get_sandbox_manager()
    scope_type, scope_id, owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    try:
        attachment = await manager.get_or_create(
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=owner_user_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
        )
        async with closing_sandbox(attachment.sandbox) as sandbox:
            result = await sandbox.execute(body.command, timeout=body.timeout, envs=body.envs)
            await manager.touch(
                sandbox.id, org_id=ctx.org_id, workspace_id=ctx.workspace_id, force=True
            )
    except SandboxError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="sandbox unavailable",
        ) from exc
    return SandboxExecResponse(output=result.output, exit_code=result.exit_code)


@router.post("/files/upload")
async def upload_sandbox_file(
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    file: Annotated[UploadFile, File(...)],
    path: str = Query(...),
    conversation_id: str | None = Query(default=None),
) -> dict[str, object]:
    """Upload a file to an absolute path under the sandbox workdir."""
    manager = get_sandbox_manager()
    scope_type, scope_id, owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    provider = await resolve_scope_provider(
        session,
        manager,
        org_id=ctx.org_id,
        workspace_id=ctx.workspace_id,
        scope_type=scope_type,
        scope_id=scope_id,
    )
    if provider is not None:
        _validate_path_within(path, provider.default_workdir)
    content = await file.read()
    try:
        attachment = await manager.get_or_create(
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=owner_user_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
        )
        async with closing_sandbox(attachment.sandbox) as sandbox:
            normalized = _validate_path_within(path, sandbox.workdir)
            await sandbox.upload([(normalized, content)])
            await manager.touch(
                sandbox.id, org_id=ctx.org_id, workspace_id=ctx.workspace_id, force=True
            )
    except HTTPException:
        raise
    except SandboxError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="sandbox unavailable",
        ) from exc
    return {"ok": True, "path": normalized, "bytes": len(content)}


# ── Office preview token ───────────────────────────────────────────

SANDBOX_OTK_TTL_SECONDS = 300  # 5 minutes
OFFICE_EXTENSIONS = {".docx", ".xlsx", ".pptx"}


class SandboxPreviewTokenResponse(BaseModel):
    download_url: str
    viewer_url: str


@router.post(
    "/files/preview-token",
    response_model=SandboxPreviewTokenResponse,
)
async def create_sandbox_preview_token(
    request: Request,
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    rh: Annotated[RedisHandle, Depends(redis_dep)],
    path: str = Query(...),
    conversation_id: str | None = Query(default=None),
) -> SandboxPreviewTokenResponse:
    """Issue a one-time nonce for Office Online Viewer."""
    filename = posixpath.basename(path)
    ext = filename[filename.rfind(".") :].lower() if "." in filename else ""
    if ext not in OFFICE_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(f"Office preview not supported for extension '{ext}'"),
        )

    scope_type, scope_id, _owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    # Minting a URL must not start a container: the viewer may never fetch it.
    # The download endpoint revives the row on demand, so record the stable
    # UserSandbox.id here rather than the container ID, which goes away with
    # the container.
    repo = UserSandboxRepository(session, org_id=ctx.org_id, workspace_id=ctx.workspace_id)
    record = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
    if record is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="no sandbox for this scope",
        )

    nonce = secrets.token_hex(32)
    payload = orjson.dumps(
        {
            "user_sandbox_id": record.id,
            "file_path": path,
            "org_id": ctx.org_id,
            "workspace_id": ctx.workspace_id,
            "user_id": str(ctx.user.id),
        }
    )
    key = f"{rh.key_prefix}:sandbox_otk:{nonce}"
    await rh.client.set(key, payload, ex=SANDBOX_OTK_TTL_SECONDS)

    from cubeplex.config import config

    public_url = config.get("api.public_url", "")
    base = str(public_url).rstrip("/") if public_url else str(request.base_url).rstrip("/")
    dl_url = f"{base}/api/v1/public/sandbox/dl/{nonce}/{filename}"
    viewer_url = f"https://view.officeapps.live.com/op/embed.aspx?src={quote(dl_url, safe='')}"
    return SandboxPreviewTokenResponse(download_url=dl_url, viewer_url=viewer_url)


# ── Terminal ─────────────────────────────────────────────────────────


class SandboxTerminalResponse(BaseModel):
    url: str


@router.get("/terminal", response_model=SandboxTerminalResponse)
async def get_terminal(
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    conversation_id: str | None = Query(default=None),
) -> SandboxTerminalResponse:
    """Start ttyd in the sandbox and return a signed URL."""
    manager = get_sandbox_manager()
    scope_type, scope_id, owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    provider = await resolve_scope_provider(
        session,
        manager,
        org_id=ctx.org_id,
        workspace_id=ctx.workspace_id,
        scope_type=scope_type,
        scope_id=scope_id,
    )
    if provider is not None and not provider.capabilities.terminal:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=f"terminal is not supported by provider '{provider.name}'",
        )
    try:
        attachment = await manager.get_or_create(
            scope_type=scope_type,
            scope_id=scope_id,
            user_id=owner_user_id,
            org_id=ctx.org_id,
            workspace_id=ctx.workspace_id,
        )
        async with closing_sandbox(attachment.sandbox) as sandbox:
            await sandbox.start_terminal()
            await manager.touch(
                sandbox.id,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
            )
            await manager.renew_lease(
                sandbox.id,
                org_id=ctx.org_id,
                workspace_id=ctx.workspace_id,
            )
            endpoint = await sandbox.get_terminal_endpoint()
    except SandboxCapabilityUnsupportedError as exc:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=str(exc),
        ) from exc
    except SandboxError as exc:
        logger.warning(
            "terminal unavailable for workspace {}: {}",
            ctx.workspace_id,
            exc,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="sandbox unavailable; please retry",
        ) from exc
    if endpoint.headers:
        raise HTTPException(
            status_code=501,
            detail=("terminal endpoint requires header auth; not yet supported"),
        )
    return SandboxTerminalResponse(url=endpoint.url)


class SandboxResetRootfsResponse(BaseModel):
    ok: bool
    user_sandbox_id: str
    sandbox_id: str


@router.post("/reset-rootfs", response_model=SandboxResetRootfsResponse)
async def reset_sandbox_rootfs(
    workspace_id: str,
    ctx: Annotated[RequestContext, Depends(require_member)],
    session: Annotated[AsyncSession, Depends(get_session)],
    conversation_id: str | None = Query(default=None),
) -> SandboxResetRootfsResponse:
    """Reset the sandbox RootFS while keeping its persistent workspace volume intact."""
    scope_type, scope_id, _owner_user_id = await _resolve_sandbox_scope(
        session, ctx, conversation_id
    )
    if scope_type == "workspace" and ctx.role != Role.ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="workspace admin required",
        )
    repo = UserSandboxRepository(session, org_id=ctx.org_id, workspace_id=workspace_id)
    row = await repo.get_active_by_scope(scope_type=scope_type, scope_id=scope_id)
    if row is None or row.status in ("terminated", "failed"):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No active sandbox found",
        )

    manager = get_sandbox_manager()
    try:
        result = await manager.reset_sandbox_rootfs(row.id)
    except SandboxNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No active sandbox found",
        ) from exc
    except SandboxCapabilityUnsupportedError as exc:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=str(exc),
        ) from exc
    except SandboxConflictError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(exc),
        ) from exc
    except UnknownSandboxProviderError as exc:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=str(exc),
        ) from exc
    except SandboxError as exc:
        logger.warning(
            "reset-rootfs unavailable for workspace {}: {}",
            ctx.workspace_id,
            exc,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="sandbox unavailable; please retry",
        ) from exc

    return SandboxResetRootfsResponse(
        ok=True,
        user_sandbox_id=result.user_sandbox_id,
        sandbox_id=result.sandbox_id,
    )
