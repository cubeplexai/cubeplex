"""Unit tests for desktop_browser_* builtin tools."""

from __future__ import annotations

from typing import Any

import pytest
from cubeloop.providers.base import ImageContent, TextContent

from cubeplex.desktop.registry import DesktopBridgeError
from cubeplex.tools.builtin.desktop_browser import make_desktop_browser_tools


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
async def test_desktop_browser_tools_order_dispatch_and_errors() -> None:
    router = _StubRouter()
    tools = make_desktop_browser_tools(
        router=router,  # type: ignore[arg-type]
        device_id="ddev-1",
        run_id="run-1",
        conversation_id="conv-1",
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

    # Screenshot returns ImageContent.
    router.next_result = {
        "image_b64": "iVBORw0KGgo=",
        "mime_type": "image/png",
        "url": "https://example.com",
    }
    shot_args = by_name["desktop_browser_screenshot"].parameters()
    shot_res = await by_name["desktop_browser_screenshot"].execute("tc-2", shot_args)
    assert isinstance(shot_res.content[0], ImageContent)
    assert shot_res.content[0].source == "iVBORw0KGgo="

    # Unauthorized tab error surfaces cleanly as is_error=True without raising.
    router.next_error = DesktopBridgeError("TAB_NOT_AUTHORIZED", "Tab not approved by user")
    click_args = by_name["desktop_browser_click"].parameters(ref="e1", tab_id="tab-99")
    err_res = await by_name["desktop_browser_click"].execute("tc-3", click_args)
    assert err_res.is_error is True
    assert isinstance(err_res.content[0], TextContent)
    assert "[TAB_NOT_AUTHORIZED]" in err_res.content[0].text
