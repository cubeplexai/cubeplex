"""Discover and call the tools a sandbox script is allowed to reach."""

from __future__ import annotations

from typing import Any

from cubeplex_context._client import post


def list_tools() -> list[dict[str, str]]:
    """Names and descriptions. The list is the whitelist, not the whole catalog."""
    result = post("tool_list")
    return result if isinstance(result, list) else []


def describe(name: str) -> dict[str, Any]:
    """JSON schema of one tool. An unknown or forbidden name is an error."""
    result = post("tool_describe", tool_name=name)
    return result if isinstance(result, dict) else {}


def call(name: str, **arguments: Any) -> Any:
    """Run one whitelisted tool. Anything else is rejected by the bridge."""
    return post("tool_call", tool_name=name, arguments=arguments)
