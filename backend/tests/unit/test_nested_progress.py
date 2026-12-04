"""Nested command steps: one row per step, published on the run stream."""

from __future__ import annotations

import json
from typing import Any

import pytest

from cubeplex.cache import RedisHandle
from cubeplex.services.context_bridge.nested_progress import (
    _MAX_STEPS,
    _MAX_TEXT,
    _NOTICE_GRACE_SECONDS,
    delete_nested_steps,
    load_nested_steps,
    record_nested_step,
    release_nested_steps,
    steps_key,
)
from cubeplex.streams.execution_adapter import EventProjectionError
from cubeplex.streams.run_events import RunClaimLost


class _Redis:
    def __init__(self, *, fail: set[str] | None = None) -> None:
        self.lists: dict[str, list[str]] = {}
        self.expires: dict[str, int] = {}
        self.deleted: list[str] = []
        self.fail = fail or set()

    async def rpush(self, key: str, value: str) -> int:
        if "rpush" in self.fail:
            raise RuntimeError("redis down")
        self.lists.setdefault(key, []).append(value)
        return len(self.lists[key])

    async def ltrim(self, key: str, start: int, end: int) -> None:
        if "ltrim" in self.fail:
            raise RuntimeError("redis down")
        values = self.lists.get(key, [])
        length = len(values)
        if start < 0:
            start = max(length + start, 0)
        if end < 0:
            end = length + end
        self.lists[key] = values[start : end + 1]

    async def expire(self, key: str, ttl: int) -> bool:
        if "expire" in self.fail:
            raise RuntimeError("redis down")
        self.expires[key] = ttl
        return True

    async def lrange(self, key: str, start: int, end: int) -> list[str | bytes]:
        if "lrange" in self.fail:
            raise RuntimeError("redis down")
        values = self.lists.get(key, [])
        if start < 0:
            start = max(len(values) + start, 0)
        if end < 0:
            end = len(values) + end
        return list(values[start : end + 1])

    async def delete(self, key: str) -> int:
        if "delete" in self.fail:
            raise RuntimeError("redis down")
        self.deleted.append(key)
        return 1 if self.lists.pop(key, None) is not None else 0

    async def eval(self, script: str, numkeys: int, *args: Any) -> int:
        """The one script ``_remember`` sends: replace one step, then trim."""
        del script
        if "eval" in self.fail:
            raise RuntimeError("redis down")
        if numkeys != 1:
            raise RuntimeError("unexpected key count")
        key, step_id, payload, max_steps, ttl = args
        current = await self.lrange(key, 0, -1)
        await self.delete(key)
        self.deleted.pop()
        kept: list[str] = []
        for raw in current:
            text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
            try:
                decoded = json.loads(text)
            except ValueError:
                decoded = None
            if isinstance(decoded, dict) and decoded.get("step_id") == step_id:
                continue
            kept.append(text)
        kept.append(payload)
        if len(kept) > int(max_steps):
            kept = kept[-int(max_steps) :]
        self.lists[key] = kept
        await self.expire(key, int(ttl))
        return len(kept)


def _handle(redis: _Redis | None = None) -> RedisHandle:
    return RedisHandle(client=redis or _Redis(), key_prefix="unit")  # type: ignore[arg-type]


async def test_record_keeps_the_step_and_publishes_it(monkeypatch: pytest.MonkeyPatch) -> None:
    published: list[dict[str, Any]] = []

    async def fake_append(*_args: Any, **kwargs: Any) -> str:
        published.append(kwargs["payload"])
        return "1-0"

    monkeypatch.setattr(
        "cubeplex.services.context_bridge.nested_progress.append_run_event", fake_append
    )
    redis = _Redis()
    await record_nested_step(
        _handle(redis),
        command_id="cmd-1",
        run_id="run-1",
        conversation_id="conv-1",
        parent_tool_call_id="tool-1",
        kind="llm",
        name="llm.generate",
        phase="end",
        step_id="step-1",
        summary={"text": "hello world"},
    )

    key = steps_key("unit", "cmd-1")
    stored = json.loads(redis.lists[key][0])
    assert stored["summary"] == '{"text":"hello world"}'
    assert stored["name"] == "llm.generate"
    assert redis.expires[key] > 0
    assert published[0]["type"] == "nested_tool_call"
    assert published[0]["data"]["parent_tool_call_id"] == "tool-1"
    assert published[0]["data"]["step_id"] == "step-1"


async def test_record_is_a_noop_without_a_parent_or_a_run() -> None:
    redis = _Redis()
    await record_nested_step(
        _handle(redis),
        command_id="",
        run_id="run-1",
        conversation_id="conv-1",
        parent_tool_call_id="tool-1",
        kind="tool",
        name="read",
        phase="start",
        step_id="step-1",
    )
    await record_nested_step(
        _handle(redis),
        command_id="cmd-1",
        run_id="",
        conversation_id="",
        parent_tool_call_id="tool-1",
        kind="tool",
        name="read",
        phase="start",
        step_id="step-1",
    )
    assert redis.lists
    assert redis.lists[steps_key("unit", "cmd-1")]


async def test_a_later_phase_replaces_the_same_step(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "cubeplex.services.context_bridge.nested_progress.append_run_event",
        _append_ok,
    )
    redis = _Redis()
    handle = _handle(redis)
    for phase, summary in (("start", "opened"), ("end", "closed")):
        await record_nested_step(
            handle,
            command_id="cmd-1",
            run_id="run-1",
            conversation_id="conv-1",
            parent_tool_call_id="tool-1",
            kind="tool",
            name="read",
            phase=phase,
            step_id="step-1",
            summary=summary,
        )
    stored = [json.loads(raw) for raw in redis.lists[steps_key("unit", "cmd-1")]]
    assert [(step["step_id"], step["phase"], step["summary"]) for step in stored] == [
        ("step-1", "end", "closed")
    ]


async def _append_ok(*_args: Any, **_kwargs: Any) -> str:
    return "1-0"


async def test_a_lost_claim_or_a_publish_error_keeps_the_step(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def lost(*_args: Any, **_kwargs: Any) -> str:
        raise RunClaimLost("moved on")

    monkeypatch.setattr("cubeplex.services.context_bridge.nested_progress.append_run_event", lost)
    redis = _Redis()
    await record_nested_step(
        _handle(redis),
        command_id="cmd-1",
        run_id="run-1",
        conversation_id="conv-1",
        parent_tool_call_id="tool-1",
        kind="llm",
        name="llm.generate",
        phase="start",
        step_id="step-1",
    )
    assert steps_key("unit", "cmd-1") in redis.lists

    async def boom(*_args: Any, **_kwargs: Any) -> str:
        raise EventProjectionError("too big")

    monkeypatch.setattr("cubeplex.services.context_bridge.nested_progress.append_run_event", boom)
    await record_nested_step(
        _handle(redis),
        command_id="cmd-1",
        run_id="run-1",
        conversation_id="conv-1",
        parent_tool_call_id="tool-1",
        kind="llm",
        name="llm.generate",
        phase="end",
        step_id="step-2",
    )
    assert len(redis.lists[steps_key("unit", "cmd-1")]) == 2


async def test_summaries_are_clipped_and_the_list_keeps_the_newest() -> None:
    redis = _Redis()
    handle = _handle(redis)
    long = "x" * (_MAX_TEXT + 20)
    for index in range(_MAX_STEPS + 3):
        await record_nested_step(
            handle,
            command_id="cmd-1",
            run_id="",
            conversation_id="",
            parent_tool_call_id="tool-1",
            kind="tool",
            name="read",
            phase="end",
            step_id=f"step-{index}",
            summary=long,
        )
    raw = redis.lists[steps_key("unit", "cmd-1")]
    assert len(raw) == _MAX_STEPS
    first = json.loads(raw[0])
    assert first["step_id"] == "step-3"
    assert first["summary"].endswith("…")
    assert len(first["summary"]) == _MAX_TEXT


async def test_load_skips_garbage_and_decodes_bytes() -> None:
    redis = _Redis()
    key = steps_key("unit", "cmd-1")
    redis.lists[key] = [
        json.dumps({"step_id": "ok"}),
        b'{"step_id": "bytes"}',  # type: ignore[list-item]
        "not-json",
        json.dumps(["nope"]),
        7,  # type: ignore[list-item]
    ]
    steps = await load_nested_steps(_handle(redis), "cmd-1")
    assert [step["step_id"] for step in steps] == ["ok", "bytes"]
    assert await load_nested_steps(_handle(redis), "") == []
    assert await load_nested_steps(_handle(_Redis(fail={"lrange"})), "cmd-1") == []


async def test_release_keeps_steps_until_the_notice_reads_them() -> None:
    """A handed-off command deletes its nonce before the notice is written."""
    redis = _Redis()
    handle = _handle(redis)
    await record_nested_step(
        handle,
        command_id="cmd-1",
        run_id="",
        conversation_id="",
        parent_tool_call_id="tool-1",
        kind="llm",
        name="llm.generate",
        phase="end",
        step_id="step-1",
        summary="drafted the reply",
    )

    await release_nested_steps(handle, "cmd-1")

    steps = await load_nested_steps(handle, "cmd-1")
    assert [step["step_id"] for step in steps] == ["step-1"]
    assert redis.expires[steps_key("unit", "cmd-1")] == _NOTICE_GRACE_SECONDS
    await release_nested_steps(handle, None)
    await release_nested_steps(_handle(_Redis(fail={"expire"})), "cmd-1")


async def test_store_and_delete_failures_do_not_raise() -> None:
    await record_nested_step(
        _handle(_Redis(fail={"rpush"})),
        command_id="cmd-1",
        run_id="",
        conversation_id="",
        parent_tool_call_id="tool-1",
        kind="tool",
        name="read",
        phase="start",
        step_id="step-1",
    )
    redis = _Redis(fail={"delete"})
    await delete_nested_steps(_handle(redis), "cmd-1")
    await delete_nested_steps(_handle(redis), None)
    await delete_nested_steps(_handle(_Redis()), "cmd-1")


def test_clip_uses_the_string_and_dumps_other_values() -> None:
    from cubeplex.services.context_bridge.nested_progress import _clip, _dump

    assert _clip("  one\ttwo  ") == "one two"
    assert _dump({"a": 1}) == '{"a":1}'
    assert "object" in _dump(object())
