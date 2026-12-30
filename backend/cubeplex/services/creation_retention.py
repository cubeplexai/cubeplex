"""Evidence-only terminal inventory review. No provider handle, cluster client or mutation."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass
from datetime import datetime

from cubeplex.models import Conversation, Creation
from cubeplex.models.user_sandbox import UserSandbox
from cubeplex.sandbox.manager import build_sandbox_pvc_name
from cubeplex.services.creation_delivery import candidate_request
from cubeplex.services.creation_project import _check_binding, project_scope
from cubeplex.services.creation_rebuild import Proof
from cubeplex.services.creation_usage import usage_summary


def digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    ).hexdigest()


@dataclass(frozen=True)
class Claim:
    name: str
    uid: str
    pv_uid: str
    driver_uid: str
    bound_claim_uid: str
    box: str


@dataclass(frozen=True)
class Registration:
    identity: str
    namespace: str
    cluster_uid: str
    provider_uid: str
    system: Claim
    work: Claim


@dataclass(frozen=True)
class Receipt:
    # Immutable binding of task identity, candidate, revision and both current volume identities.
    subject: str
    observed_at: datetime
    retain_until: datetime
    manual_hold: bool
    retry_open: bool
    active_runs: int
    unfinished_commands: int
    pending_tasks: int
    notices: int
    clarifications: int
    competing_leases: int
    dependent_jobs: int
    unresolved_generations: int
    foreign_references: int
    attached_volumes: int
    provider_paused: bool
    settlement: str
    usage_revision: int
    usage_count: int
    ledger_matched: bool
    unique_draft: bool
    draft_inventory_verified: bool
    archive: str | None
    delivery_digest: str | None
    durable: bool
    restarted: bool
    digest_verified: bool
    restored_box: str | None
    restored_pvc_uid: str | None
    editable: bool
    download_verified: bool


@dataclass(frozen=True)
class Review:
    disposition: str
    blockers: tuple[str, ...]
    fingerprint: str | None


def identity(c: Creation, box: UserSandbox):
    return digest(
        [
            c.org_id,
            c.workspace_id,
            c.user_id,
            c.id,
            c.key,
            c.conversation_id,
            c.generation,
            c.root_run_id,
            project_scope(c),
            box.id,
            box.sandbox_id,
        ]
    )


def subject(c: Creation, box: UserSandbox, registration: Registration):
    return digest(
        [
            identity(c, box),
            c.revision,
            c.state,
            asdict(registration),
            c.data.get("delivery"),
            box.last_activity_at.isoformat(),
            box.paused_at.isoformat(),
        ]
    )


def plan(
    c: Creation,
    v: Conversation,
    box: UserSandbox,
    registered: Registration,
    observed: Registration,
    r: Receipt,
    *,
    namespace: str,
    cluster_uid: str,
    pvc_prefix: str,
    now: datetime,
    max_age_seconds: int,
    expired_retry_at: datetime | None = None,
    rebuild: Proof | None = None,
) -> Review:
    issues = []

    def require(condition, code):
        if not condition:
            issues.append(code)

    try:
        require(
            c.state in {"delivered", "failed", "cancelled"}
            and c.data["intent"]["skill"] == "finance-report-video",
            "not_terminal_video",
        )
        require(
            (v.id, v.org_id, v.workspace_id, v.creator_user_id)
            == (c.conversation_id, c.org_id, c.workspace_id, c.user_id)
            and v.deleted_at is None,
            "conversation_binding",
        )
        require(
            type(c.generation) is int
            and c.generation >= 0
            and c.generation == v.execution_generation
            and type(c.revision) is int
            and c.revision > 0
            and c.root_run_id,
            "generation_unproven",
        )
        _check_binding(c)
        require(
            box.provider == "cubepod"
            and c.data["project"]["provider"] == "cubepod"
            and box.scope_type == "conversation"
            and box.scope_id == project_scope(c)
            and (box.org_id, box.workspace_id, box.user_id) == (c.org_id, c.workspace_id, c.user_id)
            and box.id
            and box.sandbox_id
            and box.deleted_at is None,
            "sandbox_binding",
        )
        require(
            box.status == "paused"
            and box.paused_at
            and box.paused_at <= r.observed_at
            and box.last_activity_at <= r.observed_at
            and r.provider_paused is True,
            "not_quiescent",
        )
        require(
            box.cleanup_action is None
            and box.cleanup_requested_at is None
            and (box.in_use_until is None or box.in_use_until <= r.observed_at),
            "sandbox_busy",
        )
        # A stale lease is not proof that the old writer is gone.
        require(
            c.data.get("preparing") is None and c.data.get("snapshot_lease") is None,
            "lease_unresolved",
        )
        require(
            c.data.get("cleanup_pending", False) is False
            and c.data.get("pending_hitl", []) == []
            and c.data.get("active_runs") == []
            and c.data.get("pending_background") == 0
            and c.data.get("pending_notices") == 0,
            "progress_unproven",
        )
        require(
            r.manual_hold is False and r.retry_open is False and r.retain_until <= now,
            "retention_or_retry",
        )
        require(
            0 < max_age_seconds and 0 <= (now - r.observed_at).total_seconds() <= max_age_seconds,
            "stale_evidence",
        )
        for name in (
            "active_runs",
            "unfinished_commands",
            "pending_tasks",
            "notices",
            "clarifications",
            "competing_leases",
            "dependent_jobs",
            "unresolved_generations",
            "foreign_references",
            "attached_volumes",
        ):
            value = getattr(r, name)
            require(type(value) is int and value == 0, name)
        require(
            registered == observed
            and observed.identity == identity(c, box)
            and observed.namespace == namespace
            and namespace
            and cluster_uid
            and observed.cluster_uid == cluster_uid,
            "registration_mismatch",
        )
        expected = build_sandbox_pvc_name(
            pvc_prefix, c.workspace_id, "conversation", project_scope(c)
        )
        require(
            pvc_prefix
            and observed.work.name == expected + "-workspace-pvc"
            and observed.system.name == box.sandbox_id + "-rootfs-pvc",
            "claim_name",
        )
        ids = [observed.provider_uid]
        for claim in (observed.system, observed.work):
            require(
                claim.box == box.sandbox_id and claim.bound_claim_uid == claim.uid, "claim_owner"
            )
            ids.extend([claim.uid, claim.pv_uid, claim.driver_uid])
        require(
            all(isinstance(x, str) and x.strip() for x in ids) and len(set(ids)) == len(ids),
            "volume_identity",
        )
        stamp = subject(c, box, observed)
        require(r.subject == stamp, "evidence_binding")
        usage = usage_summary(c)
        require(
            usage["complete"] is True
            and type(r.usage_revision) is int
            and usage["revision"] == r.usage_revision
            and type(r.usage_count) is int
            and type(c.data.get("dispatch_count", 0)) is int
            and usage["watermark"] == r.usage_count == c.data.get("dispatch_count", 0),
            "usage_unsealed",
        )
        billed = {
            "delivered": {"settled"},
            "cancelled": {"settled", "waived"},
            "failed": {"waived"},
        }
        allowed = billed.get(c.state, set())
        if r.usage_count == 0:
            allowed = {"confirmed_zero"}
        require(r.settlement in allowed and r.ledger_matched is True, "unsettled")
        require(r.unique_draft is False and r.draft_inventory_verified is True, "draft_unproven")
        delivery = c.data.get("delivery")
        if c.state == "delivered":
            candidate_request(delivery, c.data["intent"]["required_roles"])
            pin = delivery["project_pin"]
            require(
                delivery.get("id")
                and pin["schema"] == 1
                and re.fullmatch("[0-9a-f]{64}", pin["digest"]),
                "project_pin_unproven",
            )
            require(not c.data.get("cancel") and not c.data.get("failure"), "terminal_conflict")
            require(
                isinstance(delivery, dict)
                and delivery.get("checks") == "passed"
                and delivery.get("files")
                and delivery.get("snapshot_id") == r.archive
                and isinstance(r.archive, str)
                and re.fullmatch("snap-[0-9a-f]{64}", r.archive)
                and r.delivery_digest == digest(delivery),
                "delivery_unbound",
            )
            require(
                r.durable is True
                and r.digest_verified is True
                and r.editable is True
                and r.download_verified is True
                and (
                    (
                        rebuild is None
                        and r.restarted is True
                        and r.restored_box
                        and r.restored_box != box.sandbox_id
                        and r.restored_pvc_uid
                        and r.restored_pvc_uid not in ids
                    )
                    or (
                        type(rebuild) is Proof
                        and r.restarted is False
                        and r.restored_box is None
                        and r.restored_pvc_uid is None
                        and rebuild.valid(registered.identity, delivery)
                    )
                ),
                "restore_unproven",
            )
        elif c.state == "failed":
            require(
                not delivery
                and not c.data.get("cancel")
                and (
                    c.data["failure"]["retryable"] is False
                    or (
                        c.data["failure"]["retryable"] is True
                        and expired_retry_at is not None
                        and expired_retry_at <= now
                    )
                )
                and c.data["failure"]["attribution"] == "platform"
                and c.data["failure"]["attempt_id"] == c.root_run_id,
                "failure_unproven",
            )
        elif c.state == "cancelled":
            cancel = c.data["cancel"]
            require(
                not delivery
                and not c.data.get("failure")
                and cancel.get("stopped_at")
                and cancel.get("accepted_at")
                and cancel.get("effective_at")
                and type(cancel.get("usage_sequence")) is int
                and 0 <= cancel["usage_sequence"] <= r.usage_count,
                "cancel_unproven",
            )
        if not issues:
            return Review("review_only", (), stamp)
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError, IndexError):
        issues.append("invalid_or_missing_evidence")
    return Review("hold", tuple(issues), None)


def confirm_absence(
    registration: Registration,
    *,
    cluster_uid: str,
    namespace: str,
    observed: dict[str, bool | None] | None,
    scheduled: bool | None,
    finalizers: bool | None,
) -> str:
    """Read-only evidence classification. Never request a cleanup or release."""
    if not isinstance(registration, Registration):
        return "pending"
    if (cluster_uid, namespace) != (registration.cluster_uid, registration.namespace):
        return "wrong_scope"
    if not isinstance(observed, dict) or scheduled is not False or finalizers is not False:
        return "pending"
    ids = [registration.provider_uid]
    for claim in (registration.system, registration.work):
        if not isinstance(claim, Claim) or claim.uid != claim.bound_claim_uid:
            return "pending"
        ids.extend((claim.uid, claim.pv_uid, claim.driver_uid))
    if not all(isinstance(x, str) and x.strip() for x in [cluster_uid, namespace, *ids]):
        return "pending"
    expected = set(ids)
    if (
        len(expected) != 7
        or set(observed) != expected
        or not all(observed[u] is False for u in expected)
    ):
        return "pending"
    return "released"
