"""Unit tests for desktop_gui_* builtin tools."""

from __future__ import annotations

import base64
import io
from typing import Any

import pytest
from cubeloop.providers.base import ImageContent, TextContent
from PIL import Image
from pydantic import ValidationError

from cubeplex.desktop.registry import DesktopBridgeError
from cubeplex.tools.builtin.desktop_gui import make_desktop_gui_tools


def _make_png_b64(width: int = 8, height: int = 8) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color=(40, 80, 120)).save(buf, format="PNG")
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
async def test_desktop_gui_tools_order_sequential_and_dispatch() -> None:
    router = _StubRouter()
    tools = make_desktop_gui_tools(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
        capabilities=_StubCapabilities(True),  # type: ignore[arg-type]
    )
    assert [t.name for t in tools] == [
        "desktop_gui_list_windows",
        "desktop_gui_snapshot",
        "desktop_gui_screenshot",
        "desktop_gui_click",
        "desktop_gui_type",
        "desktop_gui_press_key",
        "desktop_gui_scroll",
        "desktop_gui_focus_window",
    ]
    assert all(t.execution_mode == "sequential" for t in tools)
    by_name = {t.name: t for t in tools}

    # list_windows returns sorted JSON text.
    router.next_result = {"windows": [{"app": "Finder", "window_id": "w1"}]}
    lw_res = await by_name["desktop_gui_list_windows"].execute(
        "tc-lw", by_name["desktop_gui_list_windows"].parameters()
    )
    assert not lw_res.is_error
    assert isinstance(lw_res.content[0], TextContent)
    assert "Finder" in lw_res.content[0].text

    # snapshot returns accessibility text and filters None params.
    router.next_result = {"snapshot": "[Window] @e1 Button('OK')"}
    snap_res = await by_name["desktop_gui_snapshot"].execute(
        "tc-1", by_name["desktop_gui_snapshot"].parameters(app="Finder")
    )
    assert not snap_res.is_error
    assert isinstance(snap_res.content[0], TextContent)
    assert "@e1" in snap_res.content[0].text
    assert router.calls[-1]["params"] == {"app": "Finder", "max_depth": 6}

    # screenshot normalizes to JPEG, preserves metadata in TextContent, and uses 45s timeout.
    router.next_result = {
        "image_b64": _make_png_b64(),
        "mime_type": "image/png",
        "app": "Finder",
        "logical_width": 1280,
        "logical_height": 800,
        "scale_factor": 2,
    }
    shot_res = await by_name["desktop_gui_screenshot"].execute(
        "tc-2", by_name["desktop_gui_screenshot"].parameters(app="Finder")
    )
    assert not shot_res.is_error
    assert router.calls[-1]["timeout_ms"] == 45_000
    assert isinstance(shot_res.content[0], ImageContent)
    assert shot_res.content[0].media_type == "image/jpeg"
    assert isinstance(shot_res.content[1], TextContent)
    assert '"logical_width": 1280' in shot_res.content[1].text

    # type, press_key, scroll, focus_window, and coordinate click dispatch cleanly.
    router.next_result = {"ok": True}
    await by_name["desktop_gui_type"].execute(
        "tc-t", by_name["desktop_gui_type"].parameters(text="hello", ref="@e2")
    )
    assert router.calls[-1]["method"] == "type"
    await by_name["desktop_gui_press_key"].execute(
        "tc-k", by_name["desktop_gui_press_key"].parameters(key="cmd+s", app="Notes")
    )
    assert router.calls[-1]["method"] == "press_key"
    await by_name["desktop_gui_scroll"].execute(
        "tc-s", by_name["desktop_gui_scroll"].parameters(direction="down", amount=5, ref="@e4")
    )
    assert router.calls[-1]["method"] == "scroll"
    assert router.calls[-1]["params"] == {"direction": "down", "amount": 5, "ref": "@e4"}
    await by_name["desktop_gui_focus_window"].execute(
        "tc-f", by_name["desktop_gui_focus_window"].parameters(app="Notes")
    )
    assert router.calls[-1]["method"] == "focus_window"
    await by_name["desktop_gui_click"].execute(
        "tc-c", by_name["desktop_gui_click"].parameters(x=10, y=20, headed=True)
    )
    assert router.calls[-1]["params"] == {"x": 10, "y": 20, "headed": True}


@pytest.mark.asyncio
async def test_desktop_gui_validation_errors_and_capability_gate() -> None:
    router = _StubRouter()
    tools = make_desktop_gui_tools(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
        capabilities=_StubCapabilities(False),  # type: ignore[arg-type]
    )
    by_name = {t.name: t for t in tools}

    # Click cross-field validation.
    with pytest.raises(ValidationError):
        by_name["desktop_gui_click"].parameters()
    with pytest.raises(ValidationError):
        by_name["desktop_gui_click"].parameters(x=10)
    with pytest.raises(ValidationError):
        by_name["desktop_gui_click"].parameters(ref="@e1", x=10, y=20)
    with pytest.raises(ValidationError):
        by_name["desktop_gui_click"].parameters(x=1_000_000, y=10)

    # Whitespace-only, null-byte, leading-dash, and missing-ref identifiers rejected.
    with pytest.raises(ValidationError):
        by_name["desktop_gui_press_key"].parameters(key="   ")
    with pytest.raises(ValidationError):
        by_name["desktop_gui_press_key"].parameters(key="--flag")
    with pytest.raises(ValidationError):
        by_name["desktop_gui_focus_window"].parameters(app="   ")
    with pytest.raises(ValidationError):
        by_name["desktop_gui_snapshot"].parameters(app="-evil")
    with pytest.raises(ValidationError):
        by_name["desktop_gui_type"].parameters(text="hello")
    with pytest.raises(ValidationError):
        by_name["desktop_gui_type"].parameters(text="hi\x00there", ref="@e1")
    with pytest.raises(ValidationError):
        by_name["desktop_gui_type"].parameters(text="hello", ref="-e1")
    with pytest.raises(ValidationError):
        by_name["desktop_gui_scroll"].parameters(direction="down", amount=3)
    with pytest.raises(ValidationError):
        by_name["desktop_gui_scroll"].parameters(direction="down", ref="@e1\x00")

    # Non-vision model rejected without calling RPC.
    no_img = await by_name["desktop_gui_screenshot"].execute(
        "tc-noimg", by_name["desktop_gui_screenshot"].parameters()
    )
    assert no_img.is_error is True
    assert router.calls == []

    # Empty image_b64 and missing snapshot return is_error=True.
    vision_tools = {
        t.name: t
        for t in make_desktop_gui_tools(
            router=router,  # type: ignore[arg-type]
            device_id="ddev-1",
            run_id="run-1",
            conversation_id="conv-1",
            capabilities=_StubCapabilities(True),  # type: ignore[arg-type]
        )
    }
    router.next_result = {"image_b64": "   ", "mime_type": "image/png"}
    empty_shot = await vision_tools["desktop_gui_screenshot"].execute(
        "tc-es", vision_tools["desktop_gui_screenshot"].parameters()
    )
    assert empty_shot.is_error is True

    router.next_result = {}
    empty_snap = await vision_tools["desktop_gui_snapshot"].execute(
        "tc-esn", vision_tools["desktop_gui_snapshot"].parameters()
    )
    assert empty_snap.is_error is True

    # DesktopBridgeError and unexpected exceptions both return is_error=True.
    router.next_error = DesktopBridgeError("PERMISSION_DENIED", "GUI disabled")
    bridge_err = await vision_tools["desktop_gui_click"].execute(
        "tc-be", vision_tools["desktop_gui_click"].parameters(ref="@e1")
    )
    assert bridge_err.is_error is True
    assert isinstance(bridge_err.content[0], TextContent)
    assert "[PERMISSION_DENIED]" in bridge_err.content[0].text

    router.next_error = RuntimeError("redis socket closed")
    unexp_err = await vision_tools["desktop_gui_click"].execute(
        "tc-ue", vision_tools["desktop_gui_click"].parameters(ref="@e1")
    )
    assert unexp_err.is_error is True
    assert isinstance(unexp_err.content[0], TextContent)
    assert "[INTERNAL_ERROR]" in unexp_err.content[0].text


@pytest.mark.asyncio
async def test_desktop_gui_screenshot_catches_decompression_bomb(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    router = _StubRouter()
    tools = {
        t.name: t
        for t in make_desktop_gui_tools(
            router=router,  # type: ignore[arg-type]
            device_id="ddev-1",
            run_id="run-1",
            conversation_id="conv-1",
            capabilities=_StubCapabilities(True),  # type: ignore[arg-type]
        )
    }

    def _boom(*_args: Any, **_kwargs: Any) -> bytes:
        raise Image.DecompressionBombError("image exceeds limit")

    monkeypatch.setattr("cubeplex.tools.builtin.desktop_gui.resize_to_long_edge", _boom)
    router.next_result = {"image_b64": _make_png_b64(), "mime_type": "image/png"}
    res = await tools["desktop_gui_screenshot"].execute(
        "tc-bomb", tools["desktop_gui_screenshot"].parameters()
    )
    assert res.is_error is True
    assert isinstance(res.content[0], TextContent)
    assert "[INVALID_RESULT]" in res.content[0].text


@pytest.mark.asyncio
async def test_desktop_gui_snapshot_truncates_oversized_tree() -> None:
    router = _StubRouter()
    tools = {
        t.name: t
        for t in make_desktop_gui_tools(
            router=router,  # type: ignore[arg-type]
            device_id="ddev-1",
            run_id="run-1",
            conversation_id="conv-1",
        )
    }
    router.next_result = {"snapshot": "A" * (140 * 1024)}
    res = await tools["desktop_gui_snapshot"].execute(
        "tc-big", tools["desktop_gui_snapshot"].parameters()
    )
    assert not res.is_error
    assert isinstance(res.content[0], TextContent)
    assert "[truncated " in res.content[0].text
    assert len(res.content[0].text) < 132 * 1024
