"""Read-only CubePod and Longhorn inventory. Never issue Kubernetes mutations."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from cubeplex.services.creation_retention import Claim, Registration, confirm_absence

KINDS = {
    "boxes": "podboxes.cubepod.io",
    "claims": "persistentvolumeclaims",
    "pvs": "persistentvolumes",
    "attachments": "volumeattachments.storage.k8s.io",
    "pods": "pods",
    "volumes": "volumes.longhorn.io",
    "replicas": "replicas.longhorn.io",
    "nodes": "nodes.longhorn.io",
}
Document = dict[str, Any]
Reader = Callable[[str, str | None], Awaitable[Document]]


def require(ok: object) -> None:
    if not ok:
        raise ValueError("unverified_storage")


def index(raw: Document) -> dict[str, Document]:
    meta = raw["metadata"]
    require(
        meta["resourceVersion"] and not meta.get("continue") and not meta.get("remainingItemCount")
    )
    result = {}
    require(isinstance(raw["items"], list))
    for obj in raw["items"]:
        name = obj["metadata"]["name"]
        require(name and name not in result and obj["metadata"]["uid"])
        result[name] = obj
    return result


@dataclass(frozen=True)
class Inventory:
    cluster_uid: str
    namespace: str
    resources: dict[str, Document]

    @classmethod
    async def collect(
        cls, reader: Reader, namespace: str, longhorn: str = "longhorn-system"
    ) -> "Inventory":
        async def cluster() -> str:
            return str((await reader("namespace/kube-system", None))["metadata"]["uid"])

        uid = await cluster()
        resources = {}
        for kind, resource in KINDS.items():
            ns = namespace if kind in {"boxes", "claims", "pods"} else longhorn
            resources[kind] = await reader(resource, None if kind in {"pvs", "attachments"} else ns)
        require(uid and uid == await cluster())
        return cls(uid, namespace, resources)

    def capture(self, identity: str, box: str, work_name: str) -> Registration:
        """Capture provisioning-time identities. Never auto-adopt at release time."""
        boxes = index(self.resources["boxes"])
        claims = index(self.resources["claims"])
        pvs = index(self.resources["pvs"])
        volumes = index(self.resources["volumes"])

        def claim(name: str) -> Claim:
            pvc = claims[name]
            pv = pvs[pvc["spec"]["volumeName"]]
            ref = pv["spec"]["claimRef"]
            csi = pv["spec"]["csi"]
            require(csi["driver"] == "driver.longhorn.io")
            vol = volumes[csi["volumeHandle"]]
            require(pvc["metadata"]["labels"]["pod.cubeplex.ai/box"] == box)
            require(
                (ref["namespace"], ref["name"], ref["uid"])
                == (self.namespace, name, pvc["metadata"]["uid"])
            )
            require(vol["status"]["kubernetesStatus"]["pvcName"] == name)
            return Claim(
                name, ref["uid"], pv["metadata"]["uid"], vol["metadata"]["uid"], ref["uid"], box
            )

        return Registration(
            identity,
            self.namespace,
            self.cluster_uid,
            boxes[box]["metadata"]["uid"],
            claim(box + "-rootfs-pvc"),
            claim(work_name),
        )

    def _read(self, reg: Registration) -> dict[str, dict[str, Document]]:
        require(self.namespace == reg.namespace and self.cluster_uid == reg.cluster_uid)
        return {key: index(self.resources[key]) for key in KINDS}

    @staticmethod
    def _detached(rows: dict[str, dict[str, Document]], names: set[str], pvs: set[str]) -> None:
        for item in rows["attachments"].values():
            require(item["spec"]["source"].get("persistentVolumeName") not in pvs)
        for pod in rows["pods"].values():
            for item in pod["spec"].get("volumes", []):
                require(item.get("persistentVolumeClaim", {}).get("claimName") not in names)

    def verify(self, reg: Registration) -> dict[str, list[str]]:
        rows = self._read(reg)
        box = reg.work.box

        def match(obj: Document, uid: str) -> None:
            require(obj["metadata"]["uid"] == uid and not obj["metadata"].get("deletionTimestamp"))

        match(rows["boxes"][box], reg.provider_uid)
        names = {reg.work.name, reg.system.name}
        related = {
            n
            for n, c in rows["claims"].items()
            if c["metadata"].get("labels", {}).get("pod.cubeplex.ai/box") == box
        }
        require(names == related and len(names) == 2)
        pvs = set()
        handles = set()
        for claim in (reg.system, reg.work):
            pvc = rows["claims"][claim.name]
            match(pvc, claim.uid)
            require(
                pvc["status"]["phase"] == "Bound"
                and claim.box == box
                and claim.uid == claim.bound_claim_uid
            )
            name = pvc["spec"]["volumeName"]
            pv = rows["pvs"][name]
            match(pv, claim.pv_uid)
            ref = pv["spec"]["claimRef"]
            require(
                (ref["namespace"], ref["name"], ref["uid"])
                == (self.namespace, claim.name, claim.uid)
            )
            csi = pv["spec"]["csi"]
            require(csi["driver"] == "driver.longhorn.io")
            handle = csi["volumeHandle"]
            vol = rows["volumes"][handle]
            match(vol, claim.driver_uid)
            status = vol["status"]
            require(
                status["state"] == "detached"
                and status["kubernetesStatus"]["pvcName"] == claim.name
            )
            require(name and handle)
            pvs.add(name)
            handles.add(handle)
        require(len(pvs) == len(handles) == 2)
        for key, item in rows["pvs"].items():
            if key not in pvs:
                spec = item["spec"]
                require(spec.get("csi", {}).get("volumeHandle") not in handles)
                ref = spec.get("claimRef", {})
                require(ref.get("namespace") != self.namespace or ref.get("name") not in names)
        self._detached(rows, names, pvs)
        replicas = [n for n, r in rows["replicas"].items() if r["spec"]["volumeName"] in handles]
        return {"pvs": sorted(pvs), "handles": sorted(handles), "replicas": sorted(replicas)}

    def absent(self, reg: Registration, before: dict[str, list[str]]) -> bool:
        try:
            rows = self._read(reg)
            pvs, handles, replicas = (set(before[k]) for k in ("pvs", "handles", "replicas"))
            require(len(pvs) == len(handles) == 2 and all(pvs | handles))
            names = {reg.work.name, reg.system.name}
            self._detached(rows, names, pvs)
            require(reg.work.box not in rows["boxes"] and names.isdisjoint(rows["claims"]))
            require(pvs.isdisjoint(rows["pvs"]) and handles.isdisjoint(rows["volumes"]))
            require(replicas.isdisjoint(rows["replicas"]))
            for pvc in rows["claims"].values():
                require(
                    pvc["metadata"].get("labels", {}).get("pod.cubeplex.ai/box") != reg.work.box
                )
            for item in rows["pvs"].values():
                spec = item["spec"]
                require(spec.get("csi", {}).get("volumeHandle") not in handles)
                require(spec.get("claimRef", {}).get("uid") not in {reg.work.uid, reg.system.uid})
            for item in rows["replicas"].values():
                require(item["spec"]["volumeName"] not in handles)
            require(any(node["status"]["diskStatus"] for node in rows["nodes"].values()))
            for node in rows["nodes"].values():
                for disk in node["status"]["diskStatus"].values():
                    scheduled = disk["scheduledReplica"]
                    require(isinstance(scheduled, dict) and replicas.isdisjoint(scheduled))
                    require(not any(n.startswith(h + "-") for h in handles for n in scheduled))
            present = {x["metadata"]["uid"] for group in rows.values() for x in group.values()}
            ids = [reg.provider_uid]
            for claim in (reg.work, reg.system):
                ids.extend([claim.uid, claim.pv_uid, claim.driver_uid])
            return (
                confirm_absence(
                    reg,
                    cluster_uid=self.cluster_uid,
                    namespace=self.namespace,
                    observed={uid: uid in present for uid in ids},
                    scheduled=False,
                    finalizers=False,
                )
                == "released"
            )
        except (TypeError, KeyError, AttributeError, ValueError):
            return False
