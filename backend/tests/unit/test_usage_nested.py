"""Parent-turn usage ignores nested sub-model rows billed on the same conversation."""

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import StaticPool
from sqlmodel import SQLModel

from cubeplex.models.billing import BillingEvent, LlmBillingEvent
from cubeplex.models.conversation import Conversation
from cubeplex.models.organization import Organization
from cubeplex.models.user import User
from cubeplex.models.workspace import Workspace
from cubeplex.services.usage import get_session_usage, get_turn_usage

_ORG = "org-nested-usage"
_WS = "ws-nested-usage"
_USER = "usr-nested-usage"
_CONV = "conv-nested-usage"


@pytest.fixture()
async def session():
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    async with engine.begin() as conn:
        await conn.run_sync(SQLModel.metadata.create_all)
    async with AsyncSession(engine, expire_on_commit=False) as db:
        db.add(Organization(id=_ORG, name="Nested", slug="nested-usage"))
        db.add(Workspace(id=_WS, org_id=_ORG, name="Nested"))
        db.add(
            User(
                id=_USER,
                email="nested-usage@test.local",
                hashed_password="x",
                is_active=True,
            )
        )
        db.add(
            Conversation(
                id=_CONV,
                org_id=_ORG,
                workspace_id=_WS,
                creator_user_id=_USER,
                title="nested",
            )
        )
        await db.commit()
        yield db
    await engine.dispose()


def _rows(
    started_at: datetime, *, depth: int, parent: str | None, tokens: int
) -> tuple[BillingEvent, LlmBillingEvent]:
    billing = BillingEvent(
        org_id=_ORG,
        workspace_id=_WS,
        user_id=_USER,
        conversation_id=_CONV,
        event_type="llm_call",
        cost_amount_micro=tokens,
        currency="USD",
        started_at=started_at,
        ended_at=started_at,
        duration_ms=1,
        status="success",
    )
    detail = LlmBillingEvent(
        billing_event_id=billing.id,
        provider="cubeplex",
        model_id="grok-4.6",
        input_tokens=tokens,
        output_tokens=tokens // 10,
        parent_run_id=parent,
        subagent_depth=depth,
    )
    return billing, detail


@pytest.mark.asyncio
async def test_turn_usage_ignores_nested_submodel_calls(session: AsyncSession) -> None:
    """A Code Mode one-shot stays in the session total but not the parent chip."""
    t0 = datetime(2026, 8, 14, 13, 0, tzinfo=UTC)
    for row in (
        _rows(t0, depth=0, parent=None, tokens=100),
        _rows(t0 + timedelta(minutes=1), depth=1, parent="run-parent", tokens=9000),
    ):
        session.add_all(row)
    await session.commit()

    turn, context_tokens = await get_turn_usage(session, _CONV, after=t0)
    assert turn == {
        "input_tokens": 100,
        "output_tokens": 10,
        "cache_read_tokens": 0,
        "cache_write_tokens": 0,
    }
    assert context_tokens == 100

    totals = await get_session_usage(session, _CONV)
    assert totals["total_input_tokens"] == 9100
    assert totals["total_output_tokens"] == 910
