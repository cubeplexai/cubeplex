"""Unit tests for desktop_browser_* builtin tools."""

from __future__ import annotations

import base64
import io
from typing import Any

import pytest
from cubeloop.providers.base import ImageContent, TextContent
from PIL import Image
from pydantic import ValidationError

from cubeplex.desktop.registry import DesktopBridgeError
from cubeplex.tools.builtin.desktop_browser import make_desktop_browser_tools


def _make_png_b64(width: int = 8, height: int = 8) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color=(10, 20, 30)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class _StubRouter:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.next_result: dict[str, Any] = {}
        self.next_error: Exception | None = None

    async def call_rpc(
        self,
        device_id: str,
        *,
        run_id: str,
        conversation_id: str,
        namespace: str,
        method: str,
        params: dict[str, Any],
        timeout_ms: int = 30_000,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "device_id": device_id,
                "run_id": run_id,
                "conversation_id": conversation_id,
                "namespace": namespace,
                "method": method,
                "params": params,
                "timeout_ms": timeout_ms,
            }
        )
        if self.next_error is not None:
            raise self.next_error
        return self.next_result


class _StubCapabilities:
    def __init__(self, image: bool) -> None:
        self._image = image

    def supports_image(self) -> bool:
        return self._image


@pytest.mark.asyncio
async def test_desktop_browser_tools_order_dispatch_and_errors() -> None:
    router = _StubRouter()
    tools = make_desktop_browser_tools(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
        capabilities=_StubCapabilities(True),  # type: ignore[arg-type]
    )
    names = [t.name for t in tools]
    assert names == [
        "desktop_browser_list_tabs",
        "desktop_browser_open_tab",
        "desktop_browser_navigate",
        "desktop_browser_snapshot",
        "desktop_browser_screenshot",
        "desktop_browser_click",
        "desktop_browser_type",
        "desktop_browser_scroll",
        "desktop_browser_press_key",
        "desktop_browser_select",
    ]
    assert all(t.execution_mode == "sequential" for t in tools)
    by_name = {t.name: t for t in tools}

    # Snapshot returns YAML accessibility tree.
    router.next_result = {
        "url": "https://example.com",
        "title": "Example",
        "yamlSnapshot": "- button 'Submit' [ref=e1]",
    }
    snap_args = by_name["desktop_browser_snapshot"].parameters(tab_id="tab-1")
    snap_res = await by_name["desktop_browser_snapshot"].execute("tc-1", snap_args)
    assert not snap_res.is_error
    assert isinstance(snap_res.content[0], TextContent)
    assert "[ref=e1]" in snap_res.content[0].text
    assert router.calls[-1]["namespace"] == "browser"
    assert router.calls[-1]["method"] == "snapshot"
    assert router.calls[-1]["params"] == {"tab_id": "tab-1"}

    # Missing yamlSnapshot returns is_error=True.
    router.next_result = {}
    bad_snap = await by_name["desktop_browser_snapshot"].execute("tc-1b", snap_args)
    assert bad_snap.is_error is True

    # Screenshot decodes, normalizes to JPEG, and returns ImageContent.
    router.next_result = {
        "image_b64": _make_png_b64(),
        "mime_type": "image/png",
        "url": "https://example.com",
    }
    shot_args = by_name["desktop_browser_screenshot"].parameters()
    shot_res = await by_name["desktop_browser_screenshot"].execute("tc-2", shot_args)
    assert not shot_res.is_error
    assert isinstance(shot_res.content[0], ImageContent)
    assert shot_res.content[0].media_type == "image/jpeg"
    assert len(shot_res.content[0].source) > 10

    # Malformed base64 / data URI prefix returns is_error=True.
    router.next_result = {"image_b64": "data:image/png;base64,abc", "mime_type": "image/png"}
    bad_shot = await by_name["desktop_browser_screenshot"].execute("tc-2b", shot_args)
    assert bad_shot.is_error is True

    # Unauthorized tab error surfaces cleanly as is_error=True without raising.
    router.next_error = DesktopBridgeError("TAB_NOT_AUTHORIZED", "Tab not approved by user")
    click_args = by_name["desktop_browser_click"].parameters(ref="e1", tab_id="tab-99")
    err_res = await by_name["desktop_browser_click"].execute("tc-3", click_args)
    assert err_res.is_error is True
    assert isinstance(err_res.content[0], TextContent)
    assert "[TAB_NOT_AUTHORIZED]" in err_res.content[0].text

    # Unexpected exceptions are caught and returned as [INTERNAL_ERROR].
    router.next_error = RuntimeError("redis connection dropped")
    unexp_res = await by_name["desktop_browser_click"].execute("tc-4", click_args)
    assert unexp_res.is_error is True
    assert isinstance(unexp_res.content[0], TextContent)
    assert "[INTERNAL_ERROR]" in unexp_res.content[0].text
    router.next_error = None


@pytest.mark.asyncio
async def test_desktop_browser_screenshot_catches_decompression_bomb(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    router = _StubRouter()
    tools = make_desktop_browser_tools(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
        capabilities=_StubCapabilities(True),  # type: ignore[arg-type]
    )
    by_name = {t.name: t for t in tools}

    def _boom(*_args: Any, **_kwargs: Any) -> bytes:
        raise Image.DecompressionBombError("image exceeds limit")

    monkeypatch.setattr("cubeplex.tools.builtin.desktop_browser.resize_to_long_edge", _boom)
    router.next_result = {"image_b64": _make_png_b64(), "mime_type": "image/png"}
    res = await by_name["desktop_browser_screenshot"].execute(
        "tc-bomb", by_name["desktop_browser_screenshot"].parameters()
    )
    assert res.is_error is True
    assert isinstance(res.content[0], TextContent)
    assert "[INVALID_SCREENSHOT]" in res.content[0].text


@pytest.mark.asyncio
async def test_desktop_browser_validation_and_image_capability_gate() -> None:
    router = _StubRouter()
    tools = make_desktop_browser_tools(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
        capabilities=_StubCapabilities(False),  # type: ignore[arg-type]
    )
    by_name = {t.name: t for t in tools}

    # Unsafe schemes rejected by Pydantic schema.
    with pytest.raises(ValidationError):
        by_name["desktop_browser_open_tab"].parameters(url="file:///etc/passwd")
    with pytest.raises(ValidationError):
        by_name["desktop_browser_navigate"].parameters(url="javascript:alert(1)")
    with pytest.raises(ValidationError):
        by_name["desktop_browser_click"].parameters(ref="   ", tab_id="tab-1")
    with pytest.raises(ValidationError):
        by_name["desktop_browser_snapshot"].parameters(tab_id="   ")

    # Non-vision model gets clear error without calling RPC.
    shot_res = await by_name["desktop_browser_screenshot"].execute(
        "tc-no-img", by_name["desktop_browser_screenshot"].parameters()
    )
    assert shot_res.is_error is True
    assert router.calls == []
