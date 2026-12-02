"""Upload ``/workspace/.codemode/tools.pyi`` once a sandbox exists.

The backend does not mount workspace PVCs, so the stub goes through
``Sandbox.upload``. The catalog is supplied by the run, which already
assembled the tools; this module only renders and uploads.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

from cubeplex.sandbox.base import Sandbox
from cubeplex.sandbox_env.context_bridge import tool_allowed, tool_describe, tool_list
from cubeplex.services.codemode_stubs import render_tools_pyi, stub_path

logger = logging.getLogger(__name__)

CatalogSource = Callable[[], Awaitable[list[dict[str, Any]]] | list[dict[str, Any]]]


def tools_from_registry(registry: Any) -> list[dict[str, Any]]:
    """Whitelist entries with the schema ``tool_describe`` already returns."""
    described: list[dict[str, Any]] = []
    for item in tool_list(registry):
        name = item["name"]
        if not tool_allowed(name):
            continue
        try:
            described.append(tool_describe(registry, name))
        except Exception:
            logger.warning("codemode stub skipped %s", name, exc_info=True)
    return described


def deferred_tool_entries(groups: list[Any]) -> list[dict[str, Any]]:
    """Names a deferred MCP group will load, before their schemas exist.

    The stub names them so the agent can call them. ``tools.describe``
    returns the schema once the group has loaded.
    """
    entries: list[dict[str, Any]] = []
    for group in groups:
        description = str(getattr(group, "description", "") or getattr(group, "display_name", ""))
        for name in getattr(group, "tool_names", []) or []:
            if tool_allowed(str(name)):
                entries.append({"name": str(name), "description": description, "parameters": {}})
    return entries


async def sync_tools_stub(sandbox: Sandbox, tools: list[dict[str, Any]]) -> None:
    """Upload the stub. Failure is the caller's to ignore or surface."""
    payload = render_tools_pyi(tools).encode()
    await sandbox.upload([(stub_path(), payload)])


def make_stub_sync(source: CatalogSource) -> Callable[[Sandbox], Awaitable[None]]:
    """A sandbox-ready callback that uploads whatever ``source`` returns now."""

    async def _sync(sandbox: Sandbox) -> None:
        tools = source()
        if isinstance(tools, Awaitable):
            tools = await tools
        await sync_tools_stub(sandbox, tools)

    return _sync
