"""Shared artifact registration helper.

Extracts the create-or-version-and-upload logic from the ``save_artifact``
middleware tool so other callers (e.g. ``generate_image``) can reuse it.
"""

from __future__ import annotations

import mimetypes
import posixpath
import shlex
import uuid

from loguru import logger

from cubeplex.models.artifact import Artifact
from cubeplex.objectstore.artifact_paths import artifact_thumbnail_key, artifact_version_prefix
from cubeplex.sandbox.base import Sandbox
from cubeplex.services.attachments import _make_thumbnail

VIDEO_EXTENSIONS = frozenset({".mp4", ".webm", ".mov", ".avi", ".mkv", ".ogv", ".m4v"})
VIDEO_THUMBNAIL_MAX_LONG_EDGE = 720
VIDEO_THUMBNAIL_QUALITY = 80


def is_video_artifact(
    *,
    artifact_type: str,
    mime_type: str | None,
    path: str,
    entry_file: str | None = None,
) -> bool:
    """Return True when the artifact represents a video file."""
    if artifact_type == "video":
        return True
    if mime_type and mime_type.startswith("video/"):
        return True
    target = entry_file if entry_file else path
    _, ext = posixpath.splitext(target)
    return ext.lower() in VIDEO_EXTENSIONS


async def _resolve_sandbox_video_path(
    sandbox: Sandbox,
    path: str,
    entry_file: str | None,
) -> str:
    """Return the sandbox path to the video file itself."""
    if entry_file:
        is_dir = await sandbox.execute(f"test -d {shlex.quote(path)}")
        if is_dir.exit_code == 0:
            return posixpath.join(path, entry_file)
    return path


async def _extract_video_thumbnail_from_sandbox(
    sandbox: Sandbox,
    video_path: str,
) -> bytes | None:
    """Extract a representative frame in the sandbox via ffmpeg and encode as WebP.

    Tries t=1s first (to skip black intro frames) and falls back to the first
    frame for very short clips. Returns ``None`` on any failure so artifact
    registration never fails due to thumbnail generation.
    """
    tmp_path = f"/tmp/cubeplex-art-thumb-{uuid.uuid4().hex}.jpg"
    quoted_video = shlex.quote(video_path)
    quoted_tmp = shlex.quote(tmp_path)
    cmd = (
        f"ffmpeg -y -v error -ss 00:00:01 -i {quoted_video} -frames:v 1 -q:v 2 {quoted_tmp} "
        f"&& test -s {quoted_tmp} "
        f"|| (ffmpeg -y -v error -i {quoted_video} -frames:v 1 -q:v 2 {quoted_tmp} "
        f"&& test -s {quoted_tmp})"
    )
    try:
        res = await sandbox.execute(cmd, timeout=30)
        if res.exit_code is not None and res.exit_code != 0:
            logger.debug(
                "ffmpeg thumbnail extraction failed for {} (exit={}): {}",
                video_path,
                res.exit_code,
                res.output,
            )
            return None
        downloaded = await sandbox.download([tmp_path])
        if not downloaded or not downloaded[0][1]:
            return None
        raw_frame = downloaded[0][1]
        return _make_thumbnail(
            raw_frame,
            max_long_edge=VIDEO_THUMBNAIL_MAX_LONG_EDGE,
            quality=VIDEO_THUMBNAIL_QUALITY,
        )
    except Exception:
        logger.warning("Failed to extract video thumbnail for {} (non-fatal)", video_path)
        return None
    finally:
        try:
            await sandbox.execute(f"rm -f {quoted_tmp}", timeout=10)
        except Exception:
            pass


async def register_artifact_from_sandbox(
    *,
    sandbox: Sandbox,
    conversation_id: str,
    org_id: str,
    workspace_id: str,
    name: str,
    artifact_type: str,
    path: str,
    entry_file: str | None = None,
    description: str | None = None,
    mime_type: str | None = None,
    artifact_id: str | None = None,
) -> Artifact:
    """Register a sandbox path as an artifact (create or version-bump).

    Raises ``FileNotFoundError`` if ``path`` does not exist in the sandbox.
    The object-storage upload is non-fatal: errors are logged and swallowed.
    """
    result = await sandbox.execute(f"test -e {shlex.quote(path)}")
    if result.exit_code is not None and result.exit_code != 0:
        raise FileNotFoundError(f"Path not found in sandbox: {path}")

    if mime_type is None:
        target = entry_file if entry_file else path
        mime_type, _ = mimetypes.guess_type(target)

    from cubeplex.db.engine import async_session_maker
    from cubeplex.repositories import ArtifactRepository, ArtifactVersionRepository

    async with async_session_maker() as session:
        repo = ArtifactRepository(session, org_id=org_id, workspace_id=workspace_id)
        version_repo = ArtifactVersionRepository(session, org_id=org_id, workspace_id=workspace_id)

        if not artifact_id:
            existing = await repo.find_by_path(conversation_id, path)
            if existing:
                artifact_id = existing.id
                logger.info(
                    "Auto-matched artifact by path: id={}, path={}",
                    artifact_id,
                    path,
                )

        if artifact_id:
            existing = await repo.get_by_id(artifact_id)
            if existing is None:
                raise ValueError(f"Artifact not found: {artifact_id}")
            if existing.conversation_id != conversation_id:
                raise ValueError(f"Artifact belongs to another conversation: {artifact_id}")
            artifact = await repo.update(
                artifact_id,
                name=name,
                artifact_type=artifact_type,
                path=path,
                entry_file=entry_file,
                mime_type=mime_type,
                description=description,
            )
            if artifact is None:
                raise ValueError(f"Artifact not found: {artifact_id}")
        else:
            artifact = await repo.create(
                conversation_id=conversation_id,
                name=name,
                artifact_type=artifact_type,
                path=path,
                entry_file=entry_file,
                mime_type=mime_type,
                description=description,
            )

        await version_repo.create(
            artifact_id=artifact.id,
            version=artifact.version,
            name=name,
            description=description,
            path=path,
            entry_file=entry_file,
            mime_type=mime_type,
        )

    try:
        from cubeplex.objectstore import get_objectstore_client

        store = get_objectstore_client()
        key_prefix = artifact_version_prefix(artifact.id, artifact.version)
        await store.upload_from_sandbox(sandbox, path, key_prefix)
    except Exception:
        logger.exception("Failed to upload artifact {} to object storage (non-fatal)", artifact.id)

    if is_video_artifact(
        artifact_type=artifact.artifact_type,
        mime_type=artifact.mime_type,
        path=artifact.path,
        entry_file=artifact.entry_file,
    ):
        try:
            video_path = await _resolve_sandbox_video_path(
                sandbox, artifact.path, artifact.entry_file
            )
            thumb_bytes = await _extract_video_thumbnail_from_sandbox(sandbox, video_path)
            if thumb_bytes:
                from cubeplex.objectstore import get_objectstore_client

                store = get_objectstore_client()
                thumb_key = artifact_thumbnail_key(artifact.id, artifact.version)
                await store.upload_file(thumb_key, thumb_bytes, content_type="image/webp")
                async with async_session_maker() as session:
                    repo = ArtifactRepository(session, org_id=org_id, workspace_id=workspace_id)
                    await repo.set_thumbnail_key(
                        artifact.id,
                        version=artifact.version,
                        thumbnail_object_key=thumb_key,
                    )
                artifact.thumbnail_object_key = thumb_key
        except Exception:
            logger.exception(
                "Failed to generate/upload thumbnail for video artifact {} (non-fatal)",
                artifact.id,
            )

    return artifact
