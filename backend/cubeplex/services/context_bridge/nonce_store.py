"""Short-lived command nonces for sandbox context calls.

A nonce is written after a managed command is reserved and deleted when that
command reaches a terminal status. The key is the command id; the value binds
the nonce to the sandbox the sidecar already authenticated.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from cubeplex.cache import RedisHandle


@dataclass(frozen=True)
class CommandNonce:
    nonce: str
    command_id: str
    sandbox_instance_id: str
    conversation_id: str
    org_id: str
    workspace_id: str
    user_id: str
    run_id: str
    status: str
    provider_ref: str | None = None
    # The execute/monitor tool call this command belongs to. Nested progress
    # events join the chat card on this id. Empty on nonces written before
    # the field existed; those commands simply publish no nested steps.
    tool_call_id: str = ""
    # UTC ISO-8601 deadline for execute or monitor commands, so internal context
    # calls can clamp per-call timeouts to the command's remaining budget.
    deadline_at: str | None = None


def nonce_key(prefix: str, command_id: str) -> str:
    return f"{prefix}:codemode:nonce:{command_id}"


def _payload(command: CommandNonce) -> dict[str, Any]:
    return {
        "nonce": command.nonce,
        "command_id": command.command_id,
        "sandbox_instance_id": command.sandbox_instance_id,
        "conversation_id": command.conversation_id,
        "org_id": command.org_id,
        "workspace_id": command.workspace_id,
        "user_id": command.user_id,
        "run_id": command.run_id,
        "status": command.status,
        "provider_ref": command.provider_ref,
        "tool_call_id": command.tool_call_id,
        "deadline_at": command.deadline_at,
    }


def _parse(raw: str) -> CommandNonce | None:
    try:
        payload = json.loads(raw)
    except (TypeError, ValueError):
        return None
    required = (
        "nonce",
        "command_id",
        "sandbox_instance_id",
        "conversation_id",
        "org_id",
        "workspace_id",
        "user_id",
        "run_id",
        "status",
    )
    values = tuple(payload.get(key) for key in required)
    if not all(isinstance(value, str) and value for value in values):
        return None
    provider_ref = payload.get("provider_ref")
    deadline_at = payload.get("deadline_at")
    return CommandNonce(
        nonce=values[0],
        command_id=values[1],
        sandbox_instance_id=values[2],
        conversation_id=values[3],
        org_id=values[4],
        workspace_id=values[5],
        user_id=values[6],
        run_id=values[7],
        status=values[8],
        provider_ref=provider_ref if isinstance(provider_ref, str) and provider_ref else None,
        tool_call_id=payload.get("tool_call_id")
        if isinstance(payload.get("tool_call_id"), str)
        else "",
        deadline_at=deadline_at if isinstance(deadline_at, str) and deadline_at else None,
    )


async def store_command_nonce(
    redis: RedisHandle,
    command: CommandNonce,
    *,
    ttl_seconds: int,
) -> None:
    await redis.client.set(
        nonce_key(redis.key_prefix, command.command_id),
        json.dumps(_payload(command), separators=(",", ":")),
        ex=max(1, ttl_seconds),
    )


async def load_command_nonce(redis: RedisHandle, command_id: str) -> CommandNonce | None:
    raw = await redis.client.get(nonce_key(redis.key_prefix, command_id))
    if raw is None:
        return None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8")
    if not isinstance(raw, str):
        return None
    return _parse(raw)


async def mark_command_nonce_running(
    redis: RedisHandle,
    command_id: str,
    provider_ref: str,
) -> None:
    """Backfill the provider handle without extending the original TTL."""
    key = nonce_key(redis.key_prefix, command_id)
    raw = await redis.client.get(key)
    if raw is None:
        return
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8")
    command = _parse(raw) if isinstance(raw, str) else None
    if command is None:
        return
    ttl = await redis.client.ttl(key)
    updated = CommandNonce(
        nonce=command.nonce,
        command_id=command.command_id,
        sandbox_instance_id=command.sandbox_instance_id,
        conversation_id=command.conversation_id,
        org_id=command.org_id,
        workspace_id=command.workspace_id,
        user_id=command.user_id,
        run_id=command.run_id,
        status="running",
        provider_ref=provider_ref,
        tool_call_id=command.tool_call_id,
        deadline_at=command.deadline_at,
    )
    await redis.client.set(
        key,
        json.dumps(_payload(updated), separators=(",", ":")),
        ex=ttl if isinstance(ttl, int) and ttl > 0 else 3600,
    )


async def delete_command_nonce(redis: RedisHandle, command_id: str | None) -> None:
    if not command_id:
        return
    await redis.client.delete(nonce_key(redis.key_prefix, command_id))
