"""Desktop Local Bridge browser control tools (`desktop_browser_*`).

Routes browser inspection and interaction RPCs to the user's paired Desktop
client (which embeds ``@playwright/mcp`` + the CubePlex MV3 tab relay).
Tools are registered statically whenever ``execution_target_type ==
"desktop_device"`` so the LLM tool schema prefix stays prompt-cache stable even
if the browser extension is temporarily disconnected.
"""

from __future__ import annotations

import json
from typing import Any, Literal

from cubeloop.agent.types import AgentTool, AgentToolResult
from cubeloop.providers.base import ImageContent, TextContent
from pydantic import BaseModel, Field

from cubeplex.desktop.registry import DesktopBridgeError, DesktopDeviceRouter


class _EmptyArgs(BaseModel):
    pass


class _OpenTabArgs(BaseModel):
    url: str = Field(min_length=1, max_length=2048, description="URL to open in a new tab.")


class _NavigateArgs(BaseModel):
    url: str = Field(min_length=1, max_length=2048, description="Target URL to navigate to.")
    tab_id: str | None = Field(default=None, description="Optional authorized tab ID.")


class _TabOnlyArgs(BaseModel):
    tab_id: str | None = Field(default=None, description="Optional authorized tab ID.")


class _ClickArgs(BaseModel):
    ref: str = Field(min_length=1, max_length=128, description="Element ref from snapshot.")
    tab_id: str | None = Field(default=None, description="Optional authorized tab ID.")


class _TypeArgs(BaseModel):
    ref: str = Field(min_length=1, max_length=128, description="Input element ref from snapshot.")
    text: str = Field(max_length=16_384, description="Text to type into the element.")
    submit: bool = Field(default=False, description="Press Enter after typing.")
    tab_id: str | None = Field(default=None, description="Optional authorized tab ID.")


class _ScrollArgs(BaseModel):
    direction: Literal["up", "down", "left", "right"] = Field(description="Scroll direction.")
    amount: int = Field(default=500, ge=1, le=5000, description="Scroll distance in pixels.")
    tab_id: str | None = Field(default=None, description="Optional authorized tab ID.")


class _PressKeyArgs(BaseModel):
    key: str = Field(min_length=1, max_length=64, description="Key name (e.g. Enter, Escape).")
    tab_id: str | None = Field(default=None, description="Optional authorized tab ID.")


class _SelectArgs(BaseModel):
    ref: str = Field(min_length=1, max_length=128, description="Select element ref from snapshot.")
    values: list[str] = Field(min_length=1, max_length=32, description="Option values to select.")
    tab_id: str | None = Field(default=None, description="Optional authorized tab ID.")


def _format_rpc_result(result: dict[str, Any]) -> AgentToolResult:
    if isinstance(result.get("yamlSnapshot"), str):
        header = f"URL: {result.get('url', '')}\nTitle: {result.get('title', '')}\n\n"
        return AgentToolResult(content=[TextContent(text=header + result["yamlSnapshot"])])
    if isinstance(result.get("image_b64"), str):
        mime = str(result.get("mime_type") or "image/png")
        blocks: list[TextContent | ImageContent] = [
            ImageContent(source=result["image_b64"], media_type=mime)
        ]
        if result.get("url"):
            blocks.append(TextContent(text=f"Screenshot of {result['url']}"))
        return AgentToolResult(content=blocks)
    return AgentToolResult(content=[TextContent(text=json.dumps(result, ensure_ascii=False))])


def _format_bridge_error(exc: DesktopBridgeError) -> AgentToolResult:
    return AgentToolResult(
        content=[TextContent(text=f"[{exc.code}] {exc.message}")],
        is_error=True,
    )


def make_desktop_browser_tools(
    *,
    router: DesktopDeviceRouter,
    device_id: str,
    run_id: str,
    conversation_id: str,
) -> list[AgentTool[Any]]:
    """Construct the fixed-order `desktop_browser_*` toolset for a desktop turn."""

    async def _call(
        method: str, params: dict[str, Any], timeout_ms: int = 30_000
    ) -> AgentToolResult:
        try:
            res = await router.call_rpc(
                device_id,
                run_id=run_id,
                conversation_id=conversation_id,
                namespace="browser",
                method=method,
                params={k: v for k, v in params.items() if v is not None},
                timeout_ms=timeout_ms,
            )
            return _format_rpc_result(res)
        except DesktopBridgeError as exc:
            return _format_bridge_error(exc)

    async def _list_tabs(_id: str, _args: _EmptyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("list_tabs", {})

    async def _open_tab(_id: str, args: _OpenTabArgs, **_kw: Any) -> AgentToolResult:
        return await _call("open_tab", {"url": args.url})

    async def _navigate(_id: str, args: _NavigateArgs, **_kw: Any) -> AgentToolResult:
        return await _call("navigate", {"url": args.url, "tab_id": args.tab_id})

    async def _snapshot(_id: str, args: _TabOnlyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("snapshot", {"tab_id": args.tab_id})

    async def _screenshot(_id: str, args: _TabOnlyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("screenshot", {"tab_id": args.tab_id}, timeout_ms=45_000)

    async def _click(_id: str, args: _ClickArgs, **_kw: Any) -> AgentToolResult:
        return await _call("click", {"ref": args.ref, "tab_id": args.tab_id})

    async def _type(_id: str, args: _TypeArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "type",
            {"ref": args.ref, "text": args.text, "submit": args.submit, "tab_id": args.tab_id},
        )

    async def _scroll(_id: str, args: _ScrollArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "scroll",
            {"direction": args.direction, "amount": args.amount, "tab_id": args.tab_id},
        )

    async def _press_key(_id: str, args: _PressKeyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("press_key", {"key": args.key, "tab_id": args.tab_id})

    async def _select(_id: str, args: _SelectArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "select",
            {"ref": args.ref, "values": args.values, "tab_id": args.tab_id},
        )

    return [
        AgentTool(
            name="desktop_browser_list_tabs",
            description="List user-authorized browser tabs connected via CubePlex Desktop.",
            parameters=_EmptyArgs,
            execute=_list_tabs,
        ),
        AgentTool(
            name="desktop_browser_open_tab",
            description="Open a URL in a new authorized tab in the user's local browser.",
            parameters=_OpenTabArgs,
            execute=_open_tab,
        ),
        AgentTool(
            name="desktop_browser_navigate",
            description="Navigate an authorized local browser tab to a URL.",
            parameters=_NavigateArgs,
            execute=_navigate,
        ),
        AgentTool(
            name="desktop_browser_snapshot",
            description="Capture an accessibility tree snapshot with element refs from an authorized local browser tab.",
            parameters=_TabOnlyArgs,
            execute=_snapshot,
        ),
        AgentTool(
            name="desktop_browser_screenshot",
            description="Capture a visual screenshot of an authorized local browser tab.",
            parameters=_TabOnlyArgs,
            execute=_screenshot,
        ),
        AgentTool(
            name="desktop_browser_click",
            description="Click an element by ref from the latest browser snapshot.",
            parameters=_ClickArgs,
            execute=_click,
        ),
        AgentTool(
            name="desktop_browser_type",
            description="Type text into an input element by ref from the latest browser snapshot.",
            parameters=_TypeArgs,
            execute=_type,
        ),
        AgentTool(
            name="desktop_browser_scroll",
            description="Scroll the authorized local browser tab.",
            parameters=_ScrollArgs,
            execute=_scroll,
        ),
        AgentTool(
            name="desktop_browser_press_key",
            description="Press a keyboard key in the authorized local browser tab.",
            parameters=_PressKeyArgs,
            execute=_press_key,
        ),
        AgentTool(
            name="desktop_browser_select",
            description="Select option values in a dropdown element by ref.",
            parameters=_SelectArgs,
            execute=_select,
        ),
    ]
