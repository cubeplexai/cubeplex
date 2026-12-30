from cubeloop.providers.base import (
    TextContent,
    ToolResultMessage,
    UserMessage,
    synthetic_user_message,
)

from cubeplex.middleware.creation_view import studio_view


def msg(t="execute", bad=False):
    return ToolResultMessage(
        tool_call_id="a",
        tool_name=t,
        is_error=bad,
        content=[TextContent(text="abcdefghij\n" * 600)],
    )


def test_view():
    a = msg()
    tail = [msg("read") for _ in range(12)]
    v = [a, msg("load_skill"), msg("save_artifact"), msg(bad=True), *tail]
    old = [x.model_dump_json() for x in v]
    r = studio_view(v)
    assert r[1:] == v[1:] and "shortened" in r[0].content[0].text
    assert [x.model_dump_json() for x in v] == old
    assert r[0].tool_call_id == a.tool_call_id
    assert studio_view([a]) == [a]
    assert "Identical" in studio_view([a, *tail, a])[0].content[0].text
    assert (
        "Identical"
        not in studio_view([a, UserMessage(content=[TextContent(text="update")]), *tail, a])[0]
        .content[0]
        .text
    )


def test_control():
    s = synthetic_user_message("todo", source="todo_stale_reminder")
    u = UserMessage(content=[TextContent(text="todo")])
    assert studio_view([s, s, u, s]) == [s, u, s]
    a = msg()
    a.content.append(TextContent(text="more"))
    assert studio_view([a] + [u] * 15)[0] is a


def test_hyperframes_help_only_trims_terminal_padding():
    desc = "USAGE hyperframes check [OPTIONS] [DIR]\n"
    # Preserve semantic spaces, including indentation and line breaks.
    padded = desc + ("   --report    match exact values" + " " * 80 + "\n") * 8
    message = msg()
    message.content[0].text = padded
    saved = message.model_dump_json()
    cleaned = studio_view([message])[0]
    assert cleaned.content[0].text == desc + "   --report    match exact values\n" * 8
    assert cleaned.tool_call_id == message.tool_call_id
    assert message.model_dump_json() == saved
    for other in [msg("read"), msg(bad=True)]:
        other.content[0].text = padded
        assert studio_view([other])[0] is other
    message.content[0].text = padded.replace("hyperframes", "other")
    assert studio_view([message])[0] is message


def test_repeated_skill_reads_get_one_local_reminder_without_mutating_the_log():
    from cubeloop.providers.base import AssistantMessage, ToolCall

    def pair(i, cmd="sed -n '1,60p' short_video.py"):
        call = ToolCall(id=str(i), name="execute", arguments={"command": cmd})
        result = ToolResultMessage(
            tool_name="execute", tool_call_id=str(i), content=[TextContent(text="source")]
        )
        return [AssistantMessage(content=[call], stop_reason="tool_use"), result]

    a, b, c = pair(1), pair(2), pair(3)
    original = a + b + c
    result = studio_view(original)
    assert len(result) == len(original)
    assert "short-plan.json" in result[3].content[0].text
    assert result[3].tool_call_id == "2"
    assert result[:2] == a and result[4:] == c
    assert original[3].content[0].text == "source"
    for v in (
        a + [UserMessage(content=[TextContent(text="stop")])] + b,
        a + pair(2, "python short_video.py prepare short-plan.json"),
        a + pair(2, "cat chart.csv"),
    ):
        assert studio_view(v) == v
    b[1].is_error = True
    assert studio_view(a + b) == a + b
