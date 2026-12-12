"""Desktop Local Bridge GUI automation tools (`desktop_gui_*`).

Routes native desktop application inspection and interaction RPCs to the user's
paired Desktop client (which wraps ``vercel-labs/agent-desktop`` in background
accessibility mode by default, without stealing the cursor or window focus).
Registered statically whenever ``execution_target_type == "desktop_device"`` to
preserve prompt-cache stability.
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


class _WindowSnapshotArgs(BaseModel):
    app: str | None = Field(
        default=None, max_length=128, description="Target app name or bundle ID."
    )
    window_id: str | None = Field(default=None, max_length=64, description="Optional window ID.")
    max_depth: int = Field(default=6, ge=1, le=20, description="Max accessibility tree depth.")


class _WindowScreenshotArgs(BaseModel):
    app: str | None = Field(
        default=None, max_length=128, description="Target app name or bundle ID."
    )
    window_id: str | None = Field(default=None, max_length=64, description="Optional window ID.")


class _GuiClickArgs(BaseModel):
    ref: str | None = Field(
        default=None, max_length=64, description="Accessibility ref (e.g. @e3)."
    )
    x: int | None = Field(default=None, ge=0, description="Fallback screen X coordinate.")
    y: int | None = Field(default=None, ge=0, description="Fallback screen Y coordinate.")
    headed: bool = Field(
        default=False,
        description="Use physical cursor fallback only when background accessibility click fails.",
    )
    app: str | None = Field(default=None, max_length=128, description="Target app name.")


class _GuiTypeArgs(BaseModel):
    text: str = Field(max_length=16_384, description="Text to type.")
    ref: str | None = Field(default=None, max_length=64, description="Optional accessibility ref.")
    app: str | None = Field(default=None, max_length=128, description="Target app name.")
    headed: bool = Field(default=False, description="Use physical keyboard fallback if needed.")


class _GuiPressKeyArgs(BaseModel):
    key: str = Field(min_length=1, max_length=64, description="Key or chord (e.g. Return, cmd+s).")
    app: str | None = Field(default=None, max_length=128, description="Target app name.")


class _GuiScrollArgs(BaseModel):
    direction: Literal["up", "down", "left", "right"] = Field(description="Scroll direction.")
    amount: int = Field(default=3, ge=1, le=50, description="Scroll notches.")
    ref: str | None = Field(default=None, max_length=64, description="Optional accessibility ref.")
    app: str | None = Field(default=None, max_length=128, description="Target app name.")


class _FocusWindowArgs(BaseModel):
    app: str = Field(min_length=1, max_length=128, description="Application name or bundle ID.")
    window_id: str | None = Field(default=None, max_length=64, description="Optional window ID.")


def _format_gui_result(result: dict[str, Any]) -> AgentToolResult:
    if isinstance(result.get("snapshot"), str):
        return AgentToolResult(content=[TextContent(text=result["snapshot"])])
    if isinstance(result.get("image_b64"), str):
        mime = str(result.get("mime_type") or "image/png")
        return AgentToolResult(content=[ImageContent(source=result["image_b64"], media_type=mime)])
    return AgentToolResult(content=[TextContent(text=json.dumps(result, ensure_ascii=False))])


def make_desktop_gui_tools(
    *,
    router: DesktopDeviceRouter,
    device_id: str,
    run_id: str,
    conversation_id: str,
) -> list[AgentTool[Any]]:
    """Construct the fixed-order `desktop_gui_*` toolset for a desktop turn."""

    async def _call(
        method: str, params: dict[str, Any], timeout_ms: int = 30_000
    ) -> AgentToolResult:
        try:
            res = await router.call_rpc(
                device_id,
                run_id=run_id,
                conversation_id=conversation_id,
                namespace="gui",
                method=method,
                params={k: v for k, v in params.items() if v is not None},
                timeout_ms=timeout_ms,
            )
            return _format_gui_result(res)
        except DesktopBridgeError as exc:
            return AgentToolResult(
                content=[TextContent(text=f"[{exc.code}] {exc.message}")],
                is_error=True,
            )

    async def _list_windows(_id: str, _args: _EmptyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("list_windows", {})

    async def _snapshot(_id: str, args: _WindowSnapshotArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "snapshot",
            {"app": args.app, "window_id": args.window_id, "max_depth": args.max_depth},
        )

    async def _screenshot(_id: str, args: _WindowScreenshotArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "screenshot",
            {"app": args.app, "window_id": args.window_id},
            timeout_ms=45_000,
        )

    async def _click(_id: str, args: _GuiClickArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "click",
            {"ref": args.ref, "x": args.x, "y": args.y, "headed": args.headed, "app": args.app},
        )

    async def _type(_id: str, args: _GuiTypeArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "type",
            {"text": args.text, "ref": args.ref, "app": args.app, "headed": args.headed},
        )

    async def _press_key(_id: str, args: _GuiPressKeyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("press_key", {"key": args.key, "app": args.app})

    async def _scroll(_id: str, args: _GuiScrollArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "scroll",
            {
                "direction": args.direction,
                "amount": args.amount,
                "ref": args.ref,
                "app": args.app,
            },
        )

    async def _focus_window(_id: str, args: _FocusWindowArgs, **_kw: Any) -> AgentToolResult:
        return await _call("focus_window", {"app": args.app, "window_id": args.window_id})

    return [
        AgentTool(
            name="desktop_gui_list_windows",
            description="List open desktop application windows on the user's paired device.",
            parameters=_EmptyArgs,
            execute=_list_windows,
        ),
        AgentTool(
            name="desktop_gui_snapshot",
            description="Capture a background accessibility tree snapshot with @eN refs (does not steal focus).",
            parameters=_WindowSnapshotArgs,
            execute=_snapshot,
        ),
        AgentTool(
            name="desktop_gui_screenshot",
            description="Capture a visual screenshot of a desktop window when accessibility refs are insufficient.",
            parameters=_WindowScreenshotArgs,
            execute=_screenshot,
        ),
        AgentTool(
            name="desktop_gui_click",
            description="Click a UI element by accessibility @eN ref (background by default) or fallback coordinates.",
            parameters=_GuiClickArgs,
            execute=_click,
        ),
        AgentTool(
            name="desktop_gui_type",
            description="Type text into a desktop UI element by accessibility ref.",
            parameters=_GuiTypeArgs,
            execute=_type,
        ),
        AgentTool(
            name="desktop_gui_press_key",
            description="Send a key or shortcut chord to a desktop application.",
            parameters=_GuiPressKeyArgs,
            execute=_press_key,
        ),
        AgentTool(
            name="desktop_gui_scroll",
            description="Scroll a desktop application window or accessibility element.",
            parameters=_GuiScrollArgs,
            execute=_scroll,
        ),
        AgentTool(
            name="desktop_gui_focus_window",
            description="Bring a desktop application window to the foreground.",
            parameters=_FocusWindowArgs,
            execute=_focus_window,
        ),
    ]
