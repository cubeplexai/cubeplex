"""HTTP client for the local context forwarder. Stdlib only, no retries."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any

_DEFAULT_URL = "http://127.0.0.1:8319"


class ContextError(Exception):
    """The bridge rejected the call or never answered."""

    def __init__(self, status: int, message: str) -> None:
        self.status = status
        super().__init__(message)


def bridge_url() -> str:
    return os.environ.get("CUBEPLEX_BRIDGE_URL", _DEFAULT_URL).rstrip("/")


def credentials() -> tuple[str, str]:
    command_id = os.environ.get("CUBEPLEX_COMMAND_ID", "")
    nonce = os.environ.get("CUBEPLEX_COMMAND_NONCE", "")
    if not command_id or not nonce:
        raise ContextError(401, "this process was not started as a managed command")
    return command_id, nonce


def post(
    action: str, *, tool_name: str | None = None, arguments: dict[str, Any] | None = None
) -> Any:
    """One request. Transport and HTTP failures raise; nothing is retried."""
    command_id, nonce = credentials()
    body = json.dumps(
        {"action": action, "tool_name": tool_name, "arguments": arguments or {}},
        separators=(",", ":"),
    ).encode()
    request = urllib.request.Request(
        f"{bridge_url()}/dispatch",
        data=body,
        method="POST",
        headers={
            "content-type": "application/json",
            "x-codemode-command-id": command_id,
            "x-codemode-nonce": nonce,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = json.loads(response.read().decode())
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode(errors="replace")
        try:
            message = json.loads(detail).get("detail", detail)
        except (TypeError, ValueError):
            message = detail or exc.reason
        raise ContextError(exc.code, str(message)) from None
    except (OSError, urllib.error.URLError, ValueError) as exc:
        raise ContextError(502, f"context bridge unavailable: {exc}") from None
    if not isinstance(payload, dict) or payload.get("success") is not True:
        raise ContextError(502, str(payload.get("error") if isinstance(payload, dict) else payload))
    return payload.get("result")
