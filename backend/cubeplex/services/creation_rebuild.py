"""Read a sealed archive into private engine tmpfs, never the project PVC.

Only the built-in inventory program runs. No commands or source code from
the restored tree are executed. The controller recomputes this proof in
both locked reviews, never accepts a proof from the receipt producer.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import asdict, dataclass, replace
from pathlib import Path, PurePosixPath
from typing import Any

from cubeplex.models import Creation
from cubeplex.services import creation_project as project


def check(ok: object) -> None:
    if not ok:
        raise ValueError("independent_restore_unproven")


def fingerprint(data: object) -> str:
    return project._digest(project._encode(data))


@dataclass(frozen=True, slots=True)
class Proof:
    owner: str
    snapshot: str
    objects: str
    inventory: str
    parts: str
    source: str
    files: int
    size: int
    before: str
    edited: str
    restored: str
    checksum: str = ""

    def valid(self, owner: str, delivery: dict[str, Any]) -> bool:
        return (
            self.owner == owner
            and self.snapshot == delivery["snapshot_id"]
            and self.objects == fingerprint(delivery)
            and self.files > 0
            and self.size > 0
            and self.before != self.edited
            and self.restored == self.before
            and self.checksum == fingerprint(asdict(replace(self, checksum="")))
        )


async def _inspect(root: Path, marker: str, main: dict[str, Any]) -> dict[str, Any]:
    try:
        data = await asyncio.to_thread(
            subprocess.check_output,
            [
                sys.executable,
                "-I",
                "-B",
                "-S",
                "-c",
                project._INVENTORY,
                str(root),
                marker,
                json.dumps(main),
            ],
            cwd="/",
            env={},
            timeout=20,
            stderr=subprocess.DEVNULL,
        )
        return dict(json.loads(data))
    except (subprocess.SubprocessError, OSError) as exc:
        raise ValueError("independent_inventory_failed") from exc


def _edit(root: Path, entry: str, files: dict[str, Any]) -> tuple[str, str, str, str]:
    for name in sorted(files):
        if name == entry:
            continue
        try:
            project._require_editable_source({entry: files[entry], name: files[name]})
        except project.ProjectError:
            continue
        path = root / name
        size, old, _ = files[name]
        # Close, reopen and hash each time. A successful write alone proves nothing.
        with path.open("ab") as writer:
            writer.write(b"\n")
        with path.open("rb") as reader:
            edited = hashlib.file_digest(reader, "sha256").hexdigest()
        check(edited != old and path.stat().st_size == size + 1)
        with path.open("rb+") as writer:
            writer.truncate(size)
        with path.open("rb") as reader:
            restored = hashlib.file_digest(reader, "sha256").hexdigest()
        check(restored == old)
        return fingerprint(name), old, edited, restored
    raise ValueError("editable_source_missing")


async def reconstruct(row: Creation, owner: str) -> Proof:
    check(row.state == "delivered" and owner)
    delivery = row.data["delivery"]
    version = delivery["snapshot_id"]
    check(re.fullmatch(r"snap-[0-9a-f]{64}", version))
    prefix = project._prefix(row)
    raw = await project._read(prefix, version[5:])
    check(project._digest(raw) == version[5:])
    doc = json.loads(raw)
    check(
        doc["source_id"] == row.id
        and doc["conversation_id"] == row.conversation_id
        and doc.get("parent") == project._base(row)
        and re.fullmatch("[0-9a-f]{32}", doc["archive"])
    )
    if (
        doc.get("script")
        or delivery.get("script_data")
        or row.data.get("intent", {}).get("storyboard_review")
    ):
        from cubeplex.services.storyboard_runtime import read_script

        script = doc.get("script")
        receipt = delivery.get("script_data")
        check(
            isinstance(script, dict)
            and isinstance(receipt, dict)
            and row.data.get("intent", {}).get("storyboard_review")
            and script == row.data.get("approved_script") == row.data.get("script_pin")
            and receipt.get("snapshot_id") == version
            and receipt.get("delivery_id") == delivery["id"]
            and receipt.get("size") == script.get("size")
            and receipt.get("sha256") == script.get("sha256")
        )
        check(project._digest(await read_script(row)) == script["sha256"])
    files = doc["files"]
    parts = doc["parts"]
    check(files and files.keys() == parts.keys())
    (main,) = [item for item in delivery["files"] if item["role"] == "main"]
    check(project._project_pin(row, files, main) == doc["project_pin"] == delivery["project_pin"])
    entry = doc["entry"]
    check(entry == doc["project_pin"]["path"].split("/")[0] + "/index.html" and entry in files)
    base = Path("/dev/shm")
    # Require its own mount, not a symlink into a sandbox or provider filesystem.
    check(
        base.resolve() == base
        and any(
            line.split()[4] == str(base) and " - tmpfs " in line
            for line in Path("/proc/self/mountinfo").read_text().splitlines()
        )
    )
    fs = os.statvfs(base)
    size = 0
    for key, (length, sha, mode) in files.items():
        name = PurePosixPath(key)
        check(
            not name.is_absolute()
            and len(name.parts) >= 2
            and str(name) == key
            and ".." not in name.parts
            and "\\" not in key
            and "\0" not in key
            and name.parts[0] == entry.split("/")[0]
            and name.parts[0] != ".creation"
            and type(length) is int
            and length >= 0
            and type(mode) is int
            and mode & ~0o111 == 0
            and re.fullmatch("[0-9a-f]{64}", sha)
            and isinstance(parts[key], list)
        )
        size += length
    check(size + (len(files) + 2) * fs.f_frsize <= fs.f_bavail * fs.f_frsize)
    marker = project._binding(row)
    archive = prefix + doc["archive"] + "/"
    with tempfile.TemporaryDirectory(prefix="creation-check-", dir=base) as directory:
        root = Path(directory)
        (root / ".creation").write_text(marker)
        for name, (length, _expected, mode) in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as writer:
                for block in parts[name]:
                    chunk = await project._read(archive, block)
                    check(project._digest(chunk) == block and writer.tell() + len(chunk) <= length)
                    writer.write(chunk)
            check(path.stat().st_size == length)
            path.chmod(0o600 | mode)
        check(await _inspect(root, marker, main) == files)
        source, old, edited, restored = await asyncio.to_thread(_edit, root, entry, files)
        check(await _inspect(root, marker, main) == files)
    check(await project._read(prefix, version[5:]) == raw)
    proof = Proof(
        owner,
        version,
        fingerprint(delivery),
        fingerprint(files),
        fingerprint(parts),
        source,
        len(files),
        size,
        old,
        edited,
        restored,
    )
    return replace(proof, checksum=fingerprint(asdict(proof)))
