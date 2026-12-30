"""Deny duplicate bytes across versions. Never grants access or changes a version."""

import json
import re

from cubeplex.services import creation_project as p


async def reject_reused(row, sha256):
    if not isinstance(sha256, str) or not re.fullmatch("[0-9a-f]{64}", sha256):
        raise p.ProjectError("project_invalid_digest")
    base = p._base(row)
    owner = p._owner(row)
    visited = set()
    ids = {row.id}
    conversations = {row.conversation_id}
    while base:
        if base in visited:
            raise p.ProjectError("project_cycle")
        visited.add(base)
        doc = json.loads(await p._read(p._prefix(row), base.removeprefix("snap-")))
        source = await p._lookup(doc["conversation_id"])
        if (
            source is None
            or source.state != "delivered"
            or source.id != doc["source_id"]
            or source.id in ids
            or source.conversation_id != doc["conversation_id"]
            or source.conversation_id in conversations
            or p._owner(source) != owner
            or source.data["delivery"]["snapshot_id"] != base
            or source.data["skill"]["digest"] != doc["skill"]["digest"]
            or source.data["intent"]["skill"] != row.data["intent"]["skill"]
            or p._base(source) != doc.get("parent")
        ):
            raise p.ProjectError("project_source_unavailable")
        ids.add(source.id)
        conversations.add(source.conversation_id)
        digests = {info[1] for info in doc["files"].values()}
        mains = [f for f in source.data["delivery"]["files"] if f["role"] == "main"]
        if len(mains) != 1 or mains[0]["sha256"] not in digests:
            raise p.ProjectError("project_source_unavailable")
        if sha256 in digests:
            raise p.ProjectError("project_unchanged_video")
        base = p._base(source)
    return len(visited)
