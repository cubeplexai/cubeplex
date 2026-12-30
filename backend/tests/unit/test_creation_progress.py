"""Generic creation guards using synthetic inputs and the actual Studio hook."""

import json
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest
from cubeloop.agent.types import AgentToolResult
from cubeloop.providers.base import (
    AssistantMessage,
    TextContent,
    ToolCall,
)

from cubeplex.middleware import sandbox
from cubeplex.services import creation_delivery as delivery
from cubeplex.services import creation_rejections as limits
from cubeplex.services import (
    creation_skill as skill,
)
from cubeplex.services import (
    creation_stage as stage,
)
from cubeplex.services import (
    creation_usage as usage,
)

from .test_creation_rejections import bind, fixture
from .test_sandbox import _make_sandbox


@pytest.mark.asyncio
@pytest.mark.parametrize("studio", [False, True])
@pytest.mark.parametrize("polled", [False, True])
@pytest.mark.parametrize("code", [0, None, 1, 2, 127])
async def test_exit_code_visible_only_in_studio(studio, polled, code):
    guest = _make_sandbox()
    if polled:
        guest.supports_background.return_value = True
        guest.start = AsyncMock(
            return_value=sandbox.ProcessHandle(command_id="", provider_ref="fake")
        )
        guest.poll = AsyncMock(
            return_value=sandbox.ProcessSnapshot(
                status="exited", exit_code=code, new_output="message"
            )
        )
        tool = sandbox._make_foreground_execute_tool(guest, studio_exit_codes=studio)
    else:
        guest.execute = AsyncMock(return_value=NS(output="message", exit_code=code))
        tool = sandbox._make_execute_tool(guest, studio_exit_codes=studio, auto_background=False)
    result = await tool.execute(
        "call",
        tool.parameters.model_validate({"description": "inspect", "command": "some-program"}),
    )
    assert result.details == (
        {"status": "exited", "exit_code": code} if studio else {"status": "exited"}
    )
    if code:
        assert f"[exit code: {code}]" in result.content[0].text


def generic(monkeypatch):
    row = fixture()
    bind(monkeypatch, row)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    g = skill.CreationSkillMiddleware(AsyncMock(return_value=[]))
    g.progress_scope = (row.id, row.root_run_id, row.generation)
    g.controller = stage.Controller(NS(run_id="root"), NS(), first=True)
    return row, g


def outcome(
    key,
    *,
    name="execute",
    command="cat /fake",
    code=1,
    text="cat: /fake: No such file or directory",
    status="exited",
    bad=False,
):
    call = ToolCall(
        id=str(key),
        name=name,
        arguments={"command": command} if name == "execute" else {"path": "generated"},
    )
    result = AgentToolResult(
        content=[TextContent(text=text)],
        details={"status": status, "exit_code": code},
        is_error=bad,
    )
    return NS(
        tool_call=call,
        args=call.arguments,
        assistant_message=AssistantMessage(content=[call], run_id="root"),
        result=result,
        is_error=bad,
    )


@pytest.mark.asyncio
async def test_repeat_suppresses_future_dispatch_not_usage(monkeypatch):
    row, g = generic(monkeypatch)
    scope = usage.Scope("conv", "root", "agent", "attempt")
    assert await usage._persist(
        scope, "start", call_id="call1", started_at="2026-12-26T00:00:00+00:00"
    )
    for i in [1, 1, 2, 3]:
        assert not limits.exhausted(row)
        result = await g.after_tool_call(outcome(i, command=f"cat /fake #{i}"))
        assert result and result.is_error
        row.data = json.loads(json.dumps(row.data))
    assert "fake" not in json.dumps(row.data)
    assert limits.limit_reason(row) == "execution_retry_exhausted"
    with pytest.raises(limits.DeliveryLimitReached):
        await usage.begin_call(scope)
    assert row.data["dispatch_count"] == 1
    assert await usage._persist(
        scope,
        "finish",
        call_id="call1",
        event_id="event",
        provider="p",
        model_id="m",
        input_tokens=100,
        output_tokens=20,
        cache_read_tokens=10,
        cache_write_tokens=0,
        result="success",
        ended_at="2026-12-26T00:00:01+00:00",
    )
    row.state = "failed"
    usage.seal_usage(row, expected_count=1, coverage_confirmed=True)
    assert usage.Ledger(row).snapshot()["complete"]
    row.generation += 1
    assert not limits.exhausted(row)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kwargs",
    [
        {"command": "grep -q pattern example", "text": ""},
        {"command": "rg missing", "text": ""},
        {"command": "test -e missing", "text": ""},
        {"command": "diff left right", "text": "No such file or directory"},
        {"code": 0},
        {"code": None},
        {"status": "running"},
        {"status": "killed"},
    ],
)
async def test_non_failure_no_change(monkeypatch, kwargs):
    row, g = generic(monkeypatch)
    for i in range(9):
        assert await g.after_tool_call(outcome(i, **kwargs)) is None
    assert row.revision == 1


@pytest.mark.asyncio
async def test_corrected_work_resets_without_replaying_old_failures(monkeypatch):
    row, g = generic(monkeypatch)
    for i in [1, 2]:
        await g.after_tool_call(outcome(i))
    await g.after_tool_call(outcome("write", name="write", code=0, text="created"))
    for i in [1, 2, 3, 4]:
        await g.after_tool_call(outcome(i))
    assert not limits.exhausted(row)
    await g.after_tool_call(outcome("write", name="write", code=0, text="created"))
    await g.after_tool_call(outcome(5))
    assert limits.exhausted(row)


@pytest.mark.asyncio
async def test_failure_total(monkeypatch):
    row, g = generic(monkeypatch)
    for i in range(limits.TOTAL):
        assert not limits.exhausted(row)
        await g.after_tool_call(
            outcome(i, code=2, text=f"cat: /fake-{i}: No such file or directory")
        )
    assert limits.exhausted(row)


@pytest.mark.asyncio
async def test_no_generic_fault_for_other_modes(monkeypatch):
    row, g = generic(monkeypatch)
    g.controller.binding = {"first": True}
    for i in range(6):
        await g.after_tool_call(outcome(i))
    g.controller = None
    for i in range(6):
        await g.after_tool_call(outcome(i))
    assert row.revision == 1


def readings(name="execute", command="cat file", repeated_id=False):
    from cubeloop.providers.base import ToolResultMessage

    messages = []
    for i in range(limits.TOTAL):
        ctx = outcome(0 if repeated_id else i, name=name, command=command, text="same", code=0)
        messages.extend(
            [
                ctx.assistant_message,
                ToolResultMessage(
                    tool_name=name,
                    tool_call_id=ctx.tool_call.id,
                    run_id="root",
                    content=ctx.result.content,
                    details=ctx.result.details,
                ),
            ]
        )
    return messages


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["execute", "read"])
async def test_repeated_read_stop_only_when_committed(monkeypatch, name):
    from cubeplex.services import creation_progress as p

    row, g = generic(monkeypatch)
    history = readings(name)
    actor = g.controller.actor
    await p.before_dispatch(actor, history[:-2], g.progress_scope)
    assert not limits.exhausted(row)
    with pytest.raises(limits.DeliveryLimitReached):
        await p.before_dispatch(actor, history, g.progress_scope)
    assert limits.limit_reason(row) == "execution_stalled"
    assert "same" not in json.dumps(row.data)
    assert "generated" not in json.dumps(row.data)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        "replayed",
        "output",
        "hitl",
        "changed",
        "pending",
        "truncated",
        "delivery",
        "side_effect",
        "other_run",
        "failed",
    ],
)
async def test_no_false_loop_stop(monkeypatch, change):
    from cubeloop.providers.base import UserMessage

    from cubeplex.services import creation_progress as p

    row, g = generic(monkeypatch)
    history = readings()
    if change == "replayed":
        history = readings(repeated_id=True)
    elif change == "output":
        history[1].content[0].text = "new"
    elif change == "hitl":
        history.append(UserMessage(content=[TextContent(text="OK")]))
    elif change == "changed":
        history[0].content[0].arguments["command"] = "cat other"
    elif change == "pending":
        history[-1].details["status"] = "running"
    elif change == "truncated":
        history[-1].content[0].text = "[truncated]"
    elif change == "delivery":
        row.data["delivery_candidate"] = {"id": "x"}
    elif change == "side_effect":
        history = readings(command="cat a > b")
    elif change == "other_run":
        history[1].run_id = "another"
    elif change == "failed":
        history[1].is_error = True
    await p.before_dispatch(g.controller.actor, history, g.progress_scope)
    assert not limits.exhausted(row) and row.revision == 1


@pytest.mark.asyncio
async def test_unrelated_targets_do_not_share_a_same_reason_budget(monkeypatch):
    row, g = generic(monkeypatch)
    for i in range(3):
        await g.after_tool_call(
            outcome(
                i, command=f"cat /target-{i}", text=f"cat: /target-{i}: No such file or directory"
            )
        )
    assert not limits.exhausted(row)
    assert len(set(row.data["execution_progress"]["failures"].values())) == 3


@pytest.mark.asyncio
async def test_parallel_duplicate_and_retry_clear(monkeypatch):
    import asyncio

    row, g = generic(monkeypatch)
    await asyncio.gather(*(g.after_tool_call(outcome(1)) for _ in range(8)))
    assert len(row.data["execution_progress"]["failures"]) == 1
    await g.after_tool_call(outcome(2))
    await g.after_tool_call(outcome(3, code=0, text="found"))
    assert row.data["execution_progress"]["failures"] == {}
    await g.after_tool_call(outcome(1))
    assert not limits.exhausted(row)


@pytest.mark.asyncio
async def test_exec_poll_output_includes_code_on_capable_main_driver():
    from unittest.mock import AsyncMock

    guest = _make_sandbox()
    guest.supports_background.return_value = True
    guest.start = AsyncMock(return_value=sandbox.ProcessHandle(command_id="", provider_ref="exec"))
    guest.poll = AsyncMock(
        return_value=sandbox.ProcessSnapshot(status="exited", exit_code=2, new_output="missing")
    )
    guest.upload = AsyncMock()
    tool = sandbox._make_execute_tool(guest, studio_exit_codes=True)
    result = await tool.execute(
        "tc", tool.parameters.model_validate({"command": "cat missing", "description": "check"})
    )
    assert result.details["exit_code"] == 2
    guest.poll.assert_awaited_once()


def test_execution_view_keeps_full_failures():
    from cubeloop.providers.base import ToolResultMessage

    from cubeplex.middleware.creation_view import studio_view

    results = [
        ToolResultMessage(
            run_id="root",
            tool_name="execute",
            tool_call_id=str(i),
            content=[TextContent(text=("line\n" * 1000) + "[exit code: 2]")],
            details={"status": "exited", "exit_code": 2},
        )
        for i in range(14)
    ]
    assert studio_view(results) == results


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reason", ["duplicate", "controlled", "generation", "cancel", "root", "closed"]
)
async def test_revalidate_under_lock(monkeypatch, reason):
    from cubeplex.services import creation_progress as p

    row, g = generic(monkeypatch)
    history = readings()
    if reason == "duplicate":
        row.data["execution_progress"] = {
            "scope": limits._scope(row),
            "seen": [limits.fingerprint("root", history[-1].tool_call_id)],
            "failures": {},
        }
    elif reason == "controlled":
        row.data["controlled_stage"] = {"first": True}
    elif reason == "generation":
        row.generation += 1
    elif reason == "root":
        row.root_run_id = "new"
    elif reason == "cancel":
        row.data["cancel"] = {"requested": True}
    else:
        row.state = "delivered"
    await p.before_dispatch(g.controller.actor, history, g.progress_scope)
    assert not limits.exhausted(row) and row.revision == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "diagnostic"),
    [
        ("cd directory-{i} && cat x", "cat: x: No such file or directory"),
        ("cat ./different-{i}/x", "cat: x: No such file or directory"),
        (
            "cd directory-{i} && python build.py",
            "FileNotFoundError: [Errno 2] No such file or directory: 'x'",
        ),
    ],
)
async def test_relative_failures_include_command_context(monkeypatch, command, diagnostic):
    row, g = generic(monkeypatch)
    for i in range(3):
        result = await g.after_tool_call(outcome(i, command=command.format(i=i), text=diagnostic))
        assert result and result.is_error
    assert not limits.exhausted(row)
    state = row.data["execution_progress"]
    assert len(set(state["failures"].values())) == 3
    assert "directory" not in json.dumps(state)
    for i in range(3, 5):
        await g.after_tool_call(outcome(i, command=command.format(i=2), text=diagnostic))
    assert limits.limit_reason(row) == "execution_retry_exhausted"
