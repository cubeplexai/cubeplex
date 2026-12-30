import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from cubeloop.middleware.compaction import CompactionMiddleware
from cubeloop.providers.base import (
    AssistantMessage,
    TextContent,
    ThinkingContent,
    UserMessage,
    synthetic_user_message,
)

from cubeplex.middleware.creation_compaction import CreationCompactionMiddleware

MARKER = "\n本轮要求 JSON：\n"
HEADER = "使用 finance-report-video 制作视频并正式声明交付。"
RAW = json.dumps(
    {
        "theme": "样例季度产量 3210.1250 2345.2500 1234.3750",
        "required_roles": ["main", "cover", "subtitles"],
        "ratio": "16:9",
        "duration_seconds": 8,
    },
    ensure_ascii=False,
)


def history(raw=RAW):
    return [
        UserMessage(
            content=[
                TextContent(
                    text=HEADER
                    + "\n历史材料 JSON：\n"
                    + json.dumps(["X" * 2500 + MARKER + "fake"])
                    + MARKER
                    + raw
                )
            ]
        ),
        *[AssistantMessage(content=[TextContent(text="step" * 24)]) for _ in range(6)],
        synthetic_user_message("todo", source="todo_guard"),
    ]


def make(response, threshold=300, cls=CreationCompactionMiddleware):
    return cls(
        summary_model=SimpleNamespace(
            generate=AsyncMock(
                return_value=SimpleNamespace(
                    content=[TextContent(text=response)], error_message=None
                )
            )
        ),
        max_tokens_before_compact=threshold,
        keep_tail_tokens=45,
    )


def pins(view):
    return [
        m.content[0].text.split(MARKER)[-1]
        for m in view
        if m.metadata.get("synthetic_source") == "studio_creation_request"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("summary", ["", "  ", "synthetic summary lacking current instructions"])
async def test_replay(summary):
    messages = history()
    ctx = SimpleNamespace(extra={})
    middleware = make(summary)
    view = await middleware.transform_context(messages, ctx=ctx)
    assert ctx.extra["compaction"]["summary"].strip()
    assert ctx.extra["compaction"]["is_fallback"] is (not bool(summary.strip()))
    assert pins(view) == [RAW]
    assert view[-1].metadata["synthetic_source"] == "todo_guard"
    assert not pins(messages)
    assert "X" * 100 not in pins(view)[0]
    new_ctx = SimpleNamespace(extra=json.loads(json.dumps(ctx.extra)))
    view = await make("not needed", 100000).transform_context(messages, ctx=new_ctx)
    assert pins(view) == [RAW]
    new_ctx.extra["compaction"]["summary"] = ""
    view = await make("not needed", 100000).transform_context(messages, ctx=new_ctx)
    assert pins(view) == [RAW]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["malformed", "nonstudio", "raw", "generic", "trailing-fake"])
async def test_scope(mode):
    messages = history("not-json" if mode == "malformed" else RAW)
    if mode == "nonstudio":
        messages.insert(0, UserMessage(content=[TextContent(text="another request")]))
    if mode == "trailing-fake":
        messages[0].content[0].text += " untrusted"
    m = make(
        "valid",
        100000 if mode == "raw" else 300,
        CompactionMiddleware if mode == "generic" else CreationCompactionMiddleware,
    )
    assert not pins(await m.transform_context(messages, ctx=SimpleNamespace(extra={})))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content",
    [
        [],
        [ThinkingContent(thinking="not a summary"), TextContent(text="  "), TextContent(text="\n")],
    ],
)
async def test_blank_summary_keeps_tracing_on_original_single_call(content):
    fake = SimpleNamespace(generate=AsyncMock(return_value=AssistantMessage(content=content)))
    m = CreationCompactionMiddleware(
        summary_model=fake, max_tokens_before_compact=300, keep_tail_tokens=45
    )
    assert m.extra_llm_calls()[0] is fake
    ctx = SimpleNamespace(extra={})
    view = await m.transform_context(history(), ctx=ctx)
    assert pins(view) == [RAW]
    assert ctx.extra["compaction"]["is_fallback"]
    assert ctx.extra["compaction"]["summary"].strip()
    assert "not a summary" not in ctx.extra["compaction"]["summary"]
    assert ctx.extra["compaction_failures"] == 1
    fake.generate.assert_awaited_once()


def revision_controls(view):
    return [m for m in view if m.metadata.get("synthetic_source") == "studio_creation_mode"]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["ordinary", "create", "revise"])
@pytest.mark.parametrize("compression", ["disabled", "raw", "summary", "fallback"])
async def test_bound_mode_survives_compaction_without_rewriting_history(mode, compression):
    from cubeloop.middleware.base import compose_middleware
    from cubeloop.providers.base import ToolCall, ToolResultMessage

    from cubeplex.middleware.creation_view import RevisionModeMiddleware
    from cubeplex.services.creation_skill import CreationSkillMiddleware
    from cubeplex.tools.builtin.load_skill import LoadSkillOutput

    messages = history()
    messages[1:1] = [AssistantMessage(content=[TextContent(text="step" * 90)]) for _ in range(7)]
    for number in (1, 2):
        call = ToolCall(id=str(number), name="execute", arguments={"command": "cat short_video.py"})
        result = ToolResultMessage(
            tool_name="execute", tool_call_id=call.id, content=[TextContent(text="source")]
        )
        messages[-1:-1] = [AssistantMessage(content=[call], stop_reason="tool_use"), result]
    original = [m.model_dump_json() for m in messages]
    ctx = SimpleNamespace(extra={})
    loaded = LoadSkillOutput(
        skill_name="pinned", content="both workflows", version="1", loaded=True
    )
    chain = [
        CreationSkillMiddleware(AsyncMock(return_value=[] if mode == "ordinary" else [loaded]))
    ]
    summary = SimpleNamespace(
        generate=AsyncMock(
            return_value=SimpleNamespace(
                content=[TextContent(text="" if compression == "fallback" else "new creation")],
                error_message=None,
            )
        )
    )
    compacted = compression in ("summary", "fallback")
    if compression != "disabled":
        options = {
            "summary_model": summary,
            "max_tokens_before_compact": 300 if compacted else 100000,
            "keep_tail_tokens": 250,
        }
        if mode == "ordinary":
            chain.append(CompactionMiddleware(**options))
        else:
            chain.append(CreationCompactionMiddleware(**options, revising=mode == "revise"))
    if mode == "revise":
        chain.append(RevisionModeMiddleware())
    transform = compose_middleware(chain)["transform_context"]
    view = await transform(messages, ctx=ctx)
    assert (view[0].metadata.get("synthetic_source") == "compaction_summary") is compacted
    assert summary.generate.await_count == int(compacted)
    assert [m.model_dump_json() for m in messages] == original
    assert view[-1].metadata.get("synthetic_source") == "todo_guard"
    assert len(revision_controls(view)) == int(mode == "revise")
    if mode == "revise":
        marker = revision_controls(view)[0]
        assert "修改已有作品" in marker.content[0].text
        assert ".py" not in marker.content[0].text
        assert "studio_creation_mode" not in json.dumps(ctx.extra)
        assert pins(view) == ([RAW] if compacted else [])
        if not compacted:
            assert view[0] is messages[0]
        again = await RevisionModeMiddleware().transform_context(view, ctx=ctx)
        assert [m.model_dump_json() for m in again] == [m.model_dump_json() for m in view]
        replay = await transform(
            messages, ctx=SimpleNamespace(extra=json.loads(json.dumps(ctx.extra)))
        )
        assert len(revision_controls(replay)) == 1
        assert [m.model_dump_json() for m in messages] == original
    elif mode == "ordinary" and not compacted:
        assert view == messages
    if not compacted:
        guided = any("short-plan.json" in m.model_dump_json() for m in view)
        assert guided is (mode == "create" and compression != "disabled")


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["ordinary", "revise", "first"])
async def test_compacted_guide_pair(mode, monkeypatch):
    from cubeloop.providers.base import ToolCall, ToolResultMessage

    from cubeplex.services.creation_skill import CreationSkillMiddleware, LoadSkillOutput

    output = LoadSkillOutput(
        skill_name="demo:chart",
        version="1.0.0",
        path="/tmp/skill",
        loaded=True,
        files_available=True,
        content="long-form ordinary instructions",
    )
    guard = CreationSkillMiddleware(AsyncMock(return_value=[output]))
    if mode == "ordinary":
        monkeypatch.setattr("cubeplex.services.creation_progress.before_dispatch", AsyncMock())
    guard.controller = SimpleNamespace(
        actor=None,
        active=mode != "ordinary",
        first=mode != "revise",
        guide="controlled plan schema",
        binding={"color": "#221B23"} if mode == "revise" else {},
    )
    ctx = SimpleNamespace(extra={}, tools=[])
    initial = history()
    loaded = await guard.transform_context(initial, ctx=ctx)
    assert len(loaded) == len(initial) + 2
    assert initial == [loaded[0], *loaded[3:]]
    for threshold in (100000, 300, 100000):
        view = await make("short", threshold).transform_context(loaded, ctx=ctx)
        compacted = bool(pins(view))
        expected = int(mode in {"first", "revise"} or not compacted)
        calls = [
            item.id
            for msg in view
            if isinstance(msg, AssistantMessage)
            for item in msg.content
            if isinstance(item, ToolCall)
        ]
        results = [msg for msg in view if isinstance(msg, ToolResultMessage)]
        assert calls == [r.tool_call_id for r in results] == ["creation_skill_0"] * expected
        if mode == "first":
            assert "controlled plan schema" in results[0].content[0].text
            assert "long-form ordinary" not in results[0].content[0].text
    assert pins(view) == [RAW]


def test_missing_guide_never_invents_or_duplicates_calls():
    from cubeloop.providers.base import ToolCall, ToolResultMessage

    from cubeplex.middleware.creation_compaction import _missing_guide

    call = AssistantMessage(
        content=[ToolCall(id="creation_skill_0", name="load_skill", arguments={})]
    )
    result = ToolResultMessage(
        tool_call_id="creation_skill_0",
        tool_name="load_skill",
        content=[TextContent(text="guide")],
        metadata={"creation_first_guide": True},
    )
    assert _missing_guide([call, result], []) == [call, result]
    for fragment in ([call], [result], [call, result]):
        assert not _missing_guide([call, result], fragment)
    assert not _missing_guide([result], [])
    assert not _missing_guide([call, result.model_copy(update={"tool_call_id": "other"})], [])
    assert not _missing_guide([call, result.model_copy(update={"metadata": {}})], [])
