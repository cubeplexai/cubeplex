"""HTTP Range (206 Partial Content) parsing and streaming response helpers."""

from __future__ import annotations

import mimetypes
import posixpath
from collections.abc import AsyncIterator, Iterable
from contextlib import AsyncExitStack
from typing import TYPE_CHECKING

from botocore.exceptions import ClientError
from fastapi import Response, status
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

if TYPE_CHECKING:
    from cubeplex.objectstore.client import ObjectStoreClient

_EXTRA_MIME_TYPES: dict[str, str] = {
    ".mp4": "video/mp4",
    ".m4v": "video/x-m4v",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".aac": "audio/aac",
}


class RangeNotSatisfiableError(Exception):
    """Raised when a single HTTP byte-range is outside the resource bounds."""

    def __init__(self, total_size: int) -> None:
        self.total_size = total_size
        super().__init__(f"Requested range not satisfiable for size {total_size}")


def guess_media_type(filename: str, fallback: str | None = None) -> str:
    """Resolve an accurate MIME type from *filename*, with media fallbacks."""
    mime, _ = mimetypes.guess_type(filename)
    if mime:
        return mime
    ext = posixpath.splitext(filename)[1].lower()
    if ext in _EXTRA_MIME_TYPES:
        return _EXTRA_MIME_TYPES[ext]
    if fallback:
        return fallback
    return "application/octet-stream"


def parse_byte_range(range_header: str | None, total_size: int) -> tuple[int, int] | None:
    """Parse a single ``Range: bytes=...`` header into inclusive ``(start, end)``.

    Returns ``None`` when no Range header is present, the unit is not ``bytes``,
    or the header is multi-range / syntactically invalid (per RFC 9110).
    Raises ``RangeNotSatisfiableError`` when a valid single byte-range falls
    outside ``[0, total_size)``.
    """
    if not range_header:
        return None
    spec = range_header.strip()
    if not spec.lower().startswith("bytes="):
        return None
    range_set = spec[6:].strip()
    if not range_set or "," in range_set or "-" not in range_set:
        return None

    start_str, end_str = range_set.split("-", 1)
    start_str = start_str.strip()
    end_str = end_str.strip()

    if not start_str and not end_str:
        return None

    try:
        if not start_str:
            # Suffix-byte-range-spec: bytes=-N
            suffix = int(end_str)
            if suffix <= 0 or total_size <= 0:
                raise RangeNotSatisfiableError(total_size)
            start = max(0, total_size - suffix)
            return start, total_size - 1

        start = int(start_str)
        if start < 0:
            return None
        if total_size <= 0 or start >= total_size:
            raise RangeNotSatisfiableError(total_size)

        if not end_str:
            return start, total_size - 1

        end = int(end_str)
        if end < start:
            return None
        return start, min(end, total_size - 1)
    except ValueError:
        return None


def range_not_satisfiable_response(total_size: int) -> Response:
    """Build a ``416 Range Not Satisfiable`` response."""
    return Response(
        status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
        headers={
            "Content-Range": f"bytes */{total_size}",
            "Accept-Ranges": "bytes",
        },
    )


async def slice_byte_stream(
    stream: AsyncIterator[bytes],
    *,
    offset: int = 0,
    length: int | None = None,
) -> AsyncIterator[bytes]:
    """Slice *stream* to ``[offset, offset + length)`` in O(1) memory."""
    if length is not None and length <= 0:
        return

    skipped = 0
    remaining = length
    async for chunk in stream:
        if not chunk:
            continue
        if skipped < offset:
            need = offset - skipped
            if len(chunk) <= need:
                skipped += len(chunk)
                continue
            chunk = chunk[need:]
            skipped = offset

        if remaining is not None:
            if len(chunk) >= remaining:
                yield chunk[:remaining]
                return
            remaining -= len(chunk)
        yield chunk


def build_range_streaming_response(
    chunks: AsyncIterator[bytes],
    *,
    total_size: int,
    byte_range: tuple[int, int] | None,
    media_type: str,
    headers: dict[str, str] | None = None,
    background: BackgroundTask | None = None,
) -> StreamingResponse:
    """Construct a 200 or 206 ``StreamingResponse`` with Range headers."""
    resp_headers = dict(headers) if headers else {}
    resp_headers["Accept-Ranges"] = "bytes"

    if byte_range is not None:
        start, end = byte_range
        content_length = end - start + 1
        resp_headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"
        resp_headers["Content-Length"] = str(content_length)
        status_code = status.HTTP_206_PARTIAL_CONTENT
    else:
        resp_headers["Content-Length"] = str(total_size)
        status_code = status.HTTP_200_OK

    return StreamingResponse(
        chunks,
        status_code=status_code,
        media_type=media_type,
        headers=resp_headers,
        background=background,
    )


async def stream_objectstore_candidates(
    store: ObjectStoreClient,
    key_candidates: Iterable[str],
    *,
    filename: str,
    range_header: str | None,
    headers: dict[str, str] | None = None,
) -> Response:
    """Stream the first existing object key with HTTP Range (206) support.

    Raises ``FileNotFoundError`` when none of *key_candidates* exist.
    """
    matched_key: str | None = None
    total_size = 0
    stored_content_type = "application/octet-stream"

    for key in key_candidates:
        try:
            total_size, stored_content_type = await store.head_object(key)
            matched_key = key
            break
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code", "") not in ("NoSuchKey", "404"):
                raise

    if matched_key is None:
        raise FileNotFoundError(filename)

    media_type = guess_media_type(filename, fallback=stored_content_type)

    try:
        byte_range = parse_byte_range(range_header, total_size)
    except RangeNotSatisfiableError as exc:
        return range_not_satisfiable_response(exc.total_size)

    if total_size == 0:
        resp_headers = dict(headers) if headers else {}
        resp_headers["Accept-Ranges"] = "bytes"
        resp_headers["Content-Length"] = "0"
        return Response(
            content=b"",
            status_code=status.HTTP_200_OK,
            media_type=media_type,
            headers=resp_headers,
        )

    stack = AsyncExitStack()
    streaming = False
    try:
        raw_chunks, _, _ = await stack.enter_async_context(
            store.stream_object(matched_key, byte_range=byte_range)
        )

        async def _chunks() -> AsyncIterator[bytes]:
            try:
                async for chunk in raw_chunks:
                    yield chunk
            finally:
                await stack.aclose()

        response = build_range_streaming_response(
            _chunks(),
            total_size=total_size,
            byte_range=byte_range,
            media_type=media_type,
            headers=headers,
            background=BackgroundTask(stack.aclose),
        )
        streaming = True
        return response
    finally:
        if not streaming:
            await stack.aclose()
