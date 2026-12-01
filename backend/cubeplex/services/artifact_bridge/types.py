"""Types for the shared call bridge.

Two front doors call through here: artifact HTML on the public API, and a
managed sandbox command through the egress exchange. Functions are registered
declaratively (see ``functions/``). Limits, validation, and error translation
are shared; anything that differs by caller lives on :class:`DispatchPolicy`.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from cubeplex.credentials.encryption import EncryptionBackend
    from cubeplex.models import Artifact, Role

CallSurface = Literal["artifact", "sandbox"]


class ArtifactCallError(Exception):
    """Base error for bridge calls; the route maps these onto HTTP statuses."""


class ArtifactFunctionNotFound(ArtifactCallError):
    """The requested function name is not registered for this surface."""


class ArtifactCallInvalidInput(ArtifactCallError):
    """Arguments did not validate against the function's input model."""


class ArtifactCallRateLimited(ArtifactCallError):
    """The caller exceeded the per-minute budget for this function."""


class ArtifactCallFailed(ArtifactCallError):
    """The function ran but produced no result (provider error, timeout)."""


class ArtifactBridgeDisabled(ArtifactCallFailed):
    """The bridge is switched off in configuration."""


@dataclass(frozen=True)
class ArtifactCallContext:
    """Everything a bridge function may need to stay scoped and authorized.

    Built by the route, never by the function. ``surface`` is which front door
    the call came through; ``artifact`` is set only for the artifact route, and
    ``run_id`` / ``command_id`` only for a managed sandbox command.
    """

    org_id: str
    workspace_id: str
    user_id: str
    role: Role
    conversation_id: str
    surface: CallSurface = "artifact"
    artifact: Artifact | None = None
    session: AsyncSession | None = None
    encryption_backend: EncryptionBackend | None = None
    tracer: Any | None = None
    run_id: str | None = None
    command_id: str | None = None

    def require_artifact(self) -> Artifact:
        """The artifact route always sets this; a sandbox caller must not reach here."""
        if self.artifact is None:
            raise ArtifactCallFailed("artifact context required")
        return self.artifact


@dataclass(frozen=True)
class DispatchPolicy:
    """Surface-specific limits, supplied by the route so dispatch stays branch-free.

    ``quota_key`` names the counter family; ``quota_scope`` is the id it is keyed
    on (the artifact id's user scope, or the command id). ``on_llm_usage`` is how
    billing stays different: the artifact route passes ``None`` and records nothing.
    """

    quota_scope: str
    quota_key: str
    quota_limit: int
    timeout_seconds: float
    on_llm_usage: Callable[[dict[str, Any]], Awaitable[None]] | None = None


@dataclass(frozen=True)
class ArtifactFunction:
    """One callable capability exposed to a bridge caller."""

    name: str
    description: str
    input_model: type[BaseModel]
    handler: Callable[[ArtifactCallContext, Any], Awaitable[dict[str, Any]]]
    allowed_callers: frozenset[CallSurface] = field(default_factory=lambda: frozenset({"artifact"}))
    rate_limit_per_minute: int | None = None
    timeout_seconds: float | None = None
    # None on either limit field means "use the DispatchPolicy / config default".
