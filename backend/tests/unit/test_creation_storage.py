from copy import deepcopy
from dataclasses import replace
from datetime import timedelta

import pytest

from cubeplex.services import creation_storage as storage
from cubeplex.services import creation_volumes as volumes
from tests.unit.test_creation_retention import NOW, OLDER, case


def fixture(reg, missing=False):
    def obj(name, uid, **kwargs):
        return {"metadata": {"name": name, "uid": uid}, **kwargs}

    resources = {key: {"metadata": {"resourceVersion": "1"}, "items": []} for key in volumes.KINDS}
    resources["nodes"]["items"] = [
        obj("node", "nodeuid", status={"diskStatus": {"d": {"scheduledReplica": {}}}})
    ]
    if not missing:
        resources["boxes"]["items"] = [obj(reg.work.box, reg.provider_uid)]
        for claim in (reg.system, reg.work):
            pv = "p-" + claim.uid
            handle = "l-" + claim.uid
            box = obj(claim.name, claim.uid, status={"phase": "Bound"}, spec={"volumeName": pv})
            box["metadata"]["labels"] = {"pod.cubeplex.ai/box": claim.box}
            resources["claims"]["items"].append(box)
            resources["pvs"]["items"].append(
                obj(
                    pv,
                    claim.pv_uid,
                    spec={
                        "claimRef": {
                            "namespace": reg.namespace,
                            "name": claim.name,
                            "uid": claim.uid,
                        },
                        "csi": {"driver": "driver.longhorn.io", "volumeHandle": handle},
                    },
                )
            )
            resources["volumes"]["items"].append(
                obj(
                    handle,
                    claim.driver_uid,
                    status={"state": "detached", "kubernetesStatus": {"pvcName": claim.name}},
                )
            )
            resources["replicas"]["items"].append(
                obj(handle + "-r", "r-" + handle, spec={"volumeName": handle})
            )
    return volumes.Inventory(reg.cluster_uid, reg.namespace, resources)


@pytest.mark.parametrize(
    "state,minutes", [("delivered", 5), ("cancelled", 0), ("failed", 30), ("retryable", 1440)]
)
def test_lifecycle(state, minutes):
    c, *_ = case("failed" if state == "retryable" else state)
    if state == "retryable":
        c.data["failure"]["retryable"] = True
    t = storage.Times(OLDER, NOW, OLDER, "a" * 64)
    assert storage.due(c, t, NOW) == NOW + timedelta(minutes=minutes)
    with pytest.raises(ValueError):
        storage.due(c, replace(t, settled=NOW + timedelta(seconds=2)), NOW)
    if c.state == "failed":
        with pytest.raises(ValueError):
            storage.due(c, replace(t, diagnostic=None), NOW)


def test_volumes():
    *_, reg, _ = case()
    inv = fixture(reg)
    assert inv.capture(reg.identity, reg.work.box, reg.work.name) == reg
    before = inv.verify(reg)
    assert not inv.absent(reg, before)
    assert fixture(reg, True).absent(reg, before)
    for key in volumes.KINDS:
        missing = fixture(reg, True)
        del missing.resources[key]
        assert not missing.absent(reg, before)
    for key in ("boxes", "claims", "pvs", "volumes", "replicas"):
        missing = fixture(reg, True)
        missing.resources[key] = deepcopy(inv.resources[key])
        assert not missing.absent(reg, before)
        for obj in missing.resources[key]["items"]:
            obj["metadata"]["uid"] += "X"
        assert not missing.absent(reg, before)
    missing = fixture(reg, True)
    missing.resources["nodes"]["items"].append(
        {
            "metadata": {"name": "n", "uid": "n"},
            "status": {"diskStatus": {"d": {"scheduledReplica": {"l-r1-r": 123}}}},
        }
    )
    assert not missing.absent(reg, before)


@pytest.mark.parametrize(
    "mode",
    [
        "uid",
        "mounted",
        "foreign",
        "truncated",
        "volume",
        "bound",
        "deleting",
        "extra",
        "pvc",
        "driver",
    ],
)
def test_block_unverified(mode):
    *_, reg, _ = case()
    inv = fixture(reg)
    c = inv.resources["claims"]["items"][0]
    p = inv.resources["pvs"]["items"][0]
    if mode == "uid":
        c["metadata"]["uid"] = "other"
    if mode == "mounted":
        inv.resources["attachments"]["items"].append(
            {
                "metadata": {"name": "a", "uid": "a"},
                "spec": {"source": {"persistentVolumeName": "p-r1"}},
            }
        )
    if mode == "foreign":
        c["metadata"]["labels"]["pod.cubeplex.ai/box"] = "other"
    if mode == "truncated":
        inv.resources["boxes"]["metadata"]["continue"] = "more"
    if mode == "volume":
        inv.resources["volumes"]["items"][0]["status"]["state"] = "attached"
    if mode == "bound":
        p["spec"]["claimRef"]["uid"] = "other"
    if mode == "deleting":
        c["metadata"]["deletionTimestamp"] = "now"
    if mode == "extra":
        other = deepcopy(c)
        other["metadata"].update(name="shared", uid="other")
        inv.resources["claims"]["items"].append(other)
    if mode == "pvc":
        inv.resources["volumes"]["items"][0]["status"]["kubernetesStatus"]["pvcName"] = "other"
    if mode == "driver":
        p["spec"]["csi"]["driver"] = "other"
    with pytest.raises(ValueError):
        inv.verify(reg)


@pytest.mark.asyncio
async def test_restore_after_source_workspace_lost(monkeypatch, tmp_path):
    from unittest.mock import AsyncMock

    from tests.unit.test_creation_project import Task, child, create, runtime

    # Exercise the production archive writer and reader against a disposable guest.
    ctx = runtime.__wrapped__(tmp_path, monkeypatch)
    row = Task("initial")
    root = await create(ctx, row)
    root.mkdir()
    media = b"sample"
    (root / "video.mp4").write_bytes(media)
    (root / "index.html").write_text('<video src="video.mp4"></video>')
    (root / "package.json").write_text('{"private":true}')
    (root / "package-lock.json").write_text('{"lockfileVersion":3,"packages":{"":{}}}')
    (root / "render-source.html").write_text('<section data-composition-id="scene">title</section>')
    main = {"relative_path": "video.mp4", "bytes": len(media), "sha256": ctx.api._digest(media)}
    pin = await ctx.api.check_delivery_project(row, await ctx.attach(row), main)
    version = await ctx.api.snapshot_project(row, main=main, project_pin=pin)
    row.state = "delivered"
    row.data["delivery"] = {"snapshot_id": version, "project_pin": pin}
    monkeypatch.setattr(storage.resume, "edit_status", AsyncMock(return_value="editable"))
    await storage.verify_archive(row)
    root.rename(tmp_path / "offline")
    fork = child("edit", version)
    edited = await create(ctx, fork)
    assert (edited / "video.mp4").read_bytes() == media
    (edited / "render-source.html").write_text("revision")
    second = await create(ctx, child("another", version))
    assert "title" in (second / "render-source.html").read_text()
    rogue = child("foreign", version)
    rogue.user_id = "someone-else"
    with pytest.raises(ctx.api.ProjectError):
        await create(ctx, rogue)
    key = next(k for k in ctx.objects if k.count("/") == 3)
    ctx.objects[key] = b"corrupt"
    with pytest.raises(ctx.api.ProjectError):
        await storage.verify_archive(row)
    with pytest.raises(ctx.api.ProjectError):
        await create(ctx, child("broken", version))
