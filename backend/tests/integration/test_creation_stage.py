"""Opt-in real Skill test. Requires synthetic 8s reedit fixture in disposable offline renderer."""

import hashlib
import json
import os
import shlex
import subprocess
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest

from cubeplex.services import (
    creation_brief,
)
from cubeplex.services import (
    creation_delivery as delivery,
)
from cubeplex.services import (
    creation_project as project,
)
from cubeplex.services import (
    creation_stage as stage,
)
from tests.unit.test_creation_rejections import bind, fixture


class Guest:
    async def execute(self, cmd, timeout):
        process = subprocess.run(
            shlex.split(cmd), cwd="/workspace", timeout=timeout, text=True, stdout=subprocess.PIPE
        )
        return NS(output=process.stdout, exit_code=process.returncode)

    async def download(self, paths):
        return [(str(p), Path(p).read_bytes()) for p in paths]


@pytest.mark.skipif(
    os.environ.get("ISOLATED_REVISION_FIXTURE") != "synthetic",
    reason="requires disposable video renderer",
)
@pytest.mark.asyncio
async def test_real(monkeypatch):
    assert Path("/workspace/.synthetic-revision").is_file()
    row = fixture()
    bind(monkeypatch, row)
    monkeypatch.setattr(delivery, "_authorized", AsyncMock(return_value=row))
    row.data["intent"]["base_snapshot_id"] = "snap-" + "a" * 64
    marker = project._binding(row)
    theme = Path("/workspace/.creation-request.txt").read_text()
    row.data.update(
        project={
            "binding": marker,
            "scope_id": project.project_scope(row),
            "base_snapshot_id": "snap-" + "a" * 64,
        },
        studio_request=theme,
        brief_skill_digest="package",
    )
    row.data["skill"]["digest"] = "package"
    Path("/workspace/projects/.creation").write_text(marker)
    guest = Guest()

    async def upload(puts):
        for name, data in puts:
            Path(name).write_bytes(data)

    guest.upload = upload
    await creation_brief.install(row, guest, marker=marker)
    digests = {
        str(p): hashlib.sha256(p.read_bytes()).digest()
        for p in Path("/skill").rglob("*")
        if p.is_file()
    }
    controller = stage.Controller(NS(run_id="root"), guest)
    await controller.bind("/skill", digests)
    assert controller.binding["color"] == "#409EFF"
    tool = controller.tool()

    async def call(name, **opts):
        out = await tool.execute(name, stage.Request(stage=name, **opts))
        print(name, len(out.content) - 1, flush=True)
        assert not out.is_error, out.content[0].text
        assert all(type(i).__name__ == "ImageContent" and i.source for i in out.content[1:])
        return json.loads(out.content[0].text)

    with pytest.raises(ValueError, match="finish"):
        stage.require_finish(row)
    first = await call("prepare", color="#409EFF")
    assert first["images"]
    wrong = await tool.execute("bad", stage.Request(stage="render", review="take-" + "b" * 20))
    assert wrong.is_error
    second = await call("render", review=first["review"])
    assert second["decoded"]
    final = await call("finish", review=second["confirm"])
    files = [
        {
            "role": r,
            "relative_path": final[r],
            "sha256": d,
            "bytes": Path("/workspace/projects/reedit", final[r]).stat().st_size,
        }
        for r, d in final["sha256"].items()
        if d
    ]
    inventory = await project._inventory(
        guest, "projects", marker, next(f for f in files if f["role"] == "main")
    )
    stage.require_finish(row, files, inventory)
    await creation_brief.check(row, guest, inventory, files)
    with pytest.raises(ValueError, match="differ"):
        stage.require_finish(row, files[:-1], inventory)
    from unittest.mock import Mock

    from cubeplex.services import creation_release

    for path in final["paths"]:
        await controller.before(NS(name="save_artifact", id=path, arguments={"path": path}))
    assert len(final["paths"]) == 3
    actor = NS(run_id="root")
    request = delivery.DeliveryRequest(
        files=[
            {
                "role": f["role"],
                "artifact_id": f["role"],
                "version": 1,
                "relative_path": f["relative_path"],
            }
            for f in files
        ]
    )
    monkeypatch.setattr(delivery, "_version_paths", AsyncMock(return_value={}))
    monkeypatch.setattr(delivery, "_require_saves", AsyncMock())
    monkeypatch.setattr(creation_release, "verify_delivery", AsyncMock(return_value={}))
    monkeypatch.setattr(creation_release, "proof", Mock(return_value={}))
    monkeypatch.setattr(project, "check_delivery_project", AsyncMock(return_value={}))
    monkeypatch.setattr(project, "_project_pin", Mock(return_value={}))
    # Keep actual inventory, source proof and brief checks. Mutate a saved cover receipt.
    invalid = [dict(f, sha256="f" * 64) if f["role"] == "cover" else f for f in files]
    monkeypatch.setattr(delivery, "_inspect_files", AsyncMock(return_value=invalid))
    with pytest.raises(ValueError, match="differ"):
        await delivery.declare_delivery(actor, request, guest)
    assert not row.data.get("delivery_candidate")
    monkeypatch.setattr(delivery, "_inspect_files", AsyncMock(return_value=files))
    candidate = await delivery.declare_delivery(actor, request, guest)
    assert candidate == row.data["delivery_candidate"]["id"]
    print("PASS full receipt, missing file and changed cover rejected before commit", flush=True)
