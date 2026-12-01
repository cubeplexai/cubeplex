"""Byte-stream utility helpers."""

from __future__ import annotations

from collections.abc import AsyncIterator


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
