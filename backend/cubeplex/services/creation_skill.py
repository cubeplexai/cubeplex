"""Freeze workspace video skills at admission and load them before agent execution."""

from __future__ import annotations

import asyncio
import hashlib
import re
from collections.abc import Awaitable, Callable
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any

from cubeloop.agent.types import (
    AfterToolCallContext,
    AfterToolCallResult,
    AgentContext,
    AgentToolResult,
    BeforeToolCallContext,
    BeforeToolCallResult,
)
from cubeloop.middleware.base import Middleware, TurnAction
from cubeloop.providers.base import (
    AssistantMessage,
    Message,
    TextContent,
    ToolCall,
    ToolResultMessage,
    UserMessage,
)
from cubeloop.types import JsonObject

from cubeplex.models.organization import Organization
from cubeplex.models.workspace import Workspace
from cubeplex.objectstore import get_objectstore_client
from cubeplex.sandbox.base import Sandbox
from cubeplex.services import creation_voice
from cubeplex.skills.cache import SkillCache
from cubeplex.skills.content_hash import compute_skill_version_hash
from cubeplex.skills.frontmatter import InvalidFrontmatterError, parse_skill_md
from cubeplex.skills.sandbox_paths import sandbox_skill_dir
from cubeplex.skills.service import (
    MAX_TOTAL_BYTES,
    ResolvedSkill,
    SkillCatalogService,
    validate_skill_files,
)
from cubeplex.skills.storage_paths import global_skill_prefix, org_skill_prefix
from cubeplex.tools.builtin.load_skill import (
    LoadSkillInput,
    LoadSkillOutput,
    create_load_skill_tool,
)

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from cubeplex.models.creation import Creation
    from cubeplex.services.creation_stage import Controller
    from cubeplex.streams.run_manager import RunContext

MAIN = "finance-report-video"
DEPENDENCIES = ("hyperframes", "media-use", "hyperframes-cli", "edge-tts")
REQUIRED = (
    "references/environment.md",
    "scripts/gen_timeline.py",
    "scripts/scene_kit.py",
    "scripts/build_index.py",
    "scripts/verify_delivery.py",
)


class CreationSkillError(ValueError):
    """Creation must stop before the next model or tool operation."""


def resolve_skills(
    enabled: list[ResolvedSkill], *, org_id: str, org_slug: str
) -> list[ResolvedSkill]:
    selected = []
    for slug in (MAIN, *DEPENDENCIES):
        names = {f"{org_slug}:{slug}"}
        if slug != MAIN:
            names.add(slug)
        matches = [item for item in enabled if item.name in names]
        if len(matches) != 1:
            raise CreationSkillError(f"creation_skill_unavailable: {slug}")
        skill = matches[0]
        if not re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9._+-]*", skill.version):
            raise CreationSkillError(f"creation_skill_version_invalid: {slug}")
        prefix = (
            org_skill_prefix(org_id, slug, skill.version)
            if ":" in skill.name
            else global_skill_prefix(slug, skill.version)
        )
        if (
            skill.storage_prefix != prefix
            or skill.entry_file != "SKILL.md"
            or not skill.skill_version_id
            or not skill.content_hash
        ):
            raise CreationSkillError(f"creation_skill_invalid: {slug}")
        selected.append(skill)
    return selected


async def _resolve(org_id: str, workspace_id: str) -> list[ResolvedSkill]:
    from cubeplex.db.engine import async_session_maker

    async with async_session_maker() as session:
        return await resolve_in_session(session, org_id, workspace_id)


async def resolve_in_session(
    session: AsyncSession, org_id: str, workspace_id: str
) -> list[ResolvedSkill]:
    from cubeplex.config import config

    ws = await session.get(Workspace, workspace_id)
    if ws is None or ws.org_id != org_id or ws.archived_at or ws.deletion_pending_at:
        raise CreationSkillError("creation_skill_workspace_unavailable")
    org = await session.get(Organization, org_id)
    if org is None:
        raise CreationSkillError("creation_skill_org_unavailable")
    catalog = SkillCatalogService(
        session=session,
        cache=SkillCache(cache_root=Path(config.get("skills.cache_root", "skills_cache"))),
    )
    enabled = await catalog.list_enabled_for_workspace(workspace_id, org_id=org_id)
    return resolve_skills(enabled, org_id=org_id, org_slug=org.slug)


async def verify_package(skill: ResolvedSkill, files: dict[str, bytes]) -> None:
    slug = skill.name.split(":")[-1]
    required = ("SKILL.md", *REQUIRED) if slug == MAIN else ("SKILL.md",)
    if any(not files.get(path, b"").strip() for path in required):
        raise CreationSkillError(f"creation_skill_missing_file: {slug}")
    try:
        validate_skill_files(files)
        text = files["SKILL.md"].decode("utf-8")
        frontmatter = parse_skill_md(text, default_version=skill.version)
    except (ValueError, InvalidFrontmatterError) as exc:
        raise CreationSkillError(f"creation_skill_invalid_package: {slug}") from exc
    if (
        frontmatter.name != slug
        or frontmatter.version != skill.version
        or not re.split(r"(?m)^---\s*$", text, maxsplit=2)[-1].strip()
        or await compute_skill_version_hash(files) != skill.content_hash
    ):
        raise CreationSkillError(f"creation_skill_package_mismatch: {slug}")


def _require_package_path(skill: ResolvedSkill, key: str, rel: str) -> None:
    if (
        not key.startswith(skill.storage_prefix)
        or PurePosixPath(rel).as_posix() != rel
        or ".." in PurePosixPath(rel).parts
        or rel.startswith("/")
        or rel in {".", ".extracted"}
    ):
        raise CreationSkillError("creation_skill_invalid_path")


async def _verify_stored_package(skill: ResolvedSkill) -> None:
    # Admission must see the backing objects even when a previous run warmed the cache.
    store = get_objectstore_client()
    files = {}
    total = 0
    for key in await store.list_objects(skill.storage_prefix):
        rel = key.removeprefix(skill.storage_prefix)
        if not rel:
            continue
        _require_package_path(skill, key, rel)
        files[rel], _ = await store.download_file(key)
        total += len(files[rel])
        if total > MAX_TOTAL_BYTES:
            raise CreationSkillError("creation_skill_package_too_large")
    await verify_package(skill, files)


def receipt(skills: list[ResolvedSkill]) -> dict[str, Any]:
    def identity(skill: ResolvedSkill) -> dict[str, str]:
        return {
            "name": skill.name.split(":")[-1],
            "canonical_name": skill.name,
            "version": skill.version,
            "skill_id": skill.skill_id,
            "skill_version_id": skill.skill_version_id,
            "digest": skill.content_hash,
        }

    return {
        **identity(skills[0]),
        "dependencies": [identity(skill) for skill in skills[1:]],
        "files_verified": True,
        "loaded": False,
    }


def require_pin(pin: dict[str, Any], skills: list[ResolvedSkill]) -> None:
    expected = receipt(skills)
    if any(pin.get(key) != value for key, value in expected.items() if key != "loaded"):
        raise CreationSkillError("creation_skill_pin_mismatch")


async def pin_skill(row: Creation) -> dict[str, Any]:
    """Call outside the creation row lock. The caller persists the returned pin."""
    try:
        from cubeplex.services.creation_release import resolve

        skills = await resolve(row)
        # A frozen request opts into strict source and delivery checks. A
        # different package would silently disable them before the first run.
        if row.data.get("studio_request") and (
            not skills
            or not row.data.get("brief_skill_digest")
            or row.data.get("brief_skill_digest") != skills[0].content_hash
        ):
            raise CreationSkillError("creation_skill_pin_mismatch")
        for skill in skills:
            await _verify_stored_package(skill)
        pin = row.data.get("skill")
        if pin is not None:
            require_pin(pin, skills)
            return dict(pin)
        return receipt(skills)
    except CreationSkillError:
        raise
    except Exception as exc:
        raise CreationSkillError("creation_skill_unavailable") from exc


async def verify_loaded(
    skill: ResolvedSkill, files: dict[str, bytes], result: AgentToolResult, sandbox: Sandbox
) -> LoadSkillOutput:
    if (
        result.is_error
        or len(result.content) != 1
        or not isinstance(result.content[0], TextContent)
    ):
        raise CreationSkillError("creation_skill_load_failed")
    output = LoadSkillOutput.model_validate_json(result.content[0].text)
    root = sandbox_skill_dir(skill.name, skill.version)
    if (
        not output.loaded
        or not output.files_available
        or output.error
        or output.sync_error
        or output.execution_target != "cloud_sandbox"
        or output.path != root
        or output.skill_name != skill.name
        or output.version != skill.version
        or output.content
        != files["SKILL.md"].decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    ):
        raise CreationSkillError(f"creation_skill_load_mismatch: {skill.name}")
    expected = {f"{root}/{path}": data for path, data in files.items()}
    actual = await sandbox.download(list(expected))
    if len(actual) != len(expected) or dict(actual) != expected:
        raise CreationSkillError(f"creation_skill_sandbox_mismatch: {skill.name}")
    return output


async def runtime_versions(sandbox: Sandbox) -> dict[str, str]:
    result = await sandbox.execute(
        'python3 --version && node --version && v=$(ffmpeg -version) && echo "$v" | head -1 && ffprobe -version',
        timeout=15,
    )
    if result.exit_code != 0:
        raise CreationSkillError("creation_skill_runtime_unavailable")
    match = re.match(
        r"Python (\d+\.\d+\.\S+)\s+(v\d+\.\d+\.\S+)\s+ffmpeg version (\S+)[^\r\n]*\r?\nffprobe version (\S+)",
        result.output.strip(),
    )
    if not match:
        raise CreationSkillError("creation_skill_runtime_unknown")
    return {
        "provider": sandbox.provider_name,
        "python": match[1],
        "node": match[2],
        "ffmpeg": match[3],
        "ffprobe": match[4],
    }


async def recheck_files(sandbox: Sandbox, digests: dict[str, bytes]) -> None:
    if not digests:
        raise CreationSkillError("creation_skill_empty_manifest")
    downloaded = await sandbox.download(list(digests))
    if (
        len(downloaded) != len(digests)
        or {path: hashlib.sha256(data).digest() for path, data in downloaded} != digests
    ):
        raise CreationSkillError("creation_skill_sandbox_changed")


async def load_pinned(
    *,
    org_id: str,
    workspace_id: str,
    skills: list[ResolvedSkill],
    catalog: SkillCatalogService,
    sandbox: Sandbox,
    digests: dict[str, bytes] | None = None,
) -> list[LoadSkillOutput]:
    tool = create_load_skill_tool(
        catalog=catalog, workspace_id=workspace_id, org_id=org_id, sandbox=sandbox
    )
    outputs = []
    for skill in skills:
        files = dict(
            await catalog.list_files_for_sandbox_sync(
                skill.skill_version_id, storage_prefix=skill.storage_prefix
            )
        )
        await verify_package(skill, files)
        result = await tool.execute(skill.skill_version_id, LoadSkillInput(skill_name=skill.name))
        outputs.append(await verify_loaded(skill, files, result, sandbox))
        if digests is not None:
            root = sandbox_skill_dir(skill.name, skill.version)
            digests.update(
                {f"{root}/{path}": hashlib.sha256(data).digest() for path, data in files.items()}
            )
    return outputs


def _check_row(row: Creation, ctx: RunContext) -> dict[str, Any]:
    if (
        row.org_id != ctx.org_id
        or row.workspace_id != ctx.workspace_id
        or row.user_id != ctx.user_id
        or row.conversation_id != ctx.conversation_id
        or (ctx.execution is not None and row.generation != ctx.execution.execution_generation)
        or row.state not in {"running", "waiting_input"}
        or row.data.get("intent", {}).get("skill") != MAIN
    ):
        raise CreationSkillError("creation_skill_scope_invalid")
    from cubeplex.services.creation_rejections import require_open

    require_open(row)
    from cubeplex.services.creation_release import proof

    proof(row)
    pin = row.data.get("skill")
    if not isinstance(pin, dict):
        raise CreationSkillError("creation_skill_pin_missing")
    return pin


def loaded_receipt(saved: dict[str, Any], versions: dict[str, str]) -> dict[str, Any]:
    if saved.get("loaded") is True:
        if saved.get("runtime") != versions or saved.get("sandbox_verified") is not True:
            raise CreationSkillError("creation_skill_runtime_changed")
        return saved
    if saved.get("loaded") is not False or "runtime" in saved:
        raise CreationSkillError("creation_skill_invalid_receipt")
    return {**saved, "loaded": True, "sandbox_verified": True, "runtime": versions}


def creation_skill_for_run(
    ctx: RunContext, catalog: SkillCatalogService | None, sandbox: Sandbox | None
) -> CreationSkillMiddleware:
    """Bind the same guard to initial, background, and question-response agents."""
    outputs: list[LoadSkillOutput] = []
    ready = asyncio.Lock()
    ordinary = False
    frozen: list[ResolvedSkill] = []
    digests: dict[str, bytes] = {}

    async def guarded_load() -> list[LoadSkillOutput]:
        nonlocal ordinary
        if ordinary:
            return []
        from cubeplex.db.engine import async_session_maker
        from cubeplex.services.creation_store import by_conversation, patch

        # Defer lookup to execution. Agent construction is also used for cancellation.
        async with async_session_maker() as session:
            row = await by_conversation(session, ctx.conversation_id)
            if row is None:
                if outputs:
                    raise CreationSkillError("creation_skill_binding_lost")
                ordinary = True
                return []
            pin = _check_row(row, ctx)
            creation_id = row.id
            middleware.progress_scope = (row.id, row.root_run_id, row.generation)
            middleware.watching = bool((row.data.get("execution_progress") or {}).get("failures"))
        if (
            sandbox is None
            or catalog is None
            or sandbox.provider_name in {"desktop_bridge", "local"}
        ):
            raise CreationSkillError("creation_skill_cloud_sandbox_required")

        from cubeplex.services.creation_release import resolve

        skills = await resolve(row)
        require_pin(pin, skills)
        # Agent construction is per attempt, including background delivery and resume.
        # Parallel tools share the verified bytes only within that attempt.
        async with ready:
            if outputs:
                if receipt(frozen) != receipt(skills):
                    raise CreationSkillError("creation_skill_pin_mismatch")
                await recheck_files(sandbox, digests)
                return outputs
            try:
                verified = await load_pinned(
                    org_id=ctx.org_id,
                    workspace_id=ctx.workspace_id,
                    skills=skills,
                    catalog=catalog,
                    sandbox=sandbox,
                    digests=digests,
                )
                root = sandbox_skill_dir(skills[0].name, skills[0].version)
                if (
                    ctx.execution
                    and row.root_run_id
                    and row.data.get("studio_request")
                    and creation_voice.disabled(root, digests)
                ):
                    from cubeplex.services.creation_delivery import DeliveryActor

                    actor = DeliveryActor(
                        ctx.conversation_id,
                        ctx.org_id,
                        ctx.workspace_id,
                        ctx.user_id,
                        row.root_run_id,
                        ctx.execution.admission_id,
                        ctx.execution.start_token,
                    )
                    middleware.voice = creation_voice.VoiceGuard(
                        actor, ctx.execution.execution_generation, skills[0].content_hash, root
                    )
                versions = await runtime_versions(sandbox)
                if middleware.controller is not None:
                    await middleware.controller.bind(
                        sandbox_skill_dir(skills[0].name, skills[0].version), digests
                    )
            except CreationSkillError:
                raise
            except Exception as exc:
                raise CreationSkillError("creation_skill_load_failed") from exc

            # Only the final compare-and-write holds the creation lock.
            async with async_session_maker() as session:
                current = await by_conversation(session, ctx.conversation_id, lock=True)
                if current is None or current.id != creation_id:
                    raise CreationSkillError("creation_skill_binding_lost")
                from cubeplex.services.creation_execution_pin import validate

                saved = _check_row(current, ctx)
                await validate(session, current)
                require_pin(saved, skills)
                updated = loaded_receipt(saved, versions)
                if updated != saved:
                    patch(current, skill=updated)
                    await session.commit()
            frozen.extend(skills)
            outputs.extend(verified)
            return outputs

    async def load() -> list[LoadSkillOutput]:
        try:
            return await guarded_load()
        except CreationSkillError:
            if ctx.execution and not outputs and not ordinary:
                from cubeplex.db.engine import async_session_maker
                from cubeplex.services.creation_store import by_conversation, patch

                async with async_session_maker.begin() as session:
                    failed = await by_conversation(session, ctx.conversation_id, lock=True)
                    if (
                        failed
                        and failed.root_run_id
                        and not failed.data.get("dispatch_count")
                        and not failed.data.get("pre_model_failure")
                        and _check_row(failed, ctx).get("loaded") is False
                        and ctx.execution.attempt_id == ctx.execution.start_token
                    ):
                        patch(
                            failed,
                            pre_model_failure={
                                "admission": ctx.execution.admission_id,
                                "attempt": hashlib.sha256(
                                    ctx.execution.attempt_id.encode()
                                ).hexdigest(),
                                "root": failed.root_run_id,
                                "generation": failed.generation,
                            },
                        )
            raise

    middleware = CreationSkillMiddleware(load)
    return middleware


def _revision_guide(color: Any) -> str:
    # Use only the exact colour from the verified stage binding, never prompt text.
    if not isinstance(color, str) or not re.fullmatch(r"#[0-9A-F]{6}", color):
        raise CreationSkillError("creation_skill_invalid_stage_color")
    return (
        "仅修改已恢复原作的全部柱体填色。只用 run_creation_stage 依次调用，每次仅传列出的字段。第一步参数如下。\n"
        f'{{"stage":"prepare","color":"{color}"}}\n'
        "核查全部预览图，确认目标色、原文、数值精度、单位、来源、对齐及手机可读性，不能遮挡或越界。"
        "合格后仅传 stage=render 和 review，review 原样填 prepare 返回的 review。"
        "核查全部解码帧和封面，保留原作构图、标题、图例、坐标轴、字幕、动效、时长、音轨及清晰度。"
        "合格后仅传 stage=finish 和 review，review 原样填 render 返回的 confirm，勿传 confirm 字段。\n"
        "仅在 finish 成功后，按 paths 中的绝对路径逐个调用 save_artifact。"
        "为 main、cover 和非空 subtitles 各保存一次，path 与对应文件名匹配，name 用文件名，"
        "artifact_type 依次为 video、image、file。不要传旧编号。"
        "收到全部保存回执后只调用一次 declare_creation_delivery。files 各项只填 role、"
        "artifact_id（本次 artifact.id）、version（本次 artifact.version 整数）、relative_path（仅文件名）。"
        "只做未完成的步骤。缺图、审阅不通过、等待或报错时停止，不重试、不猜回执、不另建工程。"
    )


class CreationSkillMiddleware(Middleware):
    """Replay real load_skill results in model context, including after compaction."""

    def __init__(self, load: Callable[[], Awaitable[list[LoadSkillOutput]]]) -> None:
        self.load = load
        self.controller: Controller | None = None
        self.review_required = False
        self.voice: creation_voice.VoiceGuard | None = None
        self.watching = False
        self.progress_scope: tuple[str, str | None, int | None] | None = None

    async def transform_context(
        self, messages: list[Message], *, ctx: AgentContext, signal: asyncio.Event | None = None
    ) -> list[Message]:
        outputs = await self.load()
        if not outputs:
            return messages
        if (
            self.controller
            and not self.controller.active
            and self.progress_scope
            and not (signal and signal.is_set())
        ):
            from cubeplex.services import creation_progress

            await creation_progress.before_dispatch(
                self.controller.actor, messages, self.progress_scope
            )
        markers: JsonObject = {}
        if self.controller and self.controller.active:
            # Only the provider view changes. The load above verified the entire
            # pinned set; leave those outputs intact for subsequent checks.
            if self.controller.first:
                guide = self.controller.guide
                markers["creation_first_guide"] = True
            else:
                guide = _revision_guide(self.controller.binding.get("color"))
                markers["creation_revision_guide"] = True
            outputs = [outputs[0].model_copy(update={"content": guide})]
        if outputs and self.controller and self.review_required:
            guide = outputs[0].content + (
                "\nFirst resolve creative choices. Use quick_search only for missing facts if available. "
                "If instructed to review a plan, pass only plan to review_storyboard and omit plan "
                "from prepare. Otherwise submit the exact script to review_storyboard before any "
                "production tool, including prepare. "
                "For visual-only revisions, if the tool supports reuse, send scenes=[] without "
                "supplemental facts. The server restores the selected version's exact script. "
                "Wait for approval. On rejection stop. The server archives the script."
            )
            outputs = [outputs[0].model_copy(update={"content": guide}), *outputs[1:]]
        history: list[Message] = []
        for index, output in enumerate(outputs):
            call_id = f"creation_skill_{index}"
            history.extend(
                [
                    AssistantMessage(
                        content=[
                            ToolCall(
                                id=call_id,
                                name="load_skill",
                                arguments={"skill_name": output.skill_name},
                            )
                        ],
                        stop_reason="tool_use",
                    ),
                    ToolResultMessage(
                        tool_name="load_skill",
                        tool_call_id=call_id,
                        metadata=markers,
                        content=[TextContent(text=output.model_dump_json())],
                    ),
                ]
            )
        if self.controller and ctx.tools:
            # CubeLoop builds provider definitions from this context after transformation.
            # Do not mutate the agent registry or any other conversation's tools.
            ctx.tools = [tool for tool in ctx.tools if self.controller.visible(tool.name)]
        if (
            self.controller
            and self.controller.binding
            and not self.controller.first
            and not self.controller.active
        ):
            history[-1].content.append(
                TextContent(text="Ordinary revision. Do not use run_creation_stage.")
            )
        # Keep the system prompt and persisted checkpoint untouched.
        start = next((i + 1 for i, msg in enumerate(messages) if isinstance(msg, UserMessage)), 0)
        return [*messages[:start], *history, *messages[start:]]

    async def after_model_response(
        self, response: AssistantMessage, ctx: AgentContext, *, signal: asyncio.Event | None = None
    ) -> TurnAction | None:
        # Intercept a whole batch before CubeLoop can dispatch sibling tools or
        # publish a question. Return through the remaining usage hooks normally.
        if (
            self.voice
            and not (signal and signal.is_set())
            and not response.error_message
            and response.stop_reason in {"tool_use", "stop"}
        ):
            for call in response.content:
                if isinstance(call, ToolCall) and creation_voice.requires_new_voice(
                    self.voice.root, call
                ):
                    await self.voice.reject(call, "voice_unavailable")
                    return TurnAction(
                        decision="stop",
                        response=response.model_copy(update={"content": [], "stop_reason": "stop"}),
                    )
        # CubeLoop can reject invalid arguments before the before-tool hook.
        if not self.controller or not self.controller.active or (signal and signal.is_set()):
            return None
        from pydantic import ValidationError

        tools = {t.name: t.parameters for t in ctx.tools or []}
        for call in response.content:
            if isinstance(call, ToolCall):
                try:
                    tools[call.name].model_validate(call.arguments)
                except (KeyError, ValidationError):
                    await self.controller.fault(call.id, "invalid_tool_request")
        return None

    async def before_tool_call(
        self, ctx: BeforeToolCallContext, *, signal: asyncio.Event | None = None
    ) -> BeforeToolCallResult | None:
        # Respond can resume a paused tool before the next context transform.
        loaded = await self.load()
        if self.controller and self.review_required:
            if not await self.controller.available(ctx.tool_call.name):
                return BeforeToolCallResult(
                    block=True,
                    reason="Submit review_storyboard and wait for approval before production.",
                )
        if self.controller and self.controller.active:
            await self.controller.before(ctx.tool_call)
        if self.voice:
            call = ctx.tool_call
            if creation_voice.requires_new_voice(self.voice.root, call):
                await self.voice.reject(call, "voice_unavailable")
                return BeforeToolCallResult(block=True, reason="voice_unavailable")
            if call.name == "ask_user" and not creation_voice.creative(
                ctx.args if isinstance(ctx.args, dict) else ctx.args.model_dump()
            ):
                await self.voice.reject(call, "invalid_question")
                return BeforeToolCallResult(
                    block=True,
                    reason=(
                        "Ask only creative choices using the skill's supported keys. "
                        "Never offer uploads or ask users to fix technical issues. "
                        "For required new narration use the pinned voice-capability --required check."
                    ),
                )
        if loaded and ctx.tool_call.name == "load_skill":
            name = ctx.tool_call.arguments.get("skill_name")
            if name not in {s.skill_name for s in loaded}:
                raise CreationSkillError("creation_skill_not_pinned")
        return None

    async def after_tool_call(
        self, ctx: AfterToolCallContext, *, signal: asyncio.Event | None = None
    ) -> AfterToolCallResult | None:
        if (
            self.controller
            and not self.controller.active
            and self.progress_scope
            and ctx.tool_call.name != "load_skill"
            and not (signal and signal.is_set())
        ):
            from cubeplex.services import creation_progress

            self.watching, result = await creation_progress.after(
                self.controller.actor, ctx, self.watching, self.progress_scope
            )
            return result
        if (
            self.controller
            and self.controller.active
            and ctx.tool_call.name == "save_artifact"
            and (ctx.is_error or ctx.result.is_error)
        ):
            await self.controller.fault(ctx.tool_call.id, "save_failed")
        if ctx.tool_call.name != "load_skill":
            return None
        loaded = await self.load()
        if not loaded:
            return None
        expected = next(
            (s for s in loaded if s.skill_name == ctx.tool_call.arguments.get("skill_name")), None
        )
        content = ctx.result.content
        if (
            expected is None
            or ctx.is_error
            or ctx.result.is_error
            or len(content) != 1
            or not isinstance(content[0], TextContent)
            or LoadSkillOutput.model_validate_json(content[0].text) != expected
        ):
            raise CreationSkillError("creation_skill_reload_mismatch")
        return None
