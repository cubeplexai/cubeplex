"""A fresh provider view. Do not modify the checkpoint or compaction inputs."""

import asyncio
import re

from cubeloop.agent.types import AgentContext
from cubeloop.middleware.base import Middleware
from cubeloop.providers.base import (
    AssistantMessage,
    Message,
    TextContent,
    ToolCall,
    ToolResultMessage,
    UserMessage,
    is_synthetic_message,
    synthetic_user_message,
)

_HF_HELP = re.compile(
    r"(?m)^USAGE hyperframes (?:render|snapshot|check) \[OPTIONS\] \[DIR\][ \t]*$"
)


def _successful(message: ToolResultMessage) -> bool:
    details = message.details
    return not message.is_error and (
        not isinstance(details, dict)
        or (details.get("status", "exited") == "exited" and details.get("exit_code", 0) == 0)
    )


def studio_view(view: list[Message], *, revising: bool = False) -> list[Message]:
    out: list[Message | None] = list(view)
    seen: set[str] = set()
    last_reminder = None
    for i in range(len(view) - 1, -1, -1):
        m = view[i]
        if isinstance(m, UserMessage):
            if m.metadata.get("synthetic_source") == "todo_stale_reminder":
                if last_reminder is not None and last_reminder.content == m.content:
                    out[i] = None
                last_reminder = m
            else:
                seen.clear()
                last_reminder = None
            continue
        if not isinstance(m, ToolResultMessage) or m.tool_name != "execute" or not _successful(m):
            continue
        if len(m.content) != 1 or not isinstance(m.content[0], TextContent):
            continue
        text = m.content[0].text
        if len(text) < 512:
            continue
        duplicate = text in seen
        seen.add(text)
        body = text
        if i < len(view) - 12 and duplicate:
            body = "[Identical successful execute output repeated later in this context.]"
        elif i < len(view) - 12 and len(text) > 3600 and text.count("\n") >= 24:
            body = (
                text[:1200]
                + f"\n[Older execute output shortened by {len(text) - 2000} characters in this view only. Verify source files before using omitted values.]\n"
                + text[-800:]
            )
        # CLI option tables pad every row to the longest flag. Keep line
        # boundaries, leading spaces, internal spacing and the prior truncation
        # boundaries, so no more or fewer facts reach the model.
        if _HF_HELP.search(text):
            body = "\n".join(
                line.rstrip(" ") if line.endswith("    ") else line for line in body.split("\n")
            )
        if body != text:
            content = m.content[0].model_copy(update={"text": body})
            out[i] = m.model_copy(update={"content": [content]})
    result = [m for m in out if m is not None]
    return result if revising else _guide_reads(result)


_INSPECT = re.compile(
    r"(?:^|[;&|]\s*)(?:cat|grep|sed|head|tail|rg|less)\s+[^;&|\n]*?\bshort_video\.py\b"
)
_GUIDE = (
    "已连续查看短片脚本。若本轮符合已加载的短片流程，请依据原文和已给出的字段生成 short-plan.json，"
    "直接执行 short_video.py prepare short-plan.json，按回执审阅画面，再执行 render 与 finish。"
    "脚本内部完成锁文件和预检。除非遇到具体错误，不必继续阅读实现。条件不符时走通用流程。"
)


def _guide_reads(view: list[Message]) -> list[Message]:
    """Add one reminder to the model view per streak, never to persisted events."""
    streak = 0
    pending = None
    for i, msg in enumerate(view):
        if isinstance(msg, AssistantMessage):
            calls = [b for b in msg.content if isinstance(b, ToolCall)]
            if len(calls) == 1 and calls[0].name == "execute":
                command = calls[0].arguments.get("command")
                if (
                    isinstance(command, str)
                    and _INSPECT.search(command)
                    and not re.search(
                        r"short_video\.py[\x22\x27]?\s+(prepare|render|finish)\b", command
                    )
                ):
                    pending = calls[0].id
                    continue
        elif (
            isinstance(msg, ToolResultMessage)
            and pending
            and msg.tool_call_id == pending
            and msg.tool_name == "execute"
            and _successful(msg)
            and len(msg.content) == 1
            and isinstance(msg.content[0], TextContent)
        ):
            streak += 1
            pending = None
            if streak == 2 and _GUIDE not in msg.content[0].text:
                block = msg.content[0]
                view[i] = msg.model_copy(
                    update={
                        "content": [
                            block.model_copy(update={"text": block.text + "\n[Studio] " + _GUIDE})
                        ]
                    }
                )
            continue
        pending = None
        streak = 0
    return view


class RevisionModeMiddleware(Middleware):
    async def transform_context(
        self, messages: list[Message], *, ctx: AgentContext, signal: asyncio.Event | None = None
    ) -> list[Message]:
        if not messages or any(
            is_synthetic_message(m) and m.metadata.get("synthetic_source") == "studio_creation_mode"
            for m in messages
        ):
            return messages
        control = synthetic_user_message(
            "制作模式为修改已有作品。所选基版的工程已恢复。请按技能的修改流程在该工程内完成本轮要求，"
            "保留未要求改动的内容，不要切换到新建流程。",
            source="studio_creation_mode",
        )
        # Keep user instructions byte-for-byte intact, including the re-pinned
        # request when compaction has removed the original from this view.
        anchor = next(
            (
                i + 1
                for i, m in enumerate(messages)
                if isinstance(m, UserMessage)
                and (
                    not is_synthetic_message(m)
                    or m.metadata.get("synthetic_source") == "studio_creation_request"
                )
            ),
            0,
        )
        return [*messages[:anchor], control, *messages[anchor:]]
