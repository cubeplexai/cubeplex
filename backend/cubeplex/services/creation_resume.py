"""Preflight for authorized continuation rows only. Does not grant write access."""

import asyncio
import json
import re
from pathlib import PurePosixPath
from typing import Any, Literal

from cubeplex.models import Creation
from cubeplex.services import creation_history as history
from cubeplex.services import creation_project as project
from cubeplex.services import creation_skill as skills

Decision = Literal["preview_only", "migration_required", "pin_match"]


def classify(doc: dict[str, Any], evidence: history.HistoryEvidence) -> Decision:
    files = doc.get("files")
    parts = doc.get("parts")
    if (
        not files
        or not isinstance(files, dict)
        or not isinstance(parts, dict)
        or files.keys() != parts.keys()
    ):
        raise project.ProjectError("project_archive_invalid")
    roots = set()
    for name, entry in files.items():
        path = PurePosixPath(name)
        if (
            path.is_absolute()
            or len(path.parts) < 2
            or str(path) != name
            or ".." in path.parts
            or "\\" in name
            or "\0" in name
            or path.parts[0] == ".creation"
            or path.parts[0].startswith(".part-")
            or not isinstance(entry, list)
            or len(entry) != 3
            or type(entry[0]) is not int
            or entry[0] < 0
            or type(entry[2]) is not int
            or entry[2] & ~0o111
            or not isinstance(entry[1], str)
            or not re.fullmatch("[0-9a-f]{64}", entry[1])
            or not isinstance(parts[name], list)
            or (entry[0] and not parts[name])
            or not all(isinstance(x, str) and re.fullmatch("[0-9a-f]{64}", x) for x in parts[name])
        ):
            raise project.ProjectError("project_archive_invalid")
        roots.add(path.parts[0])
    if len(roots) != 1 or not files.get(roots.pop() + "/index.html", [0])[0]:
        raise project.ProjectError("project_archive_invalid")
    try:
        project._require_editable_source(files)
    except project.ProjectError as exc:
        if str(exc) != "project_source_missing":
            raise
        return "preview_only"
    return "migration_required" if evidence.requires_migration else "pin_match"


async def preflight(row: Creation) -> Decision:
    """The caller must still run native preparation and delivery checks for pin_match."""
    version = project._base(row)
    if not version or not row.data.get("skill"):
        raise project.ProjectError("project_dependencies_missing")
    evidence = await history.inspect_parent(row)
    if version != project._base(row):
        raise project.ProjectError("project_source_unavailable")
    raw = await project._read(project._prefix(row), version.removeprefix("snap-"))
    doc = json.loads(raw)
    result = classify(doc, evidence)
    if result == "pin_match" and await project._parent(row, version) != doc:
        raise project.ProjectError("project_source_unavailable")
    return result


EditStatus = Literal["editable", "migration_required", "preview_only", "unavailable"]


def edit_binding(row: Creation) -> str | None:
    """Freeze value identity before any awaits, including mutable row refreshes."""
    if row.state != "delivered":
        return None
    try:
        return project._digest(
            project._encode(
                [
                    project._owner(row),
                    row.id,
                    row.key,
                    row.conversation_id,
                    row.revision,
                    row.generation,
                    row.root_run_id,
                    row.data["intent"],
                    row.data["delivery"],
                    row.data["skill"],
                    row.data["project"],
                    row.data.get("mount_nonce"),
                    row.data.get("brief_skill_digest"),
                    row.data.get("studio_request"),
                    row.data.get("failure"),
                    row.data.get("cancel"),
                ]
            )
        )
    except (KeyError, ValueError, TypeError, project.ProjectError):
        return None


async def edit_status(row: Creation) -> EditStatus:
    """Inspect one authorized delivery. This hint grants no restore rights."""
    try:
        async with asyncio.timeout(15):
            return await _edit_status(row)
    except Exception:
        # Object and catalog failures must not hide an existing playback receipt.
        return "unavailable"


async def _edit_status(row: Creation) -> EditStatus:
    if row.state != "delivered" or row.data.get("failure") or row.data.get("cancel"):
        return "unavailable"
    delivery = row.data["delivery"]
    version = delivery["snapshot_id"]
    if (
        not delivery["id"]
        or delivery["checks"] != "passed"
        or not project._VERSION.fullmatch(version)
        or row.data["intent"].get("skill") != skills.MAIN
    ):
        return "unavailable"
    project._check_binding(row)
    if (
        row.data.get("studio_request")
        and row.data.get("brief_skill_digest") != row.data["skill"]["digest"]
    ):
        return "unavailable"
    doc = json.loads(await project._read(project._prefix(row), version.removeprefix("snap-")))
    if (
        doc["source_id"] != row.id
        or doc["conversation_id"] != row.conversation_id
        or doc["parent"] != project._base(row)
        or not re.fullmatch("[0-9a-f]{32}", doc["archive"])
        or not isinstance(doc["environment"], list)
        or len(doc["environment"]) != 4
        or not all(doc["environment"])
    ):
        return "unavailable"
    (main,) = [item for item in delivery["files"] if item["role"] == "main"]
    files = doc["files"]
    pin = project._project_pin(row, files, main)
    if (
        doc["project_pin"] != pin
        or delivery["project_pin"] != pin
        or doc["entry"] != pin["path"].split("/", 1)[0] + "/index.html"
        or files[pin["path"]][:2] != [main["bytes"], main["sha256"]]
    ):
        return "unavailable"
    from cubeplex.services.creation_release import resolve

    current = await resolve(row)
    evidence = await history.verify_source(row, doc, current)
    result = classify(doc, evidence)
    if result == "pin_match":
        return "editable"
    if result == "migration_required":
        return "migration_required"
    if result == "preview_only":
        return "preview_only"
    return "unavailable"
