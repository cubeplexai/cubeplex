"""Stdlib forwarder: path rewrite and which headers leave the sandbox."""

from __future__ import annotations

import importlib.util
from pathlib import Path

_PATH = (
    Path(__file__).resolve().parents[3]
    / "deploy"
    / "kubernetes"
    / "charts"
    / "cubeplex"
    / "files"
    / "egress"
    / "context_forward.py"
)


def _load():
    spec = importlib.util.spec_from_file_location("context_forward", _PATH.resolve())
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_dispatch_url_replaces_only_the_exchange_suffix() -> None:
    forward = _load()
    parts = forward.dispatch_url("https://exchange.internal:8443/api/v1/internal/egress/exchange")
    assert parts.scheme == "https"
    assert parts.hostname == "exchange.internal"
    assert parts.port == 8443
    assert parts.path == "/api/v1/internal/context/dispatch"


def test_dev_headers_are_added_only_when_both_are_set(monkeypatch) -> None:
    forward = _load()
    inbound = {"x-codemode-nonce": "n", "x-codemode-command-id": "c", "authorization": "drop"}
    assert forward._forward_headers(inbound) == {
        "x-codemode-nonce": "n",
        "x-codemode-command-id": "c",
    }
    monkeypatch.setenv("EGRESS_DEV_TOKEN", "tok")
    monkeypatch.setenv("EGRESS_DEV_SANDBOX_ID", "sbx")
    forwarded = forward._forward_headers(inbound)
    assert forwarded["x-egress-dev-token"] == "tok"
    assert forwarded["x-egress-sandbox-id"] == "sbx"
    assert "authorization" not in forwarded


def test_oversized_body_is_rejected_before_it_is_read() -> None:
    forward = _load()
    read = {"called": False}

    class _Handler(forward._Handler):
        def __init__(self) -> None:
            self.headers = {"content-length": str(forward._MAX_BODY_BYTES + 1)}
            self.rfile = self
            self.sent: tuple[int, bytes] | None = None

        def read(self, length: int) -> bytes:
            del length
            read["called"] = True
            return b""

        def _send(
            self, status_code: int, payload: bytes, content_type: str = "application/json"
        ) -> None:
            del content_type
            self.sent = (status_code, payload)

    handler = _Handler()
    handler.do_POST()
    assert read["called"] is False
    assert handler.sent is not None
    assert handler.sent[0] == 413


def test_negative_content_length_is_rejected_before_it_is_read() -> None:
    forward = _load()
    read = {"called": False}

    class _Handler(forward._Handler):
        def __init__(self) -> None:
            self.headers = {"content-length": "-1"}
            self.rfile = self
            self.sent: tuple[int, bytes] | None = None

        def read(self, length: int) -> bytes:
            del length
            read["called"] = True
            return b""

        def _send(
            self, status_code: int, payload: bytes, content_type: str = "application/json"
        ) -> None:
            del content_type
            self.sent = (status_code, payload)

    handler = _Handler()
    handler.do_POST()
    assert read["called"] is False
    assert handler.sent is not None
    assert handler.sent[0] == 400


def test_unparseable_content_length_is_treated_as_empty() -> None:
    forward = _load()

    class _Handler(forward._Handler):
        def __init__(self) -> None:
            self.headers = {"content-length": "nope"}
            self.sent: int | None = None

        def _send(
            self,
            status_code: int,
            payload: bytes,
            content_type: str = "application/json",
        ) -> None:
            del payload, content_type
            self.sent = status_code

    handler = _Handler()
    monkey_target = handler
    # An empty body still tries the upstream. A missing exchange URL is the
    # failure we can assert without opening a socket.
    try:
        monkey_target.do_POST()
    except KeyError as exc:
        assert str(exc) == "'EGRESS_EXCHANGE_URL'"
    else:
        raise AssertionError("expected the forwarder to look up the exchange URL")
