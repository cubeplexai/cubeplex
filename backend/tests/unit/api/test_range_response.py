"""Unit tests for HTTP Range parsing, slicing, and media MIME detection."""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest

from cubeplex.api.range_response import (
    RangeNotSatisfiableError,
    guess_media_type,
    parse_byte_range,
    slice_byte_stream,
)


def test_parse_byte_range_none_and_non_bytes() -> None:
    assert parse_byte_range(None, 100) is None
    assert parse_byte_range("", 100) is None
    assert parse_byte_range("items=0-5", 100) is None
    assert parse_byte_range("bytes=0-1, 4-5", 100) is None


def test_parse_byte_range_safari_probe_and_seeks() -> None:
    assert parse_byte_range("bytes=0-1", 100) == (0, 1)
    assert parse_byte_range("bytes=0-1", 1) == (0, 0)
    assert parse_byte_range("bytes=10-19", 100) == (10, 19)
    assert parse_byte_range("bytes=90-999", 100) == (90, 99)
    assert parse_byte_range("bytes=50-", 100) == (50, 99)
    assert parse_byte_range("bytes=-10", 100) == (90, 99)
    assert parse_byte_range("bytes=-500", 100) == (0, 99)


def test_parse_byte_range_out_of_bounds_raises_416() -> None:
    with pytest.raises(RangeNotSatisfiableError) as exc_info:
        parse_byte_range("bytes=100-", 100)
    assert exc_info.value.total_size == 100

    with pytest.raises(RangeNotSatisfiableError):
        parse_byte_range("bytes=0-1", 0)

    with pytest.raises(RangeNotSatisfiableError):
        parse_byte_range("bytes=-0", 100)


def test_guess_media_type_video_fallbacks() -> None:
    assert guess_media_type("clip.mp4") == "video/mp4"
    assert guess_media_type("clip.mov") == "video/quicktime"
    assert guess_media_type("clip.webm") == "video/webm"
    assert guess_media_type("clip.mkv") in {"video/matroska", "video/x-matroska"}
    assert guess_media_type("unknown.xyz123", fallback="video/mp4") == "video/mp4"


@pytest.mark.asyncio
async def test_slice_byte_stream_across_chunks() -> None:
    async def _gen() -> AsyncIterator[bytes]:
        yield b"0123"
        yield b"4567"
        yield b"89ab"

    out = b"".join([chunk async for chunk in slice_byte_stream(_gen(), offset=2, length=7)])
    assert out == b"2345678"
