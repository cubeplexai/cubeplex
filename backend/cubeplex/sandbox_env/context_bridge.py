"""Default-deny adapter for sandbox tool calls.

The context route has already checked the sidecar identity and the command
nonce. This module only decides which tools a sandbox script may reach. MCP
tools stay out of the shared function registry: their names come from the
agent tool registry, and the whitelist is applied here.
"""

from __future__ import annotations

import re
from typing import Any

_NATIVE = frozenset({"read", "calculator", "datetime", "memory_search"})
_MCP_NAME = re.compile(r"^[A-Za-z0-9]+__[A-Za-z0-9_]+$")


class ToolNotAllowed(Exception):
    """The named tool is outside the sandbox whitelist."""


def tool_allowed(name: str) -> bool:
    """True for the four native tools or a ``{slug}__{tool}`` MCP name."""
    return name in _NATIVE or _MCP_NAME.fullmatch(name) is not None


def tool_list(registry: Any) -> list[dict[str, str]]:
    """Names and descriptions the sandbox may discover."""
    listed: list[dict[str, str]] = []
    for tool in _iter_tools(registry):
        name = str(getattr(tool, "name", ""))
        if not tool_allowed(name):
            continue
        listed.append({"name": name, "description": str(getattr(tool, "description", "") or "")})
    return listed


def tool_describe(registry: Any, name: str) -> dict[str, Any]:
    """Schema of one whitelisted tool. Anything else is not found."""
    if not tool_allowed(name):
        raise ToolNotAllowed(name)
    tool = _find(registry, name)
    if tool is None:
        raise ToolNotAllowed(name)
    return {
        "name": name,
        "description": str(getattr(tool, "description", "") or ""),
        "parameters": getattr(tool, "parameters", None),
    }


async def tool_call(registry: Any, name: str, arguments: dict[str, Any]) -> Any:
    """Run one whitelisted tool. The route owns auth; this owns the allow list."""
    if not tool_allowed(name):
        raise ToolNotAllowed(name)
    tool = _find(registry, name)
    if tool is None:
        raise ToolNotAllowed(name)
    handler = getattr(tool, "handler", None) or getattr(tool, "execute", None)
    if handler is None:
        raise ToolNotAllowed(name)
    # Agent tools take (tool_call_id, validated args). A test double or a
    # plain callable takes the arguments directly. The shape decides which.
    parameters = getattr(tool, "parameters", None)
    if isinstance(parameters, type):
        try:
            parsed = parameters.model_validate(arguments)
        except Exception as exc:
            raise ToolNotAllowed(name) from exc
        result = handler("codemode", parsed)
    else:
        result = handler(**arguments)
    if hasattr(result, "__await__"):
        result = await result
    return _plain(result)


def _iter_tools(registry: Any) -> list[Any]:
    if registry is None:
        return []
    tools = getattr(registry, "flat_tools", None)
    if tools is None and isinstance(registry, list):
        tools = registry
    return list(tools or [])


def _find(registry: Any, name: str) -> Any | None:
    for tool in _iter_tools(registry):
        if getattr(tool, "name", None) == name:
            return tool
    return None


def _plain(result: Any) -> Any:
    """Strip an agent tool result down to text the sandbox can use."""
    content = getattr(result, "content", None)
    if content is None:
        return result
    text = "".join(str(getattr(block, "text", "")) for block in content)
    if getattr(result, "is_error", False):
        raise ToolNotAllowed(text or "tool failed")
    return text
