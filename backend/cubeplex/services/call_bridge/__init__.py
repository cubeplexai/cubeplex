"""Shared call bridge: named, schema-validated functions for callers outside the agent loop.

Front doors today are the artifact route (``api/routes/v1/artifacts.py``) and
the internal sandbox context route (``api/routes/internal_context.py``). Adding
a capability means adding a module under ``functions/`` — limits, validation,
and error translation are shared here.
"""

from cubeplex.services.call_bridge.dispatch import (
    artifact_policy,
    dispatch,
    enforce_rate_limit,
    sandbox_policy,
)
from cubeplex.services.call_bridge.registry import (
    catalogue,
    get_function,
    register_function,
)
from cubeplex.services.call_bridge.types import (
    BridgeDisabled,
    BridgeFunction,
    CallContext,
    CallError,
    CallFailed,
    CallInvalidInput,
    CallRateLimited,
    CallSurface,
    DispatchPolicy,
    FunctionNotFound,
)

__all__ = [
    "BridgeDisabled",
    "BridgeFunction",
    "CallContext",
    "CallError",
    "CallFailed",
    "CallInvalidInput",
    "CallRateLimited",
    "CallSurface",
    "DispatchPolicy",
    "FunctionNotFound",
    "artifact_policy",
    "catalogue",
    "dispatch",
    "enforce_rate_limit",
    "get_function",
    "register_function",
    "sandbox_policy",
]
