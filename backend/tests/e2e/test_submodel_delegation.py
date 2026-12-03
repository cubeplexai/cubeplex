"""Sub-model calls bill the parent run without inflating its turn usage.

The plan's cross-replica case is the Redis counter the bridge replicas share.
This covers that counter against the test Redis, and the billing row the call
writes, without standing up a second backend process.
"""

from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
import redis.asyncio as redis_asyncio
from sqlalchemy import select

from cubeplex.cache import reset_for_tests, set_redis
from cubeplex.config import config
from cubeplex.models.billing import BillingEvent, LlmBillingEvent
from cubeplex.services.call_bridge.functions import llm as llm_module
from cubeplex.services.call_bridge.types import CallContext, CallRateLimited
from cubeplex.services.llm_oneshot import OneshotUsage
from cubeplex.services.usage import get_session_usage, get_turn_usage
from tests.e2e.billing_fixtures import (
    _db_session,
    _ensure_conversation,
    _ensure_org,
    _ensure_user,
    _ensure_workspace,
)

pytestmark = pytest.mark.e2e

_ORG = "org-submodel-delegation"
_WS = "ws-submodel-delegation"
_USER = "usr-submodel-delegation"
_CONV = "conv-submodel-delegation"


def _ctx(session: Any) -> CallContext:
    return CallContext(
        org_id=_ORG,
        workspace_id=_WS,
        user_id=_USER,
        role="member",  # type: ignore[arg-type]
        conversation_id=_CONV,
        surface="sandbox",
        session=session,
        encryption_backend=object(),  # type: ignore[arg-type]
        run_id="run-parent",
        command_id="cmd-submodel",
    )


def _snapshot() -> SimpleNamespace:
    price = SimpleNamespace(input=1.0, output=2.0, cache_read=0.0, cache_write=0.0)
    model = SimpleNamespace(id="gpt", cost=price)
    return SimpleNamespace(providers={"openai": SimpleNamespace(models=[model])})


@pytest.mark.asyncio
async def test_generate_bills_the_parent_run_without_changing_turn_usage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_oneshot(*_args: Any, **kwargs: Any) -> str:
        await kwargs["on_usage"](
            OneshotUsage(
                operation="codemode_generate",
                model_id="gpt",
                provider_id="openai",
                input_tokens=1000,
                output_tokens=10,
                metadata={},
            )
        )
        return "done"

    monkeypatch.setattr(llm_module, "run_oneshot_llm", fake_oneshot)
    monkeypatch.setattr(llm_module, "load_llm_snapshot", lambda *_a, **_k: _snapshot_async())
    monkeypatch.setattr(llm_module, "record_llm_call", lambda *_a, **_k: None)

    started = datetime.now(UTC)
    async with _db_session() as session:
        await _ensure_org(session, _ORG)
        await _ensure_workspace(session, ws_id=_WS, org_id=_ORG)
        await _ensure_user(session, user_id=_USER)
        await _ensure_conversation(session, conv_id=_CONV, org_id=_ORG, ws_id=_WS, user_id=_USER)
        before, _ = await get_turn_usage(session, _CONV, after=started)

        result = await llm_module._generate(
            _ctx(session), llm_module.GenerateInput(prompt="summarize")
        )
        assert result == {"text": "done"}

        after, context_tokens = await get_turn_usage(session, _CONV, after=started)
        assert after == before
        assert context_tokens == 0
        totals = await get_session_usage(session, _CONV)
        assert totals["total_input_tokens"] >= 1000

        detail = (
            (
                await session.execute(
                    select(LlmBillingEvent).where(LlmBillingEvent.parent_run_id == "run-parent")
                )
            )
            .scalars()
            .first()
        )
        assert detail is not None
        assert detail.subagent_depth == 1
        assert detail.input_tokens == 1000
        billing = await session.get(BillingEvent, detail.billing_event_id)
        assert billing is not None
        assert billing.event_type == "llm_call"
        assert billing.conversation_id == _CONV


async def _snapshot_async() -> SimpleNamespace:
    return _snapshot()


@pytest.mark.asyncio
async def test_concurrency_cap_is_enforced_on_the_shared_redis() -> None:
    """Replicas share this counter, so the cap holds without a second process."""
    client = redis_asyncio.from_url(config.get("redis.url", "redis://127.0.0.1:6379/0"))
    set_redis(client)
    held: list[Any] = []
    try:
        for _ in range(llm_module.MAX_CONCURRENCY):
            slot = llm_module._concurrency_slot(_ctx(session=object()))
            await slot.__aenter__()
            held.append(slot)
        with pytest.raises(CallRateLimited):
            async with llm_module._concurrency_slot(_ctx(session=object())):
                pass
    finally:
        for slot in held:
            await slot.__aexit__(None, None, None)
        await client.aclose()
        reset_for_tests()
