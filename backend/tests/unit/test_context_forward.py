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
