"""Pin inputs before admission, without holding database row locks over provider calls."""

from datetime import UTC, datetime
from uuid import uuid4

from fastapi import HTTPException

from cubeplex.db.engine import async_session_maker
from cubeplex.sandbox.base import SandboxError
from cubeplex.services.creation_recovery import (
    claim_mount,
    mount_holder,
    mount_slots,
    recover_mount,
)
from cubeplex.services.creation_store import by_conversation, patch


async def prepare_creation(conversation_id: str) -> None:
    from cubeplex.services.creation_project import ProjectError, prepare_project
    from cubeplex.services.creation_skill import CreationSkillError, pin_skill

    token = uuid4().hex
    now = datetime.now(UTC).timestamp()
    async with async_session_maker() as session:
        row = await by_conversation(session, conversation_id, lock=True)
        if row is None or row.state != "allocated" or not row.data.get("intent"):
            raise HTTPException(409, "Creation not available for preparation")
        if row.data.get("project") and row.data.get("skill"):
            from cubeplex.services.creation_release import proof

            try:
                proof(row)
            except CreationSkillError as exc:
                raise HTTPException(409, "Creation binding unavailable") from exc
            return
        await recover_mount(session, row)
        lease = row.data.get("preparing") or {}
        if lease.get("provisioning") or lease.get("until", 0) > now:
            raise HTTPException(409, "Creation preparation in progress")
        patch(row, preparing={"token": token, "until": now + 600})
        await session.commit()
    failure: str | None = None
    try:
        receipt = await pin_skill(row)
        async with mount_slots, mount_holder.begin() as holder:
            if not await claim_mount(holder, token):
                raise HTTPException(409, "Preparation busy")
            # Stop may win while the package is being verified. Never start
            # provisioning on behalf of a stale holder.
            async with async_session_maker() as session:
                check = await by_conversation(session, conversation_id, lock=True)
                if check is None or (check.data.get("preparing") or {}).get("token") != token:
                    raise HTTPException(409, "Preparation superseded")
                if (
                    check.state != "allocated"
                    or check.data["preparing"]["until"] <= datetime.now(UTC).timestamp()
                ):
                    patch(check, preparing=None)
                    await session.commit()
                    raise HTTPException(409, "Preparation closed")
                # Unlike a read-only package lookup, a mount can outlive a timeout.
                # Require completion evidence before another worker or stop can win.
                patch(
                    check,
                    mount_nonce=token,
                    preparing={
                        **check.data["preparing"],
                        "provisioning": True,
                        "guarded": True,
                        "reserved": False,
                    },
                )
                await session.commit()
            # This row is detached. Supply the fresh pin to restore without
            # publishing partial readiness before the final lease check.
            row.data = {**row.data, "skill": receipt, "mount_nonce": token}
            try:
                project = await prepare_project(row)
            except (SandboxError, TimeoutError) as exc:
                # A lost provider response cannot prove the mount was never created.
                # Leave the lease and nonce for recover_mount, including during stop.
                raise HTTPException(503, detail={"code": "project_outcome_unknown"}) from exc
    except CreationSkillError:
        failure = "skill_unavailable"
    except ProjectError:
        failure = "project_unavailable"
    async with async_session_maker() as session:
        current = await by_conversation(session, conversation_id, lock=True)
        if (
            current
            and current.state == "stopping"
            and (current.data.get("preparing") or {}).get("token") == token
        ):
            patch(current, preparing=None)
            await session.commit()
            raise HTTPException(409, "Creation stopped during preparation")
        if (
            current is None
            or current.state != "allocated"
            or (current.data.get("preparing") or {}).get("token") != token
        ):
            raise HTTPException(409, "Creation changed during preparation")
        if failure:
            current.state = "failed"
            patch(
                current,
                preparing=None,
                failure={
                    "code": failure,
                    "retryable": False,
                    "attempt_id": token,
                    "attribution": "platform",
                },
            )
        else:
            patch(current, preparing=None, skill=receipt, project=project)
        await session.commit()
    if failure:
        raise HTTPException(409, detail={"code": failure})
