"""Unit tests for SSE run_id propagation in conversation run streams."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from types import SimpleNamespace

import pytest
from fastapi.responses import StreamingResponse

from cubeplex.api.routes.v1 import conversations as conv_routes
from cubeplex.streams.run_events import RunEvent


async def _collect_sse_json(response: StreamingResponse) -> list[dict[str, object]]:
    events: list[dict[str, object]] = []
    async for chunk in response.body_iterator:
        text = chunk.decode("utf-8") if isinstance(chunk, bytes) else chunk
        for line in text.splitlines():
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    return events


def test_format_sse_event_stamps_run_id_when_provided() -> None:
    raw = conv_routes._format_sse_event(
        "1-0",
        {"type": "text_delta", "data": {"content": "hi"}},
        run_id="run-abc",
    )
    data_line = next(line for line in raw.splitlines() if line.startswith("data: "))
    payload = json.loads(data_line[6:])
    assert payload["event_id"] == "1-0"
    assert payload["run_id"] == "run-abc"
    assert payload["type"] == "text_delta"


def test_format_sse_event_preserves_existing_run_id_and_omits_when_none() -> None:
    raw_without = conv_routes._format_sse_event("0-1", {"type": "done", "data": {}})
    payload_without = json.loads(
        next(line for line in raw_without.splitlines() if line.startswith("data: "))[6:]
    )
    assert "run_id" not in payload_without

    raw_existing = conv_routes._format_sse_event(
        "1-0",
        {"type": "done", "run_id": "run-explicit", "data": {}},
        run_id="run-fallback",
    )
    payload_existing = json.loads(
        next(line for line in raw_existing.splitlines() if line.startswith("data: "))[6:]
    )
    assert payload_existing["run_id"] == "run-explicit"

    raw_null = conv_routes._format_sse_event(
        "1-1",
        {"type": "done", "run_id": None, "data": {}},
        run_id="run-fallback",
    )
    payload_null = json.loads(
        next(line for line in raw_null.splitlines() if line.startswith("data: "))[6:]
    )
    assert payload_null["run_id"] == "run-fallback"


@pytest.mark.asyncio
async def test_run_streaming_response_includes_run_id_on_replay_and_live_events(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    replay_events = [
        RunEvent(event_id="1-0", payload={"type": "text_delta", "data": {"content": "hello"}}),
    ]
    live_events = [
        RunEvent(event_id="2-0", payload={"type": "text_delta", "data": {"content": " world"}}),
        RunEvent(event_id="3-0", payload={"type": "done", "data": {}}),
    ]

    async def fake_latest(*_args: object, **_kwargs: object) -> str:
        return "1-0"

    async def fake_iter_chunked(*_args: object, **_kwargs: object) -> AsyncIterator[list[RunEvent]]:
        yield replay_events

    live_batches = [live_events]

    async def fake_read_after(*_args: object, **_kwargs: object) -> list[RunEvent]:
        return live_batches.pop(0) if live_batches else []

    monkeypatch.setattr(conv_routes, "get_latest_event_id", fake_latest)
    monkeypatch.setattr(conv_routes, "iter_run_events_chunked", fake_iter_chunked)
    monkeypatch.setattr(conv_routes, "read_run_events_after", fake_read_after)

    raw_request = SimpleNamespace(headers={})
    redis_handle = SimpleNamespace(client=object(), key_prefix="test")
    response = conv_routes._build_run_streaming_response(
        raw_request=raw_request,  # type: ignore[arg-type]
        conversation_id="conv-1",
        run_id="run-719b5052",
        redis_handle=redis_handle,  # type: ignore[arg-type]
    )

    emitted = await _collect_sse_json(response)
    assert [evt["type"] for evt in emitted] == ["text_delta", "text_delta", "done"]
    assert [evt.get("run_id") for evt in emitted] == [
        "run-719b5052",
        "run-719b5052",
        "run-719b5052",
    ]
