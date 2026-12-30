from copy import deepcopy
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest

from cubeplex.models import Conversation, Creation
from cubeplex.models.user_sandbox import UserSandbox
from cubeplex.sandbox.manager import build_sandbox_pvc_name
from cubeplex.services import creation_project as project
from cubeplex.services.creation_retention import (
    Claim,
    Receipt,
    Registration,
    confirm_absence,
    digest,
    identity,
    plan,
    subject,
)
from cubeplex.services.creation_usage import Ledger, usage_summary

NOW = datetime(2026, 12, 28, 3, 58, tzinfo=UTC)
OLDER = NOW - timedelta(minutes=20)
POLICY = {
    "namespace": "cubepod-workloads",
    "cluster_uid": "dev-cluster",
    "pvc_prefix": "sample-task",
    "now": NOW,
    "max_age_seconds": 60,
}


def case(state="delivered", calls=1):
    common = {"org_id": "org", "workspace_id": "ws-0123456789ABCDE"}
    v = Conversation(
        id="conv", creator_user_id="owner", title="fixture", execution_generation=2, **common
    )
    c = Creation(
        **common,
        id="task",
        key="creation",
        conversation_id=v.id,
        user_id="owner",
        generation=2,
        root_run_id="run",
        revision=3,
        state=state,
        data={
            "intent": {"skill": "finance-report-video", "required_roles": ["main"]},
            "mount_nonce": "generation-nonce",
            "active_runs": [],
            "pending_background": 0,
            "pending_notices": 0,
            "dispatch_count": calls,
        },
    )
    scope = project.project_scope(c)
    c.data["project"] = {"scope_id": scope, "binding": project._binding(c), "provider": "cubepod"}
    b = UserSandbox(
        **common,
        id="box",
        user_id="owner",
        scope_type="conversation",
        scope_id=scope,
        sandbox_id="cpod-11",
        status="paused",
        paused_at=OLDER,
        last_activity_at=OLDER,
        image="test",
        provider="cubepod",
    )
    delivery = None
    if state == "delivered":
        delivery = {
            "snapshot_id": "snap-" + "f" * 64,
            "checks": "passed",
            "id": "claim",
            "project_pin": {"schema": 1, "digest": "b" * 64, "path": "root/final.mp4"},
            "files": [
                {
                    "role": "main",
                    "artifact_id": "art-1",
                    "version": 2,
                    "relative_path": "final.mp4",
                    "mime_type": "video/mp4",
                    "bytes": 67,
                    "sha256": "a" * 64,
                }
            ],
        }
        c.data["delivery"] = delivery
    if state == "failed":
        c.data["failure"] = {"attribution": "platform", "attempt_id": "run", "retryable": False}
    if state == "cancelled":
        c.data["cancel"] = {
            "accepted_at": OLDER.isoformat(),
            "effective_at": OLDER.isoformat(),
            "stopped_at": OLDER.isoformat(),
            "usage_sequence": calls,
        }
    book = Ledger(c)
    if calls:
        book.start(
            call_id="call",
            run_id="run",
            attempt_id="try1",
            source="agent",
            started_at=OLDER.isoformat(),
        )
        book.finish(
            call_id="call",
            event_id="event",
            provider="fixture",
            model_id="test",
            input_tokens=20,
            output_tokens=1,
            cache_read_tokens=0,
            cache_write_tokens=0,
            ended_at=OLDER.isoformat(),
            result="success",
        )
    book.seal(expected_count=calls, coverage_confirmed=True)
    book.save()
    usage = usage_summary(c)
    assert usage["complete"]
    name = build_sandbox_pvc_name("sample-task", b.workspace_id, b.scope_type, b.scope_id)
    reg = Registration(
        identity(c, b),
        "cubepod-workloads",
        "dev-cluster",
        "boxuid",
        Claim(b.sandbox_id + "-rootfs-pvc", "r1", "pv1", "long1", "r1", b.sandbox_id),
        Claim(name + "-workspace-pvc", "w2", "pv2", "long2", "w2", b.sandbox_id),
    )
    evidence = Receipt(
        subject=subject(c, b, reg),
        observed_at=NOW,
        retain_until=OLDER,
        manual_hold=False,
        retry_open=False,
        active_runs=0,
        unfinished_commands=0,
        pending_tasks=0,
        notices=0,
        clarifications=0,
        competing_leases=0,
        dependent_jobs=0,
        unresolved_generations=0,
        foreign_references=0,
        attached_volumes=0,
        provider_paused=True,
        usage_revision=usage["revision"],
        usage_count=calls,
        settlement=(
            "confirmed_zero" if not calls else "waived" if state == "failed" else "settled"
        ),
        ledger_matched=True,
        unique_draft=False,
        draft_inventory_verified=True,
        archive=delivery["snapshot_id"] if delivery else None,
        delivery_digest=digest(delivery) if delivery else None,
        durable=bool(delivery),
        restarted=bool(delivery),
        digest_verified=bool(delivery),
        restored_box="cpod-new" if delivery else None,
        restored_pvc_uid="pvc-new" if delivery else None,
        editable=bool(delivery),
        download_verified=bool(delivery),
    )
    return c, v, b, reg, reg, evidence


def check(*args):
    items = [deepcopy(x.model_dump()) for x in args[:3]]
    result = plan(*args, **POLICY)
    assert items == [x.model_dump() for x in args[:3]]
    assert result == plan(*args, **POLICY)
    assert (result.disposition == "hold") == bool(result.blockers) == (result.fingerprint is None)
    return result


@pytest.mark.parametrize(
    "state,n", [("delivered", 1), ("cancelled", 1), ("failed", 1), ("cancelled", 0), ("failed", 0)]
)
def test_only_review(state, n):
    assert check(*case(state, n)).disposition == "review_only"


@pytest.mark.parametrize(
    "field,value",
    [
        ("manual_hold", True),
        ("retry_open", True),
        ("retain_until", NOW + timedelta(hours=2)),
        ("observed_at", OLDER),
        ("observed_at", NOW + timedelta(seconds=1)),
        ("subject", "stale"),
        ("active_runs", 1),
        ("pending_tasks", 1),
        ("unfinished_commands", 1),
        ("notices", 1),
        ("clarifications", 1),
        ("competing_leases", 1),
        ("foreign_references", 1),
        ("attached_volumes", 1),
        ("dependent_jobs", 1),
        ("unresolved_generations", 1),
        ("provider_paused", False),
        ("usage_revision", 900),
        ("usage_count", 2),
        ("ledger_matched", False),
        ("settlement", "unknown"),
        ("settlement", "waived"),
        ("settlement", "confirmed_zero"),
        ("settlement", "pending_review"),
        ("archive", "wrong"),
        ("delivery_digest", "other"),
        ("durable", False),
        ("restarted", False),
        ("digest_verified", False),
        ("editable", False),
        ("download_verified", False),
        ("restored_box", "cpod-11"),
        ("restored_pvc_uid", "w2"),
        ("unique_draft", None),
        ("draft_inventory_verified", False),
    ],
)
def test_bad_receipt(field, value):
    *rest, r = case()
    assert check(*rest, replace(r, **{field: value})).blockers


@pytest.mark.parametrize(
    "name",
    [
        "preparing",
        "snapshot_lease",
        "cleanup_pending",
        "pending_hitl",
        "active_runs",
        "pending_background",
        "pending_notices",
        "mount_nonce",
        "dispatch_count",
    ],
)
def test_busy(name):
    c, *rest = case()
    c.data[name] = {"until": 0} if "lease" in name or name == "preparing" else "busy"
    assert check(c, *rest).blockers


@pytest.mark.parametrize(
    "field,value",
    [
        ("name", "foreign"),
        ("uid", "new"),
        ("pv_uid", "reused"),
        ("bound_claim_uid", "foreign"),
        ("driver_uid", "foreign"),
        ("box", "other"),
    ],
)
def test_untrusted_volume(field, value):
    c, v, b, reg, o, r = case()
    fake = replace(o, work=replace(o.work, **{field: value}))
    assert "registration_mismatch" in check(c, v, b, reg, fake, r).blockers


@pytest.mark.parametrize(
    "where,key,value",
    [
        (0, "generation", 3),
        (0, "revision", 4_000_000),
        (0, "state", "running"),
        (0, "state", "waiting_input"),
        (0, "state", "stopping"),
        (0, "state", "allocated"),
        (1, "execution_generation", None),
        (2, "in_use_until", NOW + timedelta(minutes=1)),
        (2, "status", "running"),
        (2, "provider", "other"),
        (2, "scope_type", "workspace"),
        (2, "scope_id", "old"),
        (2, "user_id", "different"),
        (2, "cleanup_action", "pending"),
        (2, "deleted_at", OLDER),
        (2, "sandbox_id", "foreign"),
    ],
)
def test_drift(where, key, value):
    args = case()
    setattr(args[where], key, value)
    assert check(*args).blockers


@pytest.mark.parametrize("state", ["cancelled", "failed", "delivered"])
@pytest.mark.parametrize("unique", [True, None])
def test_draft(state, unique):
    *args, r = case(state)
    assert "draft_unproven" in check(*args, replace(r, unique_draft=unique)).blockers


def test_late_usage():
    c, *rest = case()
    c.data["usage"]["events"].pop()
    assert "usage_unsealed" in check(c, *rest).blockers


def test_retryable_and_cancel_without_stop():
    c, *rest = case("failed")
    c.data["failure"]["retryable"] = True
    assert "failure_unproven" in check(c, *rest).blockers
    c, *rest = case("cancelled")
    c.data["cancel"].pop("stopped_at")
    assert "cancel_unproven" in check(c, *rest).blockers


@pytest.mark.parametrize(
    "change", ["role", "digest", "snapshot", "proof", "project_pin", "manifest_empty"]
)
def test_bad_current_delivery_even_with_matching_identity(change):
    c, v, b, reg, o, r = case()
    doc = c.data["delivery"]
    if change == "role":
        c.data["intent"]["required_roles"].append("subtitles")
    if change == "digest":
        doc["files"][0]["sha256"] = "unknown"
    if change == "snapshot":
        doc["snapshot_id"] = "snap-invalid"
    if change == "proof":
        doc["checks"] = "pending"
    if change == "project_pin":
        doc["project_pin"]["digest"] = "unproven"
    if change == "manifest_empty":
        doc["files"] = []
    r = replace(
        r, subject=subject(c, b, o), delivery_digest=digest(doc), archive=doc["snapshot_id"]
    )
    assert check(c, v, b, reg, o, r).blockers


@pytest.mark.parametrize(
    "which", ["cluster_uid", "namespace", "identity", "provider_uid", "system", "work"]
)
def test_registration_scope_not_derived_from_name(which):
    c, v, b, reg, o, r = case()
    value = {
        "cluster_uid": "else",
        "namespace": "else",
        "identity": "else",
        "provider_uid": "",
        "system": o.work,
        "work": replace(o.work, bound_claim_uid=o.system.uid),
    }[which]
    altered = replace(o, **{which: value})
    assert check(c, v, b, altered, altered, replace(r, subject=subject(c, b, altered))).blockers


def test_missing_evidence():
    args = case()
    for index in range(len(args)):
        broken = list(args)
        broken[index] = None
        assert check(*broken).blockers if index >= 3 else plan(*broken, **POLICY).blockers


def test_release_barrier():
    _, _, _, reg, _, _ = case()
    ids = {reg.provider_uid}
    for item in (reg.system, reg.work):
        ids.update([item.uid, item.pv_uid, item.driver_uid])
    absent = dict.fromkeys(ids, False)
    params = {
        "observed": absent,
        "cluster_uid": reg.cluster_uid,
        "namespace": reg.namespace,
        "scheduled": False,
        "finalizers": False,
    }
    assert confirm_absence(reg, **params) == "released"
    for name in ("scheduled", "finalizers"):
        for value in (True, None):
            assert confirm_absence(reg, **(params | {name: value})) == "pending"
    for k in ids:
        for value in (True, None):
            assert confirm_absence(reg, **(params | {"observed": absent | {k: value}})) == "pending"


@pytest.mark.parametrize(
    "problem",
    ["empty_uid", "empty_namespace", "empty_cluster", "claim_mismatch", "observations_missing"],
)
def test_release_requires_complete_registration(problem):
    _, _, _, reg, _, _ = case()
    if problem == "empty_uid":
        reg = replace(reg, provider_uid="")
    if problem == "empty_namespace":
        reg = replace(reg, namespace="")
    if problem == "empty_cluster":
        reg = replace(reg, cluster_uid="")
    if problem == "claim_mismatch":
        reg = replace(reg, work=replace(reg.work, bound_claim_uid="different"))
    ids = {reg.provider_uid}
    for claim in (reg.system, reg.work):
        ids.update([claim.uid, claim.pv_uid, claim.driver_uid])
    absent = None if problem == "observations_missing" else dict.fromkeys(ids, False)
    assert (
        confirm_absence(
            reg,
            observed=absent,
            cluster_uid=reg.cluster_uid,
            namespace=reg.namespace,
            scheduled=False,
            finalizers=False,
        )
        == "pending"
    )
