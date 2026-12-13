"""Desktop Local Bridge GUI automation tools (`desktop_gui_*`).

Routes native desktop application inspection and interaction RPCs to the user's
paired Desktop client (which wraps ``vercel-labs/agent-desktop`` in background
accessibility mode by default, without stealing the cursor or window focus).
Registered statically whenever ``execution_target_type == "desktop_device"`` to
preserve prompt-cache stability.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
from typing import Any, Literal

from cubeloop.agent.types import AgentTool, AgentToolResult
from cubeloop.providers.base import ImageContent, TextContent
from loguru import logger
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field, field_validator, model_validator

from cubeplex.desktop.registry import DesktopBridgeError, DesktopDeviceRouter
from cubeplex.llm.capabilities import LLMCapabilities
from cubeplex.services.attachments import resize_to_long_edge

_ALLOWED_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})
_SCREENSHOT_MAX_B64_CHARS = 20 * 1024 * 1024
_SCREENSHOT_TARGET_LONG_EDGE = 1568
_SCREENSHOT_JPEG_QUALITY = 85
_MAX_COORD = 100_000
_MAX_SNAPSHOT_CHARS = 128 * 1024


def _validate_non_blank(raw: str) -> str:
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("Value must not be empty or whitespace")
    if "\0" in cleaned or cleaned.startswith("-"):
        raise ValueError("Value must not contain null bytes or start with '-'")
    return cleaned


def _validate_optional_non_blank(raw: str | None) -> str | None:
    if raw is None:
        return None
    return _validate_non_blank(raw)


class _EmptyArgs(BaseModel):
    pass


class _WindowSnapshotArgs(BaseModel):
    app: str | None = Field(
        default=None, min_length=1, max_length=128, description="Target app name or bundle ID."
    )
    window_id: str | None = Field(
        default=None, min_length=1, max_length=64, description="Optional window ID."
    )
    max_depth: int = Field(default=6, ge=1, le=20, description="Max accessibility tree depth.")

    @field_validator("app", "window_id")
    @classmethod
    def _check_opt_str(cls, v: str | None) -> str | None:
        return _validate_optional_non_blank(v)


class _WindowScreenshotArgs(BaseModel):
    app: str | None = Field(
        default=None, min_length=1, max_length=128, description="Target app name or bundle ID."
    )
    window_id: str | None = Field(
        default=None, min_length=1, max_length=64, description="Optional window ID."
    )

    @field_validator("app", "window_id")
    @classmethod
    def _check_opt_str(cls, v: str | None) -> str | None:
        return _validate_optional_non_blank(v)


class _GuiClickArgs(BaseModel):
    ref: str | None = Field(
        default=None, min_length=1, max_length=64, description="Accessibility ref (e.g. @e3)."
    )
    x: int | None = Field(
        default=None, ge=0, le=_MAX_COORD, description="Fallback screen X coordinate."
    )
    y: int | None = Field(
        default=None, ge=0, le=_MAX_COORD, description="Fallback screen Y coordinate."
    )
    headed: bool = Field(
        default=False,
        description="Use physical cursor fallback only when background accessibility click fails.",
    )

    @field_validator("ref")
    @classmethod
    def _check_opt_str(cls, v: str | None) -> str | None:
        return _validate_optional_non_blank(v)

    @model_validator(mode="after")
    def _check_target(self) -> _GuiClickArgs:
        has_x = self.x is not None
        has_y = self.y is not None
        if has_x != has_y:
            raise ValueError("Both x and y must be provided together")
        has_coords = has_x and has_y
        has_ref = self.ref is not None
        if not has_ref and not has_coords:
            raise ValueError("Either ref or (x, y) coordinates must be provided")
        if has_ref and has_coords:
            raise ValueError("Provide either ref or (x, y) coordinates, not both")
        return self


class _GuiTypeArgs(BaseModel):
    text: str = Field(max_length=16_384, description="Text to type.")
    ref: str = Field(min_length=1, max_length=64, description="Accessibility ref (e.g. @e3).")
    headed: bool = Field(default=False, description="Use physical keyboard fallback if needed.")

    @field_validator("text")
    @classmethod
    def _check_text(cls, v: str) -> str:
        if "\0" in v:
            raise ValueError("text must not contain null bytes")
        return v

    @field_validator("ref")
    @classmethod
    def _check_ref(cls, v: str) -> str:
        return _validate_non_blank(v)


class _GuiPressKeyArgs(BaseModel):
    key: str = Field(min_length=1, max_length=64, description="Key or chord (e.g. Return, cmd+s).")
    app: str | None = Field(default=None, min_length=1, max_length=128, description="Target app.")

    @field_validator("key")
    @classmethod
    def _check_key(cls, v: str) -> str:
        return _validate_non_blank(v)

    @field_validator("app")
    @classmethod
    def _check_app(cls, v: str | None) -> str | None:
        return _validate_optional_non_blank(v)


class _GuiScrollArgs(BaseModel):
    direction: Literal["up", "down", "left", "right"] = Field(description="Scroll direction.")
    amount: int = Field(default=3, ge=1, le=50, description="Scroll notches.")
    ref: str = Field(min_length=1, max_length=64, description="Accessibility ref (e.g. @e3).")

    @field_validator("ref")
    @classmethod
    def _check_ref(cls, v: str) -> str:
        return _validate_non_blank(v)


class _FocusWindowArgs(BaseModel):
    app: str = Field(min_length=1, max_length=128, description="Application name or bundle ID.")
    window_id: str | None = Field(
        default=None, min_length=1, max_length=64, description="Optional window ID."
    )

    @field_validator("app")
    @classmethod
    def _check_app(cls, v: str) -> str:
        return _validate_non_blank(v)

    @field_validator("window_id")
    @classmethod
    def _check_window_id(cls, v: str | None) -> str | None:
        return _validate_optional_non_blank(v)


def _decode_and_resize_screenshot(cleaned_b64: str) -> bytes:
    raw_bytes = base64.b64decode(cleaned_b64, validate=True)
    if not raw_bytes:
        raise ValueError("empty image bytes")
    return resize_to_long_edge(
        raw_bytes,
        target=_SCREENSHOT_TARGET_LONG_EDGE,
        jpeg_quality=_SCREENSHOT_JPEG_QUALITY,
    )


async def _format_screenshot_result(result: dict[str, Any]) -> AgentToolResult:
    raw_b64 = result.get("image_b64")
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        return AgentToolResult(
            content=[TextContent(text="[INVALID_RESULT] Screenshot returned empty image data.")],
            is_error=True,
        )
    cleaned_b64 = raw_b64.strip()
    if cleaned_b64.startswith("data:") or len(cleaned_b64) > _SCREENSHOT_MAX_B64_CHARS:
        return AgentToolResult(
            content=[TextContent(text="[INVALID_RESULT] Malformed or oversized screenshot data.")],
            is_error=True,
        )
    mime = str(result.get("mime_type") or "image/png").strip().lower()
    if mime not in _ALLOWED_IMAGE_MIMES:
        return AgentToolResult(
            content=[TextContent(text=f"[INVALID_RESULT] Unsupported screenshot MIME: {mime}")],
            is_error=True,
        )
    try:
        normalized_jpeg = await asyncio.to_thread(_decode_and_resize_screenshot, cleaned_b64)
    except (
        binascii.Error,
        ValueError,
        UnidentifiedImageError,
        Image.DecompressionBombError,
        OSError,
    ) as exc:
        return AgentToolResult(
            content=[TextContent(text=f"[INVALID_RESULT] Failed to decode screenshot: {exc}")],
            is_error=True,
        )

    encoded = base64.b64encode(normalized_jpeg).decode("ascii")
    meta = {
        k: result[k]
        for k in ("app", "window_id", "logical_width", "logical_height", "scale_factor")
        if k in result and result[k] is not None
    }
    summary = (
        f"Screenshot captured ({json.dumps(meta, ensure_ascii=False, sort_keys=True)})"
        if meta
        else "Screenshot captured."
    )
    blocks: list[TextContent | ImageContent] = [
        ImageContent(source=encoded, media_type="image/jpeg"),
        TextContent(text=summary),
    ]
    return AgentToolResult(content=blocks)


async def _format_gui_result(method: str, result: dict[str, Any]) -> AgentToolResult:
    if method == "snapshot":
        snap = result.get("snapshot")
        if not isinstance(snap, str):
            return AgentToolResult(
                content=[TextContent(text="[INVALID_RESULT] GUI snapshot missing snapshot text.")],
                is_error=True,
            )
        if len(snap) > _MAX_SNAPSHOT_CHARS:
            snap = (
                snap[:_MAX_SNAPSHOT_CHARS]
                + f"\n... [truncated {len(snap) - _MAX_SNAPSHOT_CHARS} chars]"
            )
        return AgentToolResult(content=[TextContent(text=snap)])
    if method == "screenshot":
        return await _format_screenshot_result(result)
    return AgentToolResult(
        content=[TextContent(text=json.dumps(result, ensure_ascii=False, sort_keys=True))]
    )


def make_desktop_gui_tools(
    *,
    router: DesktopDeviceRouter,
    device_id: str,
    run_id: str,
    conversation_id: str,
    capabilities: LLMCapabilities | None = None,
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
            return await _format_gui_result(method, res)
        except DesktopBridgeError as exc:
            return AgentToolResult(
                content=[TextContent(text=f"[{exc.code}] {exc.message}")],
                is_error=True,
            )
        except Exception:
            logger.opt(exception=True).warning("Desktop GUI RPC '{}' failed unexpectedly", method)
            return AgentToolResult(
                content=[TextContent(text=f"[INTERNAL_ERROR] Desktop GUI RPC '{method}' failed.")],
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
        if capabilities is not None and not capabilities.supports_image():
            return AgentToolResult(
                content=[
                    TextContent(
                        text=(
                            "Current model does not support image input. "
                            "Use desktop_gui_snapshot instead."
                        )
                    )
                ],
                is_error=True,
            )
        return await _call(
            "screenshot",
            {"app": args.app, "window_id": args.window_id},
            timeout_ms=45_000,
        )

    async def _click(_id: str, args: _GuiClickArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "click",
            {"ref": args.ref, "x": args.x, "y": args.y, "headed": args.headed},
        )

    async def _type(_id: str, args: _GuiTypeArgs, **_kw: Any) -> AgentToolResult:
        return await _call(
            "type",
            {"text": args.text, "ref": args.ref, "headed": args.headed},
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
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_gui_snapshot",
            description=(
                "Capture a background accessibility tree snapshot with @eN refs "
                "(does not steal focus)."
            ),
            parameters=_WindowSnapshotArgs,
            execute=_snapshot,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_gui_screenshot",
            description=(
                "Capture a visual screenshot of a desktop window when accessibility "
                "refs are insufficient."
            ),
            parameters=_WindowScreenshotArgs,
            execute=_screenshot,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_gui_click",
            description=(
                "Click a UI element by accessibility @eN ref (background by default) "
                "or fallback (x, y) coordinates."
            ),
            parameters=_GuiClickArgs,
            execute=_click,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_gui_type",
            description="Type text into a desktop UI element by accessibility @eN ref.",
            parameters=_GuiTypeArgs,
            execute=_type,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_gui_press_key",
            description="Send a key or shortcut chord to a desktop application.",
            parameters=_GuiPressKeyArgs,
            execute=_press_key,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_gui_scroll",
            description="Scroll a desktop UI element by accessibility @eN ref.",
            parameters=_GuiScrollArgs,
            execute=_scroll,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_gui_focus_window",
            description="Bring a desktop application window to the foreground.",
            parameters=_FocusWindowArgs,
            execute=_focus_window,
            execution_mode="sequential",
        ),
    ]
