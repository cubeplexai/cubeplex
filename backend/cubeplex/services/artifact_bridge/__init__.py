"""Artifact call bridge: named, validated functions callable from artifact HTML.

Front door today is the authenticated workspace route in
``api/routes/v1/artifacts.py``. Adding a capability means adding a module under
``functions/`` — limits, validation, and error translation are shared here.
"""

from cubeplex.services.artifact_bridge.dispatch import (
    artifact_policy,
    dispatch,
    sandbox_policy,
)
from cubeplex.services.artifact_bridge.registry import (
    catalogue,
    get_function,
    register_function,
)
from cubeplex.services.artifact_bridge.types import (
    ArtifactBridgeDisabled,
    ArtifactCallContext,
    ArtifactCallError,
    ArtifactCallFailed,
    ArtifactCallInvalidInput,
    ArtifactCallRateLimited,
    ArtifactFunction,
    ArtifactFunctionNotFound,
    DispatchPolicy,
)

__all__ = [
    "ArtifactBridgeDisabled",
    "ArtifactCallContext",
    "ArtifactCallError",
    "ArtifactCallFailed",
    "ArtifactCallInvalidInput",
    "ArtifactCallRateLimited",
    "ArtifactFunction",
    "ArtifactFunctionNotFound",
    "DispatchPolicy",
    "artifact_policy",
    "catalogue",
    "dispatch",
    "get_function",
    "register_function",
    "sandbox_policy",
]
