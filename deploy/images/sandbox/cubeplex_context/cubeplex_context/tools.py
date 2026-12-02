"""Discover and call the tools a sandbox script is allowed to reach.

``tools.list()`` and ``tools.describe(name)`` reflect the live whitelist.
``tools.server__name(...)`` and ``tools["server__name"](...)`` call one tool.
Names that are not legal Python attributes still work through ``[]``.

``list``, ``describe``, and ``call`` are methods on this object, so a tool
with one of those names is only reachable as ``tools["name"](...)``.
``__getattr__`` raises for private names only; ``hasattr(tools, "missing")``
is therefore true for any public name, whether or not it is whitelisted.
"""

from __future__ import annotations

import builtins
from typing import Any

from cubeplex_context._client import post


class ToolCatalog:
    """The object exported as ``cubeplex_context.tools``."""

    def list(self) -> builtins.list[dict[str, str]]:
        """Names and descriptions. The list is the whitelist, not the whole catalog."""
        result = post("tool_list")
        return result if isinstance(result, list) else []

    def describe(self, name: str) -> dict[str, Any]:
        """JSON schema of one tool. An unknown or forbidden name is an error."""
        result = post("tool_describe", tool_name=name)
        return result if isinstance(result, dict) else {}

    def call(self, name: str, **arguments: Any) -> Any:
        """Run one whitelisted tool. Anything else is rejected by the bridge."""
        return post("tool_call", tool_name=name, arguments=arguments)

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)

        def _invoke(**arguments: Any) -> Any:
            return self.call(name, **arguments)

        return _invoke

    def __getitem__(self, name: str) -> Any:
        def _invoke(**arguments: Any) -> Any:
            return self.call(name, **arguments)

        return _invoke


tools = ToolCatalog()


def list_tools() -> builtins.list[dict[str, str]]:
    """Module-level alias of ``tools.list``."""
    return tools.list()


def describe(name: str) -> dict[str, Any]:
    """Module-level alias of ``tools.describe``."""
    return tools.describe(name)


def call(name: str, **arguments: Any) -> Any:
    """Module-level alias of ``tools.call``."""
    return tools.call(name, **arguments)
