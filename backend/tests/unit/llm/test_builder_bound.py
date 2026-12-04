"""builder.build_bound_model — bind max_tokens/temperature/reasoning per-leg."""

import pytest

from cubeplex.llm.builder import build_bound_model
from cubeplex.llm.config import ModelConfig, ModelCost, ProviderConfig
from cubeplex.llm.snapshot import LLMSnapshot


def _snap_with_model() -> LLMSnapshot:
    return LLMSnapshot(
        providers={
            "acme": ProviderConfig(
                api="openai-completions",
                base_url="https://x",
                api_key="k",
                models=[
                    ModelConfig(
                        id="m1",
                        name="m1",
                        reasoning=True,
                        context_window=128000,
                        max_tokens=42000,
                        cost=ModelCost(input=1.5, output=2.5),
                    )
                ],
            )
        },
        model_presets=(),
        task_routing={},
    )


def test_build_bound_model_returns_cubeloop_boundmodel():
    bm = build_bound_model(_snap_with_model(), "acme/m1")
    from cubeloop.providers.base import BoundModel

    assert isinstance(bm, BoundModel)
    assert bm.spec.id == "m1"
    assert bm.spec.provider_id == "acme"
    assert bm.spec.cost is not None
    assert bm.spec.cost.input == 1.5
    assert bm.spec.cost.output == 2.5


def test_build_bound_model_unknown_provider():
    snap = LLMSnapshot(providers={}, model_presets=(), task_routing={})
    with pytest.raises(ValueError, match="acme"):
        build_bound_model(snap, "acme/m1")


def test_build_bound_model_unknown_model_id():
    with pytest.raises(ValueError, match="m99"):
        build_bound_model(_snap_with_model(), "acme/m99")
