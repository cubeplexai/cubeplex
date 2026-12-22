"""Load a skill's instructions into the conversation as a tool result."""

from __future__ import annotations

from typing import Any, Literal

from cubeloop.agent.types import AgentTool, AgentToolResult
from cubeloop.providers.base import TextContent
from loguru import logger
from pydantic import BaseModel, Field

from cubeplex.skills.sandbox_paths import safe_skill_name, sandbox_skill_dir
from cubeplex.skills.service import SkillCatalogService

ExecutionTarget = Literal["cloud_sandbox", "desktop_device", "none"]


class LoadSkillInput(BaseModel):
    skill_name: str = Field(
        description=(
            "Name of the skill to load. Use the canonical name from your"
            " 'Available skills' list (e.g. 'deep-research' or 'acme:my-skill')."
        )
    )


class LoadSkillOutput(BaseModel):
    skill_name: str
    content: str
    version: str
    loaded: bool
    # Absolute directory the skill's sibling files (scripts/, templates/,
    # references/) are mounted at in the current execution environment. Use
    # this path verbatim — do not construct it from the skill name yourself.
    # Empty when not loaded or when sibling files are unavailable locally.
    path: str = ""
    execution_target: ExecutionTarget = "cloud_sandbox"
    files_available: bool = False
    sync_error: str | None = None
    error: str | None = None

    def __str__(self) -> str:
        return self.model_dump_json()


def _resolve_execution_target(sandbox: Any | None) -> ExecutionTarget:
    if sandbox is None:
        return "none"
    if getattr(sandbox, "provider_name", None) == "desktop_bridge":
        return "desktop_device"
    return "cloud_sandbox"


def _is_user_abort_error(exc: Exception) -> bool:
    code = getattr(exc, "code", None)
    if code in {"USER_ABORTED", "KILL_SWITCH_ACTIVE"}:
        return True
    msg = str(exc)
    return msg.startswith("[USER_ABORTED]") or msg.startswith("[KILL_SWITCH_ACTIVE]")


def create_load_skill_tool(
    *,
    catalog: SkillCatalogService,
    workspace_id: str,
    org_id: str,
    sandbox: Any | None = None,
) -> AgentTool[LoadSkillInput]:
    """Build the cubeloop load_skill tool."""

    async def _execute(
        tool_call_id: str,
        args: LoadSkillInput,
        *,
        signal: object = None,
        on_update: object = None,
    ) -> AgentToolResult:
        del tool_call_id, signal, on_update
        target = _resolve_execution_target(sandbox)

        resolved = await catalog.find_enabled_by_name(
            workspace_id, org_id=org_id, name=args.skill_name
        )
        if resolved is None:
            text = LoadSkillOutput(
                skill_name=args.skill_name,
                content="",
                version="",
                loaded=False,
                execution_target=target,
                files_available=False,
                error=f"Skill '{args.skill_name}' is not enabled in this workspace",
            ).model_dump_json()
            return AgentToolResult(content=[TextContent(text=text)], is_error=True)

        try:
            content = await catalog.fetch_skill_md(resolved.skill_version_id)
        except Exception as e:  # noqa: BLE001
            text = LoadSkillOutput(
                skill_name=args.skill_name,
                content="",
                version=resolved.version,
                loaded=False,
                execution_target=target,
                files_available=False,
                error=f"Failed to fetch skill content: {e}",
            ).model_dump_json()
            return AgentToolResult(content=[TextContent(text=text)], is_error=True)

        skill_path = ""
        files_available = False
        sync_error: str | None = None
        if target == "cloud_sandbox":
            skill_path = sandbox_skill_dir(resolved.name, resolved.version)
            files_available = True
        elif target == "desktop_device" and sandbox is not None and hasattr(sandbox, "sync_skill"):
            try:
                skill_path = await sandbox.sync_skill(
                    workspace_id=workspace_id,
                    safe_name=safe_skill_name(resolved.name),
                    version=resolved.version,
                    content_hash=resolved.content_hash,
                    load_files=lambda: catalog.list_files_for_sandbox_sync(
                        resolved.skill_version_id,
                        storage_prefix=resolved.storage_prefix,
                    ),
                )
                files_available = bool(skill_path)
                if not files_available:
                    sync_error = "Skill catalog returned no files to sync"
            except Exception as exc:  # noqa: BLE001
                if _is_user_abort_error(exc):
                    text = LoadSkillOutput(
                        skill_name=args.skill_name,
                        content="",
                        version=resolved.version,
                        loaded=False,
                        execution_target=target,
                        files_available=False,
                        error=str(exc),
                    ).model_dump_json()
                    return AgentToolResult(content=[TextContent(text=text)], is_error=True)
                logger.warning(
                    "desktop skill sync failed for {} ({}): {}",
                    resolved.name,
                    resolved.version,
                    exc,
                )
                skill_path = ""
                files_available = False
                sync_error = str(exc)

        text = LoadSkillOutput(
            skill_name=args.skill_name,
            content=content,
            version=resolved.version,
            loaded=True,
            path=skill_path,
            execution_target=target,
            files_available=files_available,
            sync_error=sync_error,
            error=None,
        ).model_dump_json()
        return AgentToolResult(content=[TextContent(text=text)])

    return AgentTool(
        name="load_skill",
        description=(
            "Read a skill's instructions. Follow the SKILL.md content returned in "
            "this tool result for the current task. The result also includes its "
            "version and `path` — the exact directory in the current execution "
            "environment holding the skill's sibling files (scripts/, templates/, "
            "references/). Use that `path` verbatim to reference those files; do "
            "not build the path from the skill name. Skills are listed in your "
            "system prompt; pass the exact name."
        ),
        parameters=LoadSkillInput,
        execute=_execute,
    )
