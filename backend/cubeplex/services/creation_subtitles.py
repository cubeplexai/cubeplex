"""Strict sequential SRT for Studio exports. WebVTT uses a separate parser."""

from __future__ import annotations

import html
import re
import unicodedata

_TIMESTAMP = r"[0-9]{2,}:[0-5][0-9]:[0-5][0-9],[0-9]{3}"
_TIMING = re.compile(rf"({_TIMESTAMP})[ \t]+-->[ \t]+({_TIMESTAMP})")
_TAGS = re.compile(r"<[^<>]*>|\{\\[^{}]*\}")


def _ms(stamp: str) -> int:
    h, m, s, ms = map(int, re.split("[:,]", stamp))
    return ((h * 60 + m) * 60 + s) * 1000 + ms


def validate_srt(text: str, duration_ms: int | None = None) -> int:
    """Return cue count or raise ValueError. Cue intervals are half-open.

    Accept UTF-8 text with optional BOM and LF, CRLF or CR line endings.
    Require identifiers 1..N, comma milliseconds and visible content.
    No guessed time extension is allowed when the duration is supplied.
    """
    if duration_ms is not None and (type(duration_ms) is not int or duration_ms <= 0):
        raise ValueError("SRT duration_ms must be a positive integer")
    if not isinstance(text, str):
        raise ValueError("SRT input must be decoded text")
    text = text.removeprefix("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    if any(
        ch not in "\t\n" and unicodedata.category(ch) in {"Cc", "Cs", "Zl", "Zp"} for ch in text
    ):
        raise ValueError("SRT contains an invalid control character")
    blocks = re.split(r"\n(?:[ \t]*\n)+", text.strip(" \n\t"))
    previous = 0
    for number, block in enumerate(blocks, 1):
        lines = block.split("\n")
        if len(lines) < 3 or lines[0].strip() != str(number):
            raise ValueError(f"SRT cue {number}: expected sequential ID, timing and text")
        match = _TIMING.fullmatch(lines[1].strip())
        if match is None:
            raise ValueError(f"SRT cue {number}: use HH:MM:SS,mmm --> HH:MM:SS,mmm")
        start, end = (_ms(stamp) for stamp in match.groups())
        if start >= end:
            raise ValueError(f"SRT cue {number}: end must be later than start")
        if start < previous:
            raise ValueError(
                f"SRT cue {number}: overlap or out of order, start {start} ms "
                f"before previous end {previous} ms. Retime consecutive cues or "
                "combine simultaneous lines in one cue."
            )
        if duration_ms is not None and end > duration_ms:
            raise ValueError(f"SRT cue {number}: end {end} ms exceeds video {duration_ms} ms")
        body = "\n".join(lines[2:])
        if "-->" in body:
            raise ValueError(
                f"SRT cue {number}: unexpected timing arrow, separate cues with a blank line"
            )
        visible = html.unescape(_TAGS.sub("", body))
        if not any(not ch.isspace() and unicodedata.category(ch) != "Cf" for ch in visible):
            raise ValueError(f"SRT cue {number}: empty subtitle text")
        previous = end
    return len(blocks)
