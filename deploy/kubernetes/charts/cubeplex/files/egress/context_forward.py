"""Forward sandbox context calls from localhost to the exchange listener.

The sandbox process calls 127.0.0.1:8319 in plaintext. This process holds the
mTLS client certificate, so it is the only place that can reach the exchange
listener. Stdlib only: the sidecar interpreter has no third-party packages.
"""

from __future__ import annotations

import http.client
import os
import ssl
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_LISTEN = ("127.0.0.1", 8319)
# A sandbox script chooses Content-Length. Cap the read so one call cannot
# allocate an unbounded buffer in the memory-constrained sidecar.
_MAX_BODY_BYTES = 4 * 1024 * 1024
_FORWARD_HEADERS = ("x-codemode-command-id", "x-codemode-nonce", "content-type")
_CLIENT_CERT = ("/etc/egress-client/tls.crt", "/etc/egress-client/tls.key")
_EXCHANGE_CA = "/etc/egress-client/exchange-ca.pem"


def dispatch_url(exchange_url: str) -> urllib.parse.SplitResult:
    """Same host as the exchange, path replaced with the context route."""
    parts = urllib.parse.urlsplit(exchange_url)
    base = parts.path.rsplit("/internal/egress/exchange", 1)[0]
    return parts._replace(path=f"{base}/internal/context/dispatch", query="", fragment="")


def _connection(parts: urllib.parse.SplitResult) -> http.client.HTTPConnection:
    host = parts.hostname or "localhost"
    if parts.scheme == "https":
        ctx = ssl.create_default_context(cafile=_EXCHANGE_CA)
        if os.path.exists(_CLIENT_CERT[0]):
            ctx.load_cert_chain(certfile=_CLIENT_CERT[0], keyfile=_CLIENT_CERT[1])
        return http.client.HTTPSConnection(host, parts.port or 443, context=ctx, timeout=30)
    return http.client.HTTPConnection(host, parts.port or 80, timeout=30)


def _forward_headers(inbound: dict[str, str]) -> dict[str, str]:
    headers = {name: inbound[name] for name in _FORWARD_HEADERS if name in inbound}
    token = os.environ.get("EGRESS_DEV_TOKEN")
    sandbox_id = os.environ.get("EGRESS_DEV_SANDBOX_ID")
    if token and sandbox_id:
        headers["x-egress-dev-token"] = token
        headers["x-egress-sandbox-id"] = sandbox_id
    return headers


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self) -> None:  # noqa: N802 — stdlib handler name
        try:
            length = int(self.headers.get("content-length", "0") or "0")
        except ValueError:
            length = 0
        if length < 0:
            self._send(400, b'{"success":false,"error":"invalid content-length"}')
            return
        if length > _MAX_BODY_BYTES:
            self._send(413, b'{"success":false,"error":"request body too large"}')
            return
        body = self.rfile.read(length) if length > 0 else b""
        target = dispatch_url(os.environ["EGRESS_EXCHANGE_URL"])
        try:
            conn = _connection(target)
            try:
                conn.request(
                    "POST",
                    target.path,
                    body=body,
                    headers=_forward_headers({k.lower(): v for k, v in self.headers.items()}),
                )
                upstream = conn.getresponse()
                payload = upstream.read()
                status_code = upstream.status
                content_type = upstream.headers.get("content-type", "application/json")
            finally:
                conn.close()
        except (OSError, ValueError):
            self._send(502, b'{"success":false,"error":"upstream unavailable"}')
            return
        self._send(status_code, payload, content_type)

    def log_message(self, fmt: str, *args: object) -> None:
        return

    def _send(
        self, status_code: int, payload: bytes, content_type: str = "application/json"
    ) -> None:
        self.send_response(status_code)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def serve() -> None:
    ThreadingHTTPServer(_LISTEN, _Handler).serve_forever()


def start_in_background() -> threading.Thread:
    thread = threading.Thread(target=serve, name="codemode-forward", daemon=True)
    thread.start()
    return thread


if __name__ == "__main__":
    serve()
