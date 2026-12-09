"""Unit tests for video artifact thumbnail helpers."""

from __future__ import annotations

import io
from unittest.mock import AsyncMock

import pytest
from PIL import Image

from cubeplex.objectstore.artifact_paths import (
    artifact_root_prefix,
    artifact_thumbnail_key,
    artifact_version_prefix,
)
from cubeplex.sandbox.base import ExecuteResult
from cubeplex.services.artifact_registration import (
    _extract_video_thumbnail_from_sandbox,
    is_video_artifact,
)


def _make_sample_jpeg_bytes(width: int = 1280, height: int = 720) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color=(30, 120, 210)).save(buf, format="JPEG")
    return buf.getvalue()


class TestIsVideoArtifact:
    def test_detects_by_artifact_type(self) -> None:
        assert is_video_artifact(artifact_type="video", mime_type=None, path="/workspace/out")

    def test_detects_by_mime_type(self) -> None:
        assert is_video_artifact(
            artifact_type="file", mime_type="video/mp4", path="/workspace/clip"
        )

    @pytest.mark.parametrize("ext", [".mp4", ".webm", ".mov", ".avi", ".mkv", ".ogv", ".m4v"])
    def test_detects_by_extension(self, ext: str) -> None:
        assert is_video_artifact(artifact_type="file", mime_type=None, path=f"/workspace/demo{ext}")

    def test_detects_by_entry_file_extension(self) -> None:
        assert is_video_artifact(
            artifact_type="file",
            mime_type=None,
            path="/workspace/bundle",
            entry_file="intro.MP4",
        )

    def test_ignores_non_video(self) -> None:
        assert not is_video_artifact(
            artifact_type="image", mime_type="image/png", path="/workspace/chart.png"
        )
        assert not is_video_artifact(
            artifact_type="document", mime_type="text/markdown", path="/workspace/report.md"
        )


def test_artifact_thumbnail_key_is_under_root_and_outside_version_files() -> None:
    key = artifact_thumbnail_key("art-123", 2)
    assert key.startswith(artifact_root_prefix("art-123"))
    assert not key.startswith(artifact_version_prefix("art-123", 2))
    assert key.endswith("v2.webp")


class TestExtractVideoThumbnailFromSandbox:
    @pytest.mark.asyncio
    async def test_extracts_resizes_and_cleans_up_temp_file(self) -> None:
        sandbox = AsyncMock()
        sandbox.execute.return_value = ExecuteResult(output="", exit_code=0)
        sample_jpg = _make_sample_jpeg_bytes(1920, 1080)
        sandbox.download.return_value = [("/tmp/fake.jpg", sample_jpg)]

        thumb = await _extract_video_thumbnail_from_sandbox(sandbox, "/workspace/demo.mp4")

        assert thumb is not None
        with Image.open(io.BytesIO(thumb)) as img:
            assert img.format == "WEBP"
            assert max(img.size) <= 720

        # Verify ffmpeg command and cleanup rm -f were executed
        assert sandbox.execute.await_count == 2
        extract_cmd = sandbox.execute.await_args_list[0].args[0]
        cleanup_cmd = sandbox.execute.await_args_list[1].args[0]
        assert "ffmpeg" in extract_cmd
        assert "/workspace/demo.mp4" in extract_cmd
        assert cleanup_cmd.startswith("rm -f ")

    @pytest.mark.asyncio
    async def test_returns_none_when_ffmpeg_fails(self) -> None:
        sandbox = AsyncMock()
        sandbox.execute.return_value = ExecuteResult(output="ffmpeg: not found", exit_code=127)

        thumb = await _extract_video_thumbnail_from_sandbox(sandbox, "/workspace/demo.mp4")

        assert thumb is None
        sandbox.download.assert_not_awaited()
        # Still cleans up temp path
        assert sandbox.execute.await_count == 2
