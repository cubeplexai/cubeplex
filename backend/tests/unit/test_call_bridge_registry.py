"""Unit contracts for the shared call bridge registry."""

from __future__ import annotations

import pytest
from pydantic import BaseModel

from cubeplex.services.call_bridge import catalogue, get_function, register_function
from cubeplex.services.call_bridge import registry as registry_module
from cubeplex.services.call_bridge.types import (
    BridgeFunction,
    FunctionNotFound,
)


class _NoopInput(BaseModel):
    value: int = 0


async def _noop(ctx: object, args: _NoopInput) -> dict[str, object]:
    return {"value": args.value}


def test_chat_function_is_registered() -> None:
    function = get_function("chat")
    assert function.name == "chat"
    schema = function.input_model.model_json_schema()
    assert "prompt" in schema["properties"]
    assert schema["required"] == ["prompt"]


def test_catalogue_describes_chat_for_clients() -> None:
    entries = {entry["name"]: entry for entry in catalogue()}
    assert "chat" in entries
    assert entries["chat"]["description"]
    assert "prompt" in entries["chat"]["input_schema"]["properties"]


def test_unknown_function_raises_not_found() -> None:
    with pytest.raises(FunctionNotFound):
        get_function("does-not-exist")


def test_sandbox_only_function_is_hidden_from_artifacts() -> None:
    function = BridgeFunction(
        name="registry-test-sandbox-only",
        description="sandbox only",
        input_model=_NoopInput,
        handler=_noop,
        allowed_callers=frozenset({"sandbox"}),
    )
    register_function(function)
    try:
        assert function.name not in {entry["name"] for entry in catalogue(surface="artifact")}
        assert function.name in {entry["name"] for entry in catalogue(surface="sandbox")}
        with pytest.raises(FunctionNotFound):
            get_function(function.name, surface="artifact")
        assert get_function(function.name, surface="sandbox").name == function.name
    finally:
        registry_module._FUNCTIONS.pop(function.name, None)


def test_duplicate_registration_is_rejected() -> None:
    function = BridgeFunction(
        name="registry-test-dup",
        description="d",
        input_model=_NoopInput,
        handler=_noop,
    )
    register_function(function)
    try:
        with pytest.raises(ValueError, match="already registered"):
            register_function(function)
    finally:
        registry_module._FUNCTIONS.pop(function.name, None)
