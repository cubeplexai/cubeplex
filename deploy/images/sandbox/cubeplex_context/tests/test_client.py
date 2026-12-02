"""SDK client behavior with a local handler standing in for the forwarder."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from cubeplex_context import _client
from cubeplex_context.llm import classify, generate
from cubeplex_context import tools
from cubeplex_context.tools import call, describe, list_tools


class _Handler(BaseHTTPRequestHandler):
    seen: dict[str, object] = {}
    status_code = 200
    body = b'{"success":true,"result":{"ok":true}}'

    def do_POST(self) -> None:  # noqa: N802 - stdlib name
        length = int(self.headers.get("content-length", "0"))
        _Handler.seen = {
            "path": self.path,
            "command": self.headers.get("x-codemode-command-id"),
            "nonce": self.headers.get("x-codemode-nonce"),
            "payload": json.loads(self.rfile.read(length).decode()),
        }
        payload = _Handler.body
        self.send_response(_Handler.status_code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt: str, *args: object) -> None:
        return


@pytest.fixture
def bridge(monkeypatch: pytest.MonkeyPatch):
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    monkeypatch.setenv("CUBEPLEX_BRIDGE_URL", f"http://{host}:{port}")
    monkeypatch.setenv("CUBEPLEX_COMMAND_ID", "cmd_1")
    monkeypatch.setenv("CUBEPLEX_COMMAND_NONCE", "nonce_1")
    _Handler.seen = {}
    _Handler.status_code = 200
    _Handler.body = b'{"success":true,"result":{"ok":true}}'
    yield server
    server.shutdown()


def test_post_sends_credentials_and_body(bridge: ThreadingHTTPServer) -> None:
    del bridge
    assert _client.post("tool_list") == {"ok": True}
    assert _Handler.seen["path"] == "/dispatch"
    assert _Handler.seen["command"] == "cmd_1"
    assert _Handler.seen["nonce"] == "nonce_1"
    assert _Handler.seen["payload"] == {"action": "tool_list", "tool_name": None, "arguments": {}}


def test_missing_nonce_fails_before_any_request(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CUBEPLEX_COMMAND_ID", raising=False)
    monkeypatch.delenv("CUBEPLEX_COMMAND_NONCE", raising=False)
    with pytest.raises(_client.ContextError) as caught:
        _client.post("tool_list")
    assert caught.value.status == 401


def test_http_error_is_not_retried(bridge: ThreadingHTTPServer) -> None:
    del bridge
    _Handler.status_code = 403
    _Handler.body = b'{"detail":"tool is not allowed"}'
    with pytest.raises(_client.ContextError) as caught:
        call("execute", command="rm -rf /")
    assert caught.value.status == 403
    assert "not allowed" in str(caught.value)


def test_tool_and_llm_actions(bridge: ThreadingHTTPServer) -> None:
    del bridge
    _Handler.body = b'{"success":true,"result":[{"name":"read"}]}'
    assert list_tools() == [{"name": "read"}]

    _Handler.body = b'{"success":true,"result":{"name":"read","parameters":{}}}'
    assert describe("read")["name"] == "read"

    _Handler.body = b'{"success":true,"result":"answer"}'
    assert generate("hi", system="be brief", max_tokens=16) == "answer"
    assert _Handler.seen["payload"]["action"] == "llm_generate"
    assert _Handler.seen["payload"]["arguments"] == {
        "prompt": "hi",
        "system": "be brief",
        "max_tokens": 16,
    }

    assert classify("hello", ["greeting", "other"]) == "answer"
    assert _Handler.seen["payload"]["action"] == "llm_classify"
    assert _Handler.seen["payload"]["arguments"]["labels"] == ["greeting", "other"]


def test_dynamic_calls_post_the_tool_name(bridge: ThreadingHTTPServer) -> None:
    del bridge
    _Handler.body = b'{"success":true,"result":[1]}'
    assert tools.linear__list_issues(team="CORE", limit=50) == [1]
    assert _Handler.seen["payload"]["action"] == "tool_call"
    assert _Handler.seen["payload"]["tool_name"] == "linear__list_issues"
    assert _Handler.seen["payload"]["arguments"] == {"team": "CORE", "limit": 50}

    assert tools["notion__query-database"](database_id="db_123") == [1]
    assert _Handler.seen["payload"]["tool_name"] == "notion__query-database"

    with pytest.raises(AttributeError):
        tools._client  # noqa: B018 - the access itself must fail


def test_unsuccessful_body_raises(bridge: ThreadingHTTPServer) -> None:
    del bridge
    _Handler.body = b'{"success":false,"error":"timed out"}'
    with pytest.raises(_client.ContextError, match="timed out"):
        list_tools()
