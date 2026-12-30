"""ArtifactMiddleware.

Implements the cubeloop Middleware protocol with two hooks:

- ``tools``: exposes ``save_artifact`` and ``present_file`` as cubeloop tools
  so the graph factory can include them in the agent tool list.
- ``transform_system_prompt``: appends the static artifact instructions to the
  system prompt. Dynamic artifact state is available through agent tools so it
  does not invalidate the prompt-cache prefix.
"""

from __future__ import annotations

import asyncio
import json
import shlex
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from cubeloop.agent.types import AgentContext, AgentTool, AgentToolResult
from cubeloop.middleware.base import Middleware
from cubeloop.providers.base import TextContent
from cubeloop.types import StructuredValue
from loguru import logger
from pydantic import BaseModel, Field

from cubeplex.api.exceptions import APIException
from cubeplex.prompts.artifacts import ARTIFACT_PROMPT
from cubeplex.sandbox.base import Sandbox
from cubeplex.services.artifact_registration import register_artifact_from_sandbox
from cubeplex.services.presented_files import PresentedFilePathError, PresentedFileService

if TYPE_CHECKING:
    from cubeplex.services.creation_delivery import DeliveryActor


# ---------------------------------------------------------------------------
# Input schema for save_artifact
# ---------------------------------------------------------------------------


class _SaveArtifactArgs(BaseModel):
    name: str = Field(description="Human-readable artifact name")
    artifact_type: str = Field(
        description="Type of artifact: file, website, code, document, image, video, data, or skill"
    )
    path: str = Field(description="Absolute path in sandbox (file or directory)")
    entry_file: str | None = Field(
        default=None,
        description="For directories: the main file to open (e.g. 'index.html')",
    )
    description: str | None = Field(default=None, description="Brief description")
    artifact_id: str | None = Field(
        default=None,
        description="Existing artifact ID to update (omit for new artifact)",
    )


# ---------------------------------------------------------------------------
# Tool factory
# ---------------------------------------------------------------------------


def _make_save_artifact_tool(
    sandbox: Sandbox,
    conversation_id: str,
    org_id: str,
    workspace_id: str,
    actor: DeliveryActor | None = None,
) -> AgentTool[_SaveArtifactArgs]:
    """Build the save_artifact cubeloop.AgentTool backed by sandbox + DB."""

    async def _execute(
        tool_call_id: str,
        args: _SaveArtifactArgs,
        *,
        signal: asyncio.Event | None = None,
        on_update: Callable[[StructuredValue], None] | None = None,
    ) -> AgentToolResult:
        del signal, on_update

        # Validate path exists in sandbox before delegating to the helper.
        # The helper also checks this, but we catch FileNotFoundError here and
        # return is_error so the tool's external JSON contract is unchanged.
        result = await sandbox.execute(f"test -e {shlex.quote(args.path)}")
        if result.exit_code is not None and result.exit_code != 0:
            return AgentToolResult(
                content=[
                    TextContent(
                        text=json.dumps({"error": f"Path not found in sandbox: {args.path}"})
                    )
                ],
                is_error=True,
            )

        try:
            if actor is not None and not args.entry_file:
                from cubeplex.services.creation_delivery import preflight_save

                await preflight_save(actor, sandbox, args.path, tool_call_id)
            artifact = await register_artifact_from_sandbox(
                sandbox=sandbox,
                conversation_id=conversation_id,
                org_id=org_id,
                workspace_id=workspace_id,
                name=args.name,
                artifact_type=args.artifact_type,
                path=args.path,
                entry_file=args.entry_file,
                description=args.description,
                artifact_id=args.artifact_id,
            )
            if actor is not None and not args.entry_file:
                from cubeplex.services.creation_delivery import record_saved_file

                await record_saved_file(actor, artifact.id, artifact.version, artifact.path)
        except ValueError as exc:
            return AgentToolResult(
                content=[TextContent(text=json.dumps({"error": str(exc)}))],
                is_error=True,
            )

        # version == 1 → artifact was just created; > 1 → existing was updated.
        action = "created" if artifact.version == 1 else "updated"

        logger.info(
            "Artifact {}: id={}, name={}, type={}, version={}",
            action,
            artifact.id,
            artifact.name,
            artifact.artifact_type,
            artifact.version,
        )

        return AgentToolResult(
            content=[
                TextContent(text=json.dumps({"action": action, "artifact": artifact.to_dict()}))
            ]
        )

    return AgentTool(
        name="save_artifact",
        description=(
            "Register a file or directory created in the sandbox as an artifact "
            "so the user can preview and download it. "
            "This already shows an interactive card in chat with preview and download, "
            "so never call present_file for the same file. "
            "First create the files with the execute tool, then call this. "
            "For agent-authored skills, use artifact_type='skill', entry_file='SKILL.md', "
            "and ensure path points to a directory containing SKILL.md at the root. "
            "To only show a file in chat without gallery registration, use present_file."
        ),
        parameters=_SaveArtifactArgs,
        execute=_execute,
    )


class _PresentFileArgs(BaseModel):
    path: str = Field(description="Absolute path under /workspace to show the user")
    caption: str | None = Field(
        default=None,
        description="Optional short caption shown with the file (e.g. 'Login QR code')",
    )


def _make_present_file_tool(
    sandbox: Sandbox,
    conversation_id: str,
    org_id: str,
    workspace_id: str,
    run_id: str | None = None,
) -> AgentTool[_PresentFileArgs]:
    """Build the present_file cubeloop.AgentTool."""

    async def _execute(
        tool_call_id: str,
        args: _PresentFileArgs,
        *,
        signal: asyncio.Event | None = None,
        on_update: Callable[[StructuredValue], None] | None = None,
    ) -> AgentToolResult:
        del tool_call_id, signal, on_update

        from cubeplex.db.engine import async_session_maker
        from cubeplex.repositories.presented_file import PresentedFileRepository

        try:
            async with async_session_maker() as session:
                repo = PresentedFileRepository(session, org_id=org_id, workspace_id=workspace_id)
                service = PresentedFileService(repo=repo)
                presented = await service.present_from_sandbox(
                    sandbox,
                    conversation_id=conversation_id,
                    path=args.path,
                    caption=args.caption,
                    run_id=run_id,
                )
        except PresentedFilePathError as exc:
            return AgentToolResult(
                content=[TextContent(text=json.dumps({"error": str(exc)}))],
                is_error=True,
            )
        except APIException as exc:
            return AgentToolResult(
                content=[
                    TextContent(
                        text=json.dumps(
                            {
                                "error": exc.message,
                                "error_code": exc.error_code,
                                "details": exc.details,
                            }
                        )
                    )
                ],
                is_error=True,
            )
        except Exception as exc:
            logger.exception("present_file failed for {}", args.path)
            return AgentToolResult(
                content=[TextContent(text=json.dumps({"error": str(exc)}))],
                is_error=True,
            )

        logger.info(
            "Presented file: id={}, path={}, kind={}",
            presented.id,
            presented.source_path,
            presented.kind,
        )
        return AgentToolResult(
            content=[
                TextContent(
                    text=json.dumps({"action": "presented", "presented_file": presented.to_dict()})
                )
            ]
        )

    return AgentTool(
        name="present_file",
        description=(
            "Show a sandbox file to the user in the chat (inline image or downloadable "
            "file card). Use this for QR codes, screenshots, temporary exports — anything "
            "the user needs to see now. Does NOT add the file to the artifact gallery. "
            "Never embed /workspace paths as markdown images; call this tool instead. "
            "For durable deliverables the user should keep, use save_artifact. "
            "Never call this if you already called save_artifact for the same file."
        ),
        parameters=_PresentFileArgs,
        execute=_execute,
    )


# ---------------------------------------------------------------------------
# Middleware class
# ---------------------------------------------------------------------------


class ArtifactMiddleware(Middleware):
    """Registers save_artifact + present_file tools and injects artifact prompt.

    Usage::

        mw = ArtifactMiddleware(
            sandbox=sandbox,
            conversation_id=conversation_id,
            org_id=org_id,
            workspace_id=workspace_id,
        )
        # collect mw.tools and pass to Agent(tools=[...])
        # register mw with Agent(middleware=[mw]) for transform_context
    """

    def __init__(
        self,
        *,
        sandbox: Sandbox,
        conversation_id: str,
        org_id: str,
        workspace_id: str,
        run_id: str | None = None,
        actor: DeliveryActor | None = None,
    ) -> None:
        self.sandbox = sandbox
        self.conversation_id = conversation_id
        self.org_id = org_id
        self.workspace_id = workspace_id
        self.run_id = run_id

        self._save_artifact_tool: AgentTool[Any] = _make_save_artifact_tool(
            sandbox, conversation_id, org_id, workspace_id, actor
        )
        self._present_file_tool: AgentTool[Any] = _make_present_file_tool(
            sandbox, conversation_id, org_id, workspace_id, run_id
        )

    @property
    def tools(self) -> list[AgentTool[Any]]:
        """Return the cubeloop.AgentTool list for this middleware."""
        return [self._save_artifact_tool, self._present_file_tool]

    async def transform_system_prompt(
        self,
        system_prompt: str,
        *,
        ctx: AgentContext,
        signal: asyncio.Event | None = None,
    ) -> str:
        """Append the static artifact instructions to the system prompt."""
        del ctx, signal
        return system_prompt + "\n\n" + ARTIFACT_PROMPT
