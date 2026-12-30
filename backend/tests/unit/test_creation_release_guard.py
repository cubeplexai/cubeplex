import importlib
from contextlib import asynccontextmanager
from copy import deepcopy
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest

from cubeplex.services import creation_brief as b
from cubeplex.services import creation_delivery as d
from cubeplex.services import creation_release as r
from cubeplex.services import creation_skill as s
from cubeplex.services import creation_store
from cubeplex.skills.service import ResolvedSkill


def release_case(monkeypatch):
    def mock(name, version):
        return ResolvedSkill(
            name,
            name + version,
            "org:" + name,
            "example",
            version,
            "test/" + name + "/" + version + "/",
            "SKILL.md",
            "sha256:" + ("1" if version == "new" else "2") * 64,
        )

    current = [mock(n, "new") for n in (s.MAIN, *s.DEPENDENCIES)]
    grant = r.Policy("v1", current[0], mock(s.MAIN, "old"), tuple(current[1:]))
    approved = {("org", "ws"): grant}
    monkeypatch.setattr(r, "APPROVED", approved)
    resolve = AsyncMock(return_value=current)
    monkeypatch.setattr(s, "_resolve", resolve)
    row = NS(
        org_id="org",
        workspace_id="ws",
        user_id="u",
        conversation_id="conv",
        id="creation",
        key="studio-task",
        generation=1,
        root_run_id="run",
        revision=5,
        state="running",
        data={
            "intent": {"skill": s.MAIN},
            "skill": s.receipt(current) | {"loaded": True, "sandbox_verified": True},
            "studio_request": "exact text",
            "brief_skill_digest": current[0].content_hash,
            "release_revision": "v1",
        },
    )
    return row, approved, resolve


@pytest.mark.parametrize("change", ["digest", "deleted", "empty", "both_removed", "missing_pin"])
async def test_frozen_mismatch_does_not_downgrade(monkeypatch, change):
    row, _, _ = release_case(monkeypatch)
    assert b.current(row) == "exact text"
    if change == "digest":
        row.data["brief_skill_digest"] = "other"
    if change == "deleted":
        row.data.pop("brief_skill_digest")
    if change == "empty":
        row.data["studio_request"] = ""
    if change == "both_removed":
        row.data.pop("brief_skill_digest")
        row.data.pop("studio_request")
    if change == "missing_pin":
        row.data.pop("skill")
    with pytest.raises(ValueError):
        b.current(row)
    with pytest.raises(ValueError):
        await b.check(row, None, {}, [])


@pytest.mark.parametrize(
    "change",
    [
        "ok",
        "before",
        "during",
        "final",
        "revision",
        "digest",
        "request",
        "withdraw_install",
        "final_request",
        "undeclared",
        "replaced",
        "unloaded",
        "unverified",
    ],
)
async def test_delivery_revocation(monkeypatch, change):
    row, approved, resolver = release_case(monkeypatch)
    if change == "unloaded":
        row.data["skill"]["loaded"] = False
    if change == "unverified":
        row.data["skill"]["sandbox_verified"] = False
    row.data["delivery_candidate"] = {"source_proof": r.proof(row)}
    if change == "undeclared":
        row.data["delivery_candidate"].clear()
    if change == "replaced":
        row.data["studio_request"] = "something else"
    live = deepcopy(row)
    if change == "before":
        approved.clear()
    if change == "digest":
        row.data["brief_skill_digest"] = "other"

    @asynccontextmanager
    async def factory():
        yield NS(
            scalar=AsyncMock(return_value=NS(execution_closed_at=None, execution_generation=1))
        )

    factory.begin = factory
    monkeypatch.setattr(
        importlib.import_module("cubeplex.db.engine"), "async_session_maker", factory
    )

    async def lookup(session, ident, lock=False):
        return live if lock else row

    monkeypatch.setattr(creation_store, "by_conversation", lookup)
    monkeypatch.setattr(d, "_decision", AsyncMock(return_value="completed"))
    monkeypatch.setattr(d, "_pending", AsyncMock(return_value=False))

    async def prepare(source):
        if change == "during":
            approved.clear()
        if change == "withdraw_install":
            resolver.side_effect = s.CreationSkillError("revoked")
        if change == "revision":
            live.data["release_revision"] = "v2"
        if change == "request":
            live.data["studio_request"] = "changed"
        return {"files": [{}]}

    monkeypatch.setattr(d, "_prepare", prepare)

    async def still(*args):
        if change == "final":
            approved.clear()
        if change == "final_request":
            live.data["studio_request"] = "late change"
        return True

    monkeypatch.setattr(d, "_still_current", still)
    await d.reconcile_creation("conv")
    if change == "ok":
        assert live.state == "delivered" and live.data.get("delivery")
    else:
        assert live.state == "failed" and not live.data.get("delivery")
        assert live.data["failure"]["attribution"] == "platform"
