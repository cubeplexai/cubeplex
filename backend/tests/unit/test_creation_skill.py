"""A cloud path alone cannot establish that a creation can run its skill."""

from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from cubeloop.agent.types import AfterToolCallContext, AgentContext, BeforeToolCallContext
from cubeloop.middleware.base import compose_middleware
from cubeloop.providers.base import (
    AssistantMessage,
    TextContent,
    ToolCall,
    ToolResultMessage,
    UserMessage,
)

from cubeplex.sandbox.base import ExecuteResult
from cubeplex.services import creation_skill
from cubeplex.skills.content_hash import compute_skill_version_hash
from cubeplex.skills.sandbox_paths import sandbox_skill_dir
from cubeplex.skills.service import ResolvedSkill, SkillCatalogService
from cubeplex.tools.builtin.load_skill import (
    LoadSkillInput,
    LoadSkillOutput,
    create_load_skill_tool,
)

MAIN = "finance-report-video"
NAMES = [MAIN, "hyperframes", "media-use", "hyperframes-cli", "edge-tts"]


def package(slug: str) -> dict[str, bytes]:
    files = {
        "SKILL.md": (
            f"---\nname: {slug}\ndescription: Synthetic\nversion: 2.3.4\n---\nRead this."
        ).encode()
    }
    if slug == MAIN:
        files["references/environment.md"] = b"Environment"
        for script in ("gen_timeline", "scene_kit", "build_index", "verify_delivery"):
            files[f"scripts/{script}.py"] = b"print(1)"
    return files


async def resolve(slug: str) -> ResolvedSkill:
    return ResolvedSkill(
        skill_id=slug,
        skill_version_id=f"{slug}-version",
        name=f"acme:{slug}",
        description="Synthetic",
        version="2.3.4",
        storage_prefix=f"skills/org/{slug}/2.3.4/",
        entry_file="SKILL.md",
        content_hash=await compute_skill_version_hash(package(slug)),
    )


class Cloud:
    provider_name = "cloud"

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}

    async def download(self, paths: list[str]) -> list[tuple[str, bytes]]:
        return [(path, self.files[path]) for path in paths if path in self.files]


async def test_cloud_load_cannot_claim_verified_creation_from_path_alone() -> None:
    skill = await resolve(MAIN)
    catalog = AsyncMock(spec=SkillCatalogService)
    catalog.find_enabled_by_name.return_value = skill
    catalog.fetch_skill_md.return_value = package(MAIN)["SKILL.md"].decode()
    sandbox = Cloud()
    tool = create_load_skill_tool(catalog=catalog, workspace_id="ws", org_id="org", sandbox=sandbox)
    result = await tool.execute("load", LoadSkillInput(skill_name=skill.name))
    output = LoadSkillOutput.model_validate_json(result.content[0].text)
    assert output.loaded and output.files_available
    with pytest.raises(creation_skill.CreationSkillError):
        await creation_skill.verify_loaded(skill, package(MAIN), result, sandbox)
    root = sandbox_skill_dir(skill.name, skill.version)
    sandbox.files = {f"{root}/{path}": data for path, data in package(MAIN).items()}
    assert await creation_skill.verify_loaded(skill, package(MAIN), result, sandbox) == output
    sandbox.files[f"{root}/scripts/scene_kit.py"] = b"changed"
    with pytest.raises(creation_skill.CreationSkillError):
        await creation_skill.verify_loaded(skill, package(MAIN), result, sandbox)


@pytest.mark.parametrize(
    "missing", ["SKILL.md", "scripts/verify_delivery.py", "references/environment.md"]
)
async def test_incomplete_package_even_with_matching_digest(missing: str) -> None:
    files = package(MAIN)
    del files[missing]
    skill = replace(await resolve(MAIN), content_hash=await compute_skill_version_hash(files))
    with pytest.raises(creation_skill.CreationSkillError):
        await creation_skill.verify_package(skill, files)


async def test_workspace_resolution_and_replay() -> None:
    enabled = [await resolve(name) for name in NAMES]
    selected = creation_skill.resolve_skills(enabled, org_id="org", org_slug="acme")
    pin = creation_skill.receipt(selected)
    assert pin["name"] == MAIN and pin["version"] == "2.3.4"
    assert pin["digest"] == enabled[0].content_hash
    assert pin["loaded"] is False
    assert {item["name"] for item in pin["dependencies"]} == set(NAMES[1:])
    for invalid in (enabled[1:], enabled[:-1], enabled + [enabled[0]]):
        with pytest.raises(creation_skill.CreationSkillError):
            creation_skill.resolve_skills(invalid, org_id="org", org_slug="acme")
    with pytest.raises(creation_skill.CreationSkillError):
        creation_skill.resolve_skills(enabled, org_id="org", org_slug="other")
    for changed in (
        replace(enabled[-1], version="2.3.5"),
        replace(enabled[-1], skill_version_id="new"),
        replace(enabled[-1], content_hash="changed"),
    ):
        with pytest.raises(creation_skill.CreationSkillError):
            creation_skill.require_pin(pin, [*selected[:-1], changed])


async def test_preload_is_present_on_every_request_after_compaction() -> None:
    outputs = [
        LoadSkillOutput(
            skill_name=f"acme:{name}",
            version="2.3.4",
            path=f"/skills/{name}",
            loaded=True,
            files_available=True,
            content=package(name)["SKILL.md"].decode(),
        )
        for name in NAMES
    ]
    load = AsyncMock(return_value=outputs)
    middleware = creation_skill.CreationSkillMiddleware(load)
    user = UserMessage(content=[TextContent(text="Make a video")])
    ctx = AgentContext(system_prompt="stable", messages=[user])
    for _ in range(2):
        messages = await middleware.transform_context([user], ctx=ctx)
        results = [msg for msg in messages if isinstance(msg, ToolResultMessage)]
        assert [LoadSkillOutput.model_validate_json(m.content[0].text) for m in results] == outputs
        assert ctx.messages == [user]
    load.side_effect = creation_skill.CreationSkillError("disabled")
    with pytest.raises(creation_skill.CreationSkillError):
        await middleware.transform_context([user], ctx=ctx)


async def test_resume_checks_before_first_tool_even_without_model() -> None:
    call = ToolCall(id="resume-1", name="execute", arguments={"command": "render"})
    ctx = BeforeToolCallContext(
        assistant_message=AssistantMessage(content=[call]),
        tool_call=call,
        args=call.arguments,
        context=AgentContext(system_prompt="", messages=[]),
    )
    middleware = creation_skill.CreationSkillMiddleware(
        AsyncMock(side_effect=creation_skill.CreationSkillError("pin changed"))
    )
    with pytest.raises(creation_skill.CreationSkillError):
        await middleware.before_tool_call(ctx)


async def test_admission_reads_actual_objects_and_rejects_same_version_drift() -> None:
    skills = [await resolve(name) for name in NAMES]
    row = SimpleNamespace(org_id="org", workspace_id="ws", data={})
    objects = {
        skill.storage_prefix + rel: data
        for skill, name in zip(skills, NAMES, strict=True)
        for rel, data in package(name).items()
    }

    async def keys(prefix: str) -> list[str]:
        return [key for key in objects if key.startswith(prefix)]

    async def download(key: str) -> tuple[bytes, str]:
        return objects[key], "application/octet-stream"

    with (
        patch.object(creation_skill, "_resolve", return_value=skills),
        patch.object(creation_skill, "get_objectstore_client") as client,
    ):
        client.return_value.list_objects = keys
        client.return_value.download_file = download
        row.data["skill"] = await creation_skill.pin_skill(row)
        assert row.data["skill"]["files_verified"]
        objects[skills[0].storage_prefix + "scripts/gen_timeline.py"] = b"modified"
        with pytest.raises(creation_skill.CreationSkillError, match="package_mismatch"):
            await creation_skill.pin_skill(row)


async def test_runtime_versions_require_real_probe_success_and_complete_output() -> None:
    sandbox = AsyncMock()
    versions = "Python 3.12.1\nv22.0.0\nffmpeg version 7.1 Copyright build\nffprobe version 7.1\n"
    sandbox.execute.return_value = ExecuteResult(output=versions, exit_code=0)
    assert (await creation_skill.runtime_versions(sandbox))["node"] == "v22.0.0"
    for result in (
        ExecuteResult(output=versions, exit_code=1),
        ExecuteResult("ok", 0),
        ExecuteResult(versions.replace("ffprobe", "ffmpeg"), 0),
    ):
        sandbox.execute.return_value = result
        with pytest.raises(creation_skill.CreationSkillError):
            await creation_skill.runtime_versions(sandbox)


async def test_all_packages_actually_loaded_and_reload_cannot_substitute_content() -> None:
    skills = [await resolve(name) for name in NAMES]
    catalog = AsyncMock(spec=SkillCatalogService)
    by_name = {s.name: s for s in skills}
    by_version = {s.skill_version_id: package(slug) for s, slug in zip(skills, NAMES, strict=True)}
    cloud = Cloud()
    for skill in skills:
        root = sandbox_skill_dir(skill.name, skill.version)
        for path, data in by_version[skill.skill_version_id].items():
            cloud.files[f"{root}/{path}"] = data

    catalog.find_enabled_by_name.side_effect = lambda ws, *, name, org_id: by_name.get(name)
    catalog.fetch_skill_md.side_effect = lambda vid: by_version[vid]["SKILL.md"].decode()
    catalog.list_files_for_sandbox_sync.side_effect = lambda vid, *, storage_prefix: list(
        by_version[vid].items()
    )
    digests: dict[str, bytes] = {}
    outputs = await creation_skill.load_pinned(
        digests=digests,
        org_id="org",
        workspace_id="ws",
        skills=skills,
        catalog=catalog,
        sandbox=cloud,
    )
    assert [item.skill_name for item in outputs] == list(by_name)
    await creation_skill.recheck_files(cloud, digests)
    script = next(path for path in digests if path.endswith("gen_timeline.py"))
    original = cloud.files.pop(script)
    with pytest.raises(creation_skill.CreationSkillError):
        await creation_skill.recheck_files(cloud, digests)
    cloud.files[script] = b"changed"
    with pytest.raises(creation_skill.CreationSkillError):
        await creation_skill.recheck_files(cloud, digests)
    cloud.files[script] = original
    middleware = creation_skill.CreationSkillMiddleware(AsyncMock(return_value=outputs))
    hooks = compose_middleware([middleware])
    call = ToolCall(id="reload", name="load_skill", arguments={"skill_name": skills[0].name})
    ctx = AgentContext(system_prompt="", messages=[])
    assistant = AssistantMessage(content=[call])
    before = BeforeToolCallContext(assistant, call, call.arguments, ctx)
    await hooks["before_tool_call"](before)
    tool = create_load_skill_tool(catalog=catalog, workspace_id="ws", org_id="org", sandbox=cloud)
    for tampered in (False, True):
        if tampered:
            catalog.fetch_skill_md.side_effect = None
            catalog.fetch_skill_md.return_value = "substituted"
        result = await tool.execute("reload", LoadSkillInput(skill_name=skills[0].name))
        after = AfterToolCallContext(assistant, call, call.arguments, result, False, ctx)
        if tampered:
            with pytest.raises(creation_skill.CreationSkillError):
                await hooks["after_tool_call"](after)
        else:
            await hooks["after_tool_call"](after)
    call.arguments["skill_name"] = "other:finance-report-video"
    with pytest.raises(creation_skill.CreationSkillError):
        await hooks["before_tool_call"](before)


async def test_ordinary_history_passes_through() -> None:
    middleware = creation_skill.CreationSkillMiddleware(AsyncMock(return_value=[]))
    user = UserMessage(content=[TextContent(text="Hi")])
    ctx = AgentContext(system_prompt="stable", messages=[user])
    assert await middleware.transform_context(ctx.messages, ctx=ctx) is ctx.messages


async def test_resume_refuses_another_actor_or_generation_and_an_incomplete_runtime() -> None:
    fields = {"org_id": "org", "workspace_id": "ws", "user_id": "user", "conversation_id": "conv"}
    ctx = SimpleNamespace(**fields, execution=SimpleNamespace(execution_generation=7))
    row = SimpleNamespace(
        **fields,
        generation=7,
        state="waiting_input",
        data={"intent": {"skill": MAIN}, "skill": {"loaded": False}},
    )
    assert creation_skill._check_row(row, ctx) is row.data["skill"]
    for key, value in (
        ("org_id", "wrong"),
        ("workspace_id", "wrong"),
        ("user_id", "wrong"),
        ("conversation_id", "wrong"),
        ("state", "stopping"),
        ("generation", 8),
    ):
        changed = SimpleNamespace(**{**vars(row), key: value})
        with pytest.raises(creation_skill.CreationSkillError):
            creation_skill._check_row(changed, ctx)
    pinned = creation_skill.receipt([await resolve(name) for name in NAMES])
    versions = {"python": "3.12.1", "provider": "cubepod", "node": "v22.0.0", "ffmpeg": "7.1"}
    loaded = creation_skill.loaded_receipt(pinned, versions)
    assert loaded["loaded"] and loaded["sandbox_verified"] and not pinned["loaded"]
    assert creation_skill.loaded_receipt(loaded, versions) == loaded
    with pytest.raises(creation_skill.CreationSkillError):
        creation_skill.loaded_receipt(loaded, {**versions, "python": "3.12.2"})
    with pytest.raises(creation_skill.CreationSkillError):
        creation_skill.loaded_receipt({**loaded, "sandbox_verified": False}, versions)


@pytest.mark.parametrize("already_pinned", [False, True])
async def test_frozen_request_never_pins_another_skill(already_pinned: bool) -> None:
    skills = [await resolve(name) for name in NAMES]
    row = SimpleNamespace(
        org_id="org",
        workspace_id="ws",
        data={"studio_request": "exact requirements", "brief_skill_digest": "different"},
    )
    if already_pinned:
        row.data["skill"] = creation_skill.receipt(skills)
    with (
        patch.object(creation_skill, "_resolve", return_value=skills),
        patch.object(creation_skill, "_verify_stored_package") as read,
    ):
        with pytest.raises(creation_skill.CreationSkillError, match="creation_skill_pin_mismatch"):
            await creation_skill.pin_skill(row)
        read.assert_not_called()
        row.data["brief_skill_digest"] = skills[0].content_hash
        assert (await creation_skill.pin_skill(row))["digest"] == skills[0].content_hash
        assert read.await_count == len(skills)
