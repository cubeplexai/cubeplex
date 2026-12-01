"""One-shot model calls. No tools, no follow-up turn, no retries."""

from __future__ import annotations

from typing import Any

from cubeplex_context._client import post


def generate(prompt: str, *, system: str | None = None, max_tokens: int | None = None) -> Any:
    arguments: dict[str, Any] = {"prompt": prompt}
    if system is not None:
        arguments["system"] = system
    if max_tokens is not None:
        arguments["max_tokens"] = max_tokens
    return post("llm_generate", arguments=arguments)


def classify(text: str, labels: list[str]) -> Any:
    return post("llm_classify", arguments={"text": text, "labels": labels})
