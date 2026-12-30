"""Pinned revision preloads: synthetic packages and model messages only."""

import json
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest
from cubeloop.providers.base import ImageContent, TextContent, ToolResultMessage

from cubeplex.middleware.creation_view import RevisionModeMiddleware
from cubeplex.services import creation_skill as skill
from cubeplex.services import creation_stage as stage

from .test_creation_context import history, make, pins


def bound(color):
    docs = [
        skill.LoadSkillOutput(
            skill_name=f"fake-{i}", content="full-manual" * 900, version="1", loaded=True
        )
        for i in range(5)
    ]
    guard = skill.CreationSkillMiddleware(AsyncMock(return_value=docs))
    guard.controller = stage.Controller(NS(run_id="run"), NS(), first=False)
    guard.controller.binding = {"color": color}
    return docs, guard


@pytest.mark.asyncio
@pytest.mark.parametrize("color", [None, "#02F3BE", "#000000"])
async def test_provider_only_revision_guide(color):
    docs, guard = bound(color)
    before = [doc.model_dump_json() for doc in docs]
    tools = [
        NS(name=name)
        for name in (
            "execute",
            "view_images",
            "run_creation_stage",
            "save_artifact",
            "declare_creation_delivery",
        )
    ]
    source = history()
    source.append(
        ToolResultMessage(
            tool_name="run_creation_stage",
            tool_call_id="render",
            content=[
                TextContent(text='{"confirm":"0123456789abcdef1234"}'),
                ImageContent(source="YXNkZg==", media_type="image/jpeg"),
            ],
        )
    )
    initial = [m.model_dump_json() for m in source]
    for _ in range(2):
        ctx = NS(tools=tools)
        loaded = await guard.transform_context(source, ctx=ctx)
        results = [
            m for m in loaded if isinstance(m, ToolResultMessage) and m.tool_name == "load_skill"
        ]
        assert loaded[-1] is source[-1] and loaded[-1].model_dump_json() == initial[-1]
        assert len(results) == (1 if color else 5)
        if color:
            guide = skill.LoadSkillOutput.model_validate_json(results[0].content[0].text)
            assert guide.skill_name == docs[0].skill_name
            assert "full-manual" not in guide.content
            assert len(guide.content.encode()) < 1700
            assert len(results[0].content) == 1
            assert json.loads(guide.content.splitlines()[1]) == {"stage": "prepare", "color": color}
            for token in (
                "review",
                "confirm",
                "render",
                "finish",
                "原作",
                "手机",
                "save_artifact",
                "declare_creation_delivery",
                "relative_path",
                "artifact.id",
                "artifact.version",
            ):
                assert token in guide.content
            assert [t.name for t in ctx.tools] == [t.name for t in tools[1:]]
        else:
            assert [m.content[0].text for m in results] == before
            assert "Ordinary revision." in results[-1].content[-1].text
            assert "execute" in {t.name for t in ctx.tools}
    assert initial == [m.model_dump_json() for m in source]
    assert [doc.model_dump_json() for doc in docs] == before
    assert guard.load.await_count == 2
    guard.load.side_effect = skill.CreationSkillError("package changed")
    with pytest.raises(skill.CreationSkillError, match="package changed"):
        await guard.transform_context(source, ctx=ctx)


@pytest.mark.asyncio
async def test_revision_compaction_replay():
    _, guard = bound("#A10BC3")
    ctx = NS(tools=[], extra={})
    initial = history()
    for threshold in (300, 100000):
        preload = await guard.transform_context(initial, ctx=ctx)
        compactor = make("short", threshold)
        compactor._revising = True
        compressed = await compactor.transform_context(preload, ctx=ctx)
        view = await RevisionModeMiddleware().transform_context(compressed, ctx=ctx)
        assert len(pins(view)) == 1
        assert sum(m.metadata.get("synthetic_source") == "studio_creation_mode" for m in view) == 1
        loads = [m for m in view if isinstance(m, ToolResultMessage)]
        assert len(loads) == 1
        assert loads[0].tool_call_id == "creation_skill_0"
        assert view[view.index(loads[0]) - 1].content[0].id == loads[0].tool_call_id
        assert "#A10BC3" in loads[0].content[0].text
        assert not any("full-manual" in m.model_dump_json() for m in view)
        ctx.extra = json.loads(json.dumps(ctx.extra))


@pytest.mark.asyncio
async def test_invalid_color_cannot_supply_instructions():
    _, guard = bound("#abcdef\nother instruction")
    with pytest.raises(skill.CreationSkillError):
        await guard.transform_context(history(), ctx=NS(tools=[]))
