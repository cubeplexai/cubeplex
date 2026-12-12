"""Unit tests for desktop_gui_* builtin tools."""

from __future__ import annotations

from typing import Any

import pytest
from cubeloop.providers.base import ImageContent, TextContent

from cubeplex.desktop.registry import DesktopBridgeError
from cubeplex.tools.builtin.desktop_gui import make_desktop_gui_tools


class _StubRouter:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.next_result: dict[str, Any] = {}
        self.next_error: DesktopBridgeError | None = None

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


@pytest.mark.asyncio
async def test_desktop_gui_tools_order_dispatch_and_errors() -> None:
    router = _StubRouter()
    tools = make_desktop_gui_tools(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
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
    by_name = {t.name: t for t in tools}

    router.next_result = {"snapshot": "@e1 button 'OK'\n@e2 textfield 'Search'"}
    snap_args = by_name["desktop_gui_snapshot"].parameters(app="Finder")
    snap_res = await by_name["desktop_gui_snapshot"].execute("tc-1", snap_args)
    assert not snap_res.is_error
    assert isinstance(snap_res.content[0], TextContent)
    assert "@e1 button 'OK'" in snap_res.content[0].text
    assert router.calls[-1]["namespace"] == "gui"
    assert router.calls[-1]["method"] == "snapshot"

    router.next_result = {"image_b64": "iVBORw0KGgo=", "mime_type": "image/png"}
    shot_args = by_name["desktop_gui_screenshot"].parameters(app="Finder")
    shot_res = await by_name["desktop_gui_screenshot"].execute("tc-2", shot_args)
    assert isinstance(shot_res.content[0], ImageContent)
    assert shot_res.content[0].source == "iVBORw0KGgo="

    router.next_error = DesktopBridgeError("PERMISSION_DENIED", "Accessibility permission missing")
    click_args = by_name["desktop_gui_click"].parameters(ref="@e1", app="Finder")
    err_res = await by_name["desktop_gui_click"].execute("tc-3", click_args)
    assert err_res.is_error is True
    assert isinstance(err_res.content[0], TextContent)
    assert "[PERMISSION_DENIED]" in err_res.content[0].text
