"""Tracing and usage for the shared one-shot completion."""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any

import pytest

from cubeplex.services.llm_oneshot import run_oneshot_llm


class _Usage:
    def __init__(self) -> None:
        self.input_tokens = 3
        self.output_tokens = 5


class _Response:
    def __init__(self, text: str) -> None:
        from cubeloop.providers.base import TextContent

        self.content = [TextContent(text=text)]
        self.error_message = None
        self.usage = _Usage()
        self.provider_id = "openai"
        self.model_id = "answered"


class _Bound:
    def __init__(self) -> None:
        self.spec = SimpleNamespace(id="model-1", max_tokens=1024)
        self.calls: list[dict[str, Any]] = []

    async def generate(self, **kwargs: Any) -> _Response:
        self.calls.append(kwargs)
        return _Response("title")


class _Session:
    """Mirrors cubeloop's ``_OneShotSession.generate_message`` contract."""

    def __init__(self, bound: _Bound) -> None:
        self._bound = bound

    async def generate_message(
        self, *, system: str, messages: Any, max_output_tokens: int, options: Any
    ) -> _Response:
        return await self._bound.generate(
            system_prompt=system,
            messages=messages,
            max_output_tokens=max_output_tokens,
            options=options,
        )


class _Tracer:
    def __init__(self, bound: _Bound) -> None:
        self.bound = bound
        self.operations: list[str] = []
        self.open = False
        self.closed_before_return = False

    @asynccontextmanager
    async def oneshot(self, **kwargs: Any):
        self.operations.append(kwargs["operation"])
        self.open = True
        try:
            yield _Session(self.bound)
            self.closed_before_return = not self.open
        finally:
            self.open = False


@pytest.mark.asyncio
async def test_reasoning_off_still_traces_and_records_usage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bound = _Bound()
    tracer = _Tracer(bound)
    seen: list[Any] = []

    async def _on_usage(usage: Any) -> None:
        seen.append(usage)

    async def _load(session: Any, org_id: str, backend: Any) -> object:
        del session, org_id, backend
        return object()

    text = await run_oneshot_llm(
        session=None,  # type: ignore[arg-type]
        org_id="org",
        encryption_backend=None,  # type: ignore[arg-type]
        load_llm_snapshot=_load,
        resolve_preset=lambda snap, preset: object(),
        build_chain_model=lambda snap, resolved: bound,
        preset="title",
        system_prompt="",
        user_prompt="name this",
        max_output_tokens=32,
        operation="conversation_title",
        tracer=tracer,
        on_usage=_on_usage,
        reasoning_off=True,
    )
    assert text == "title"
    assert tracer.operations == ["conversation_title"]
    assert tracer.closed_before_return is False
    assert tracer.open is False
    assert bound.calls[0]["options"].reasoning.mode == "off"
    assert seen[0].input_tokens == 3
    assert seen[0].output_tokens == 5


@pytest.mark.asyncio
async def test_traced_generate_emits_usage_from_the_response() -> None:
    bound = _Bound()
    tracer = _Tracer(bound)
    seen: list[Any] = []

    async def _on_usage(usage: Any) -> None:
        seen.append(usage)

    async def _load(session: Any, org_id: str, backend: Any) -> object:
        del session, org_id, backend
        return object()

    text = await run_oneshot_llm(
        session=None,  # type: ignore[arg-type]
        org_id="org",
        encryption_backend=None,  # type: ignore[arg-type]
        load_llm_snapshot=_load,
        resolve_preset=lambda snap, preset: object(),
        build_chain_model=lambda snap, resolved: bound,
        preset=None,
        system_prompt="sys",
        user_prompt="hi",
        max_output_tokens=32,
        operation="artifact_chat",
        tracer=tracer,
        on_usage=_on_usage,
    )
    assert text == "title"
    assert tracer.closed_before_return is False
    assert seen[0].operation == "artifact_chat"
    assert seen[0].model_id == "answered"
    assert seen[0].provider_id == "openai"
    assert seen[0].input_tokens == 3
    assert seen[0].cache_read_tokens is None


@pytest.mark.asyncio
async def test_missing_spec_id_does_not_fail_usage_extraction() -> None:
    bound = _Bound()
    bound.spec = SimpleNamespace(max_tokens=1024)
    seen: list[Any] = []

    async def _on_usage(usage: Any) -> None:
        seen.append(usage)

    async def _load(session: Any, org_id: str, backend: Any) -> object:
        del session, org_id, backend
        return object()

    text = await run_oneshot_llm(
        session=None,  # type: ignore[arg-type]
        org_id="org",
        encryption_backend=None,  # type: ignore[arg-type]
        load_llm_snapshot=_load,
        resolve_preset=lambda snap, preset: object(),
        build_chain_model=lambda snap, resolved: bound,
        preset=None,
        system_prompt="sys",
        user_prompt="hi",
        max_output_tokens=32,
        operation="artifact_chat",
        tracer=None,
        on_usage=_on_usage,
    )
    assert text == "title"
    assert seen[0].model_id == "answered"
    assert seen[0].provider_id == "openai"


@pytest.mark.asyncio
async def test_traced_call_keeps_prompt_and_reply_on_the_root_span() -> None:
    """``cubepi trace ls`` reads input/output off the root span. The direct path
    must still put them there, or artifact chat traces show blank content."""
    from cubeloop.providers.base import AssistantMessage, TextContent
    from cubeloop.tracing import Tracer
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

    exporter = InMemorySpanExporter()
    tracer = Tracer(exporters=[exporter], record_content=True, atexit_flush=False)
    bound = _Bound()
    bound.provider = object()  # type: ignore[attr-defined]  # not a BaseProvider: no listeners

    async def _reply(**kwargs: Any) -> AssistantMessage:
        bound.calls.append(kwargs)
        return AssistantMessage(content=[TextContent(text="title")])

    bound.generate = _reply  # type: ignore[method-assign]

    async def _load(session: Any, org_id: str, backend: Any) -> object:
        del session, org_id, backend
        return object()

    try:
        text = await run_oneshot_llm(
            session=None,  # type: ignore[arg-type]
            org_id="org",
            encryption_backend=None,  # type: ignore[arg-type]
            load_llm_snapshot=_load,
            resolve_preset=lambda snap, preset: object(),
            build_chain_model=lambda snap, resolved: bound,
            preset=None,
            system_prompt="be brief",
            user_prompt="summarize the page",
            max_output_tokens=32,
            operation="artifact_chat",
            tracer=tracer,
        )
    finally:
        await tracer.shutdown()

    assert text == "title"
    (root,) = [s for s in exporter.get_finished_spans() if s.parent is None]
    attrs = dict(root.attributes or {})
    assert "be brief" in str(attrs["gen_ai.system_instructions"])
    assert "summarize the page" in str(attrs["gen_ai.input.messages"])
    assert "title" in str(attrs["gen_ai.output.messages"])
