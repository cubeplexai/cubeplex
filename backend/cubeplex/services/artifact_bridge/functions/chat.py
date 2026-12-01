"""``chat`` — one-shot model call for artifact HTML.

Same shape as ``services/conversation_title.py``: a single provider request, no
agent loop, no persistence. Cache policy stays unset because a one-shot call has
no prior context to mark (see backend/docs/prompt-cache-discipline.md).

``max_prompt_chars`` / ``max_output_tokens`` are read once at import, so they
also appear in the discovery schema; changing them needs a restart. The other
limits (rate, timeout) are read per call in ``dispatch``.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field, field_validator

from cubeplex.config import config
from cubeplex.llm.builder import build_chain_model
from cubeplex.llm.resolver import resolve_model_preset
from cubeplex.llm.snapshot import load_llm_snapshot
from cubeplex.services.artifact_bridge.registry import register_function
from cubeplex.services.artifact_bridge.types import (
    ArtifactCallContext,
    ArtifactCallFailed,
    ArtifactFunction,
)
from cubeplex.services.llm_oneshot import run_oneshot_llm

MAX_PROMPT_CHARS = int(config.get("artifact_bridge.max_prompt_chars", 8000))
MAX_OUTPUT_TOKENS = int(config.get("artifact_bridge.max_output_tokens", 1024))

ARTIFACT_CHAT_SYSTEM = (
    "You are answering a question asked inside an artifact the user is currently "
    "viewing. Artifact: {name} ({artifact_type}). {description}\n"
    "Answer directly and concisely, in the language of the question. Do not "
    "repeat the question and do not mention that you are a model."
)


class ChatInput(BaseModel):
    """One question from the artifact UI."""

    prompt: str = Field(min_length=1, max_length=MAX_PROMPT_CHARS)

    @field_validator("prompt")
    @classmethod
    def _reject_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("prompt must not be blank")
        return value


def _system_prompt(ctx: ArtifactCallContext) -> str:
    artifact = ctx.require_artifact()
    return ARTIFACT_CHAT_SYSTEM.format(
        name=artifact.name,
        artifact_type=artifact.artifact_type,
        description=artifact.description or "",
    )


async def _chat(ctx: ArtifactCallContext, args: ChatInput) -> dict[str, Any]:
    if ctx.encryption_backend is None or ctx.session is None:
        raise ArtifactCallFailed("credential vault unavailable")

    artifact = ctx.require_artifact()
    try:
        text = await run_oneshot_llm(
            ctx.session,
            ctx.org_id,
            ctx.encryption_backend,
            load_llm_snapshot=load_llm_snapshot,
            resolve_preset=resolve_model_preset,
            build_chain_model=build_chain_model,
            preset=None,
            system_prompt=_system_prompt(ctx),
            user_prompt=args.prompt,
            max_output_tokens=MAX_OUTPUT_TOKENS,
            operation="artifact_chat",
            trace_metadata={
                "artifact_id": artifact.id,
                "conversation_id": ctx.conversation_id,
                "org_id": ctx.org_id,
            },
            tracer=ctx.tracer,
        )
    except ArtifactCallFailed:
        raise
    except Exception as exc:
        raise ArtifactCallFailed("model call failed") from exc
    return {"text": text}


register_function(
    ArtifactFunction(
        name="chat",
        description=(
            "Ask the organization's configured chat model a single question and "
            "get a text answer. Input: {prompt: string}. Output: {text: string}."
        ),
        input_model=ChatInput,
        handler=_chat,
    )
)
