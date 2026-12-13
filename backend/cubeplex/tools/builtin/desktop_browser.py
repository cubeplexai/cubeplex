"""Desktop Local Bridge browser control tools (`desktop_browser_*`).

Routes browser inspection and interaction RPCs to the user's paired Desktop
client (which embeds ``@playwright/mcp`` + the CubePlex MV3 tab relay).
Tools are registered statically whenever ``execution_target_type ==
"desktop_device"`` so the LLM tool schema prefix stays prompt-cache stable even
if the browser extension is temporarily disconnected.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from cubeloop.agent.types import AgentTool, AgentToolResult
from cubeloop.providers.base import ImageContent, TextContent
from loguru import logger
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field, field_validator

from cubeplex.desktop.registry import DesktopBridgeError, DesktopDeviceRouter
from cubeplex.llm.capabilities import LLMCapabilities
from cubeplex.services.attachments import resize_to_long_edge

_ALLOWED_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})
_SCREENSHOT_MAX_B64_CHARS = 20 * 1024 * 1024
_SCREENSHOT_TARGET_LONG_EDGE = 1568
_SCREENSHOT_JPEG_QUALITY = 85


def _validate_browser_url(raw: str, *, allow_about_blank: bool) -> str:
    cleaned = raw.strip()
    if not cleaned or any(ch.isspace() or ord(ch) < 32 for ch in cleaned):
        raise ValueError("URL must not be empty or contain whitespace/control characters")
    if allow_about_blank and cleaned == "about:blank":
        return cleaned
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        raise ValueError("URL must use http:// or https:// with a valid host")
    return cleaned


def _validate_non_blank(raw: str) -> str:
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("Value must not be empty or whitespace")
    return cleaned


def _validate_optional_tab_id(raw: str | None) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 128:
        raise ValueError("tab_id must be a non-empty string (<= 128 chars)")
    return cleaned


class _EmptyArgs(BaseModel):
    pass


class _OpenTabArgs(BaseModel):
    url: str = Field(min_length=1, max_length=2048, description="URL to open in a new tab.")

    @field_validator("url")
    @classmethod
    def _check_url(cls, v: str) -> str:
        return _validate_browser_url(v, allow_about_blank=True)


class _NavigateArgs(BaseModel):
    url: str = Field(min_length=1, max_length=2048, description="Target URL to navigate to.")
    tab_id: str | None = Field(
        default=None, max_length=128, description="Optional authorized tab ID."
    )

    @field_validator("url")
    @classmethod
    def _check_url(cls, v: str) -> str:
        return _validate_browser_url(v, allow_about_blank=False)

    @field_validator("tab_id")
    @classmethod
    def _check_tab_id(cls, v: str | None) -> str | None:
        return _validate_optional_tab_id(v)


class _TabOnlyArgs(BaseModel):
    tab_id: str | None = Field(
        default=None, max_length=128, description="Optional authorized tab ID."
    )

    @field_validator("tab_id")
    @classmethod
    def _check_tab_id(cls, v: str | None) -> str | None:
        return _validate_optional_tab_id(v)


class _ClickArgs(BaseModel):
    ref: str = Field(min_length=1, max_length=128, description="Element ref from snapshot.")
    tab_id: str | None = Field(
        default=None, max_length=128, description="Optional authorized tab ID."
    )

    @field_validator("ref")
    @classmethod
    def _check_ref(cls, v: str) -> str:
        return _validate_non_blank(v)

    @field_validator("tab_id")
    @classmethod
    def _check_tab_id(cls, v: str | None) -> str | None:
        return _validate_optional_tab_id(v)


class _TypeArgs(BaseModel):
    ref: str = Field(min_length=1, max_length=128, description="Input element ref from snapshot.")
    text: str = Field(max_length=16_384, description="Text to type into the element.")
    submit: bool = Field(default=False, description="Press Enter after typing.")
    tab_id: str | None = Field(
        default=None, max_length=128, description="Optional authorized tab ID."
    )

    @field_validator("ref")
    @classmethod
    def _check_ref(cls, v: str) -> str:
        return _validate_non_blank(v)

    @field_validator("tab_id")
    @classmethod
    def _check_tab_id(cls, v: str | None) -> str | None:
        return _validate_optional_tab_id(v)


class _ScrollArgs(BaseModel):
    direction: Literal["up", "down", "left", "right"] = Field(description="Scroll direction.")
    amount: int = Field(default=500, ge=1, le=5000, description="Scroll distance in pixels.")
    tab_id: str | None = Field(
        default=None, max_length=128, description="Optional authorized tab ID."
    )

    @field_validator("tab_id")
    @classmethod
    def _check_tab_id(cls, v: str | None) -> str | None:
        return _validate_optional_tab_id(v)


class _PressKeyArgs(BaseModel):
    key: str = Field(min_length=1, max_length=64, description="Key name (e.g. Enter, Escape).")
    tab_id: str | None = Field(
        default=None, max_length=128, description="Optional authorized tab ID."
    )

    @field_validator("key")
    @classmethod
    def _check_key(cls, v: str) -> str:
        return _validate_non_blank(v)

    @field_validator("tab_id")
    @classmethod
    def _check_tab_id(cls, v: str | None) -> str | None:
        return _validate_optional_tab_id(v)


class _SelectArgs(BaseModel):
    ref: str = Field(min_length=1, max_length=128, description="Select element ref from snapshot.")
    values: list[Annotated[str, Field(min_length=1, max_length=512)]] = Field(
        min_length=1, max_length=32, description="Option values to select."
    )
    tab_id: str | None = Field(
        default=None, max_length=128, description="Optional authorized tab ID."
    )

    @field_validator("ref")
    @classmethod
    def _check_ref(cls, v: str) -> str:
        return _validate_non_blank(v)

    @field_validator("tab_id")
    @classmethod
    def _check_tab_id(cls, v: str | None) -> str | None:
        return _validate_optional_tab_id(v)


def _decode_and_resize_screenshot(cleaned_b64: str) -> bytes:
    raw_bytes = base64.b64decode(cleaned_b64, validate=True)
    if not raw_bytes:
        raise ValueError("empty image bytes")
    return resize_to_long_edge(
        raw_bytes,
        target=_SCREENSHOT_TARGET_LONG_EDGE,
        jpeg_quality=_SCREENSHOT_JPEG_QUALITY,
    )


async def _normalize_screenshot_result(result: dict[str, Any]) -> AgentToolResult:
    raw_b64 = result.get("image_b64")
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        return AgentToolResult(
            content=[TextContent(text="[INVALID_SCREENSHOT] Missing screenshot image_b64 data.")],
            is_error=True,
        )
    cleaned_b64 = raw_b64.strip()
    if cleaned_b64.startswith("data:") or len(cleaned_b64) > _SCREENSHOT_MAX_B64_CHARS:
        return AgentToolResult(
            content=[
                TextContent(text="[INVALID_SCREENSHOT] Malformed or oversized screenshot payload.")
            ],
            is_error=True,
        )
    mime = str(result.get("mime_type") or "image/png").strip().lower()
    if mime not in _ALLOWED_IMAGE_MIMES:
        return AgentToolResult(
            content=[TextContent(text=f"[INVALID_SCREENSHOT] Unsupported MIME type: {mime}")],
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
            content=[TextContent(text=f"[INVALID_SCREENSHOT] Failed to decode image: {exc}")],
            is_error=True,
        )

    encoded = base64.b64encode(normalized_jpeg).decode("ascii")
    blocks: list[TextContent | ImageContent] = [
        ImageContent(source=encoded, media_type="image/jpeg")
    ]
    if isinstance(result.get("url"), str) and result["url"]:
        blocks.append(TextContent(text=f"Screenshot of {result['url']}"))
    return AgentToolResult(content=blocks)


async def _format_rpc_result(method: str, result: dict[str, Any]) -> AgentToolResult:
    if method == "snapshot":
        yaml_snapshot = result.get("yamlSnapshot")
        if not isinstance(yaml_snapshot, str):
            return AgentToolResult(
                content=[
                    TextContent(text="[INVALID_SNAPSHOT] Browser snapshot missing yamlSnapshot.")
                ],
                is_error=True,
            )
        header = f"URL: {result.get('url', '')}\nTitle: {result.get('title', '')}\n\n"
        return AgentToolResult(content=[TextContent(text=header + yaml_snapshot)])
    if method == "screenshot":
        return await _normalize_screenshot_result(result)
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
    capabilities: LLMCapabilities | None = None,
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
            return await _format_rpc_result(method, res)
        except DesktopBridgeError as exc:
            return _format_bridge_error(exc)
        except Exception:
            logger.opt(exception=True).warning(
                "Desktop browser RPC '{}' failed unexpectedly", method
            )
            return AgentToolResult(
                content=[
                    TextContent(text=f"[INTERNAL_ERROR] Desktop browser RPC '{method}' failed.")
                ],
                is_error=True,
            )

    async def _list_tabs(_id: str, _args: _EmptyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("list_tabs", {})

    async def _open_tab(_id: str, args: _OpenTabArgs, **_kw: Any) -> AgentToolResult:
        return await _call("open_tab", {"url": args.url})

    async def _navigate(_id: str, args: _NavigateArgs, **_kw: Any) -> AgentToolResult:
        return await _call("navigate", {"url": args.url, "tab_id": args.tab_id})

    async def _snapshot(_id: str, args: _TabOnlyArgs, **_kw: Any) -> AgentToolResult:
        return await _call("snapshot", {"tab_id": args.tab_id})

    async def _screenshot(_id: str, args: _TabOnlyArgs, **_kw: Any) -> AgentToolResult:
        if capabilities is not None and not capabilities.supports_image():
            return AgentToolResult(
                content=[
                    TextContent(
                        text=(
                            "Current model does not support image input. "
                            "Use desktop_browser_snapshot instead."
                        )
                    )
                ],
                is_error=True,
            )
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
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_open_tab",
            description="Open an http(s) URL in a new tab in the user's local browser.",
            parameters=_OpenTabArgs,
            execute=_open_tab,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_navigate",
            description="Navigate an authorized local browser tab to an http(s) URL.",
            parameters=_NavigateArgs,
            execute=_navigate,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_snapshot",
            description="Capture an accessibility tree snapshot with element refs from an authorized local browser tab.",
            parameters=_TabOnlyArgs,
            execute=_snapshot,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_screenshot",
            description="Capture a visual screenshot of an authorized local browser tab.",
            parameters=_TabOnlyArgs,
            execute=_screenshot,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_click",
            description="Click an element by ref from the latest browser snapshot.",
            parameters=_ClickArgs,
            execute=_click,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_type",
            description="Type text into an input element by ref from the latest browser snapshot.",
            parameters=_TypeArgs,
            execute=_type,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_scroll",
            description="Scroll the authorized local browser tab.",
            parameters=_ScrollArgs,
            execute=_scroll,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_press_key",
            description="Press a keyboard key in the authorized local browser tab.",
            parameters=_PressKeyArgs,
            execute=_press_key,
            execution_mode="sequential",
        ),
        AgentTool(
            name="desktop_browser_select",
            description="Select option values in a dropdown element by ref.",
            parameters=_SelectArgs,
            execute=_select,
            execution_mode="sequential",
        ),
    ]
