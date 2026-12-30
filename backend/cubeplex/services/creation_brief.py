"""Frozen Studio instruction and output checks for an explicitly selected private skill."""

from __future__ import annotations

import hashlib
import html
import json
import os
import re
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from cubeplex.models.creation import Creation
    from cubeplex.sandbox.base import Sandbox

REQUEST_FILE = "/workspace/.creation-request.txt"
HINT = (
    "Keep the original request, .studio-source.json and frozen brief intact. "
    "Resolve voice availability and decide subtitle delivery before freezing. "
    "Bind the exact subtitle basename at freeze time (--subtitles for project_preview.py). "
    "Use the pinned skill's review and final check before save_artifact. "
    "Reuse a valid render. Save and declare only the checked filenames and bytes. "
    "Never delete or recreate the frozen brief to clear an error."
)


def freeze(content: str) -> dict[str, str]:
    digest = os.environ.get("STUDIO_BRIEF_SKILL_DIGEST")
    if not digest:
        return {}
    before, sep, raw = content.rpartition("\n本轮要求 JSON：\n")
    if not sep or "\n历史材料 JSON：\n" not in before:
        return {}
    try:
        obj = json.loads(raw)
        theme = obj.get("theme") if isinstance(obj, dict) else None
    except ValueError as exc:
        raise ValueError("Invalid Studio request") from exc
    if not isinstance(theme, str):
        return {}
    # A style-only or conversation-led creation still needs a bound input.
    # Preserve just the current request verbatim, never the reference history.
    return {"studio_request": theme.strip() or raw, "brief_skill_digest": digest}


def current(row: Creation) -> str | None:
    value = row.data.get("studio_request")
    if not {
        "studio_request",
        "brief_skill_digest",
        "release_revision",
        "release_parent",
    }.intersection(row.data):
        return None
    skill = row.data.get("skill")
    digest = row.data.get("brief_skill_digest")
    if (
        not isinstance(value, str)
        or not value.strip()
        or not isinstance(digest, str)
        or not digest.strip()
        or not isinstance(skill, dict)
        or digest != skill.get("digest")
    ):
        raise ValueError("Frozen Studio request binding lost")
    return value


async def install(row: Creation, guest: Sandbox, *, marker: str | None = None) -> None:
    theme = current(row)
    if not theme:
        return
    content = theme.encode()
    puts = [(REQUEST_FILE, content)]
    if marker is not None:
        if not re.fullmatch(r"[0-9a-f]{64}", marker):
            raise ValueError("Invalid project marker")
        scope = hashlib.sha256(marker.encode()).hexdigest()
        proof = {"scope": scope, "request": theme, "sha256": hashlib.sha256(content).hexdigest()}
        puts.append(
            ("/workspace/.studio-source.json", json.dumps(proof, ensure_ascii=False).encode())
        )
    await guest.upload(puts)
    if dict(await guest.download([p for p, _ in puts])) != dict(puts):
        raise ValueError("Frozen request unavailable")


async def before_save(
    row: Creation, guest: Sandbox, inventory: dict[str, list[Any]], name: str
) -> tuple[str, list[str]]:
    media: list[dict[str, Any]] = []
    digest = await check(row, guest, inventory, media, saving=name)
    if not digest:
        raise ValueError("Missing creation preflight")
    return digest, [f["relative_path"] for f in media]


_DECIMAL = re.compile(r"(?<![\d.])[+-]?\d+\.\d{3,}(?![\d.])")
_QUOTED_FIELD = re.compile(
    r'(标题|单位|来源)\s*(?:为|是|[:：])?\s*(?:“([^”\n]+)”|"([^"\n]+)"|「([^」\n]+)」)'
)


def _chart_fields(theme: str) -> list[str]:
    # The simple chart contract also applies when no controlled runner was bound.
    # Never append chart metadata to a user's verbatim subtitle script.
    if not re.search(r"柱状图|柱形图|竖柱|根柱|柱图|柱体", theme) or re.search(
        r"逐字字幕|指定字幕|字幕(?:原文|逐字|内容|如下|为|[：:])|[Ss][Rr][Tt]原文|字幕.{0,8}(?:仅|只|不含|不展示)",
        theme,
    ):
        return []
    quoted = _QUOTED_FIELD.findall(theme)
    if {kind for kind, *_ in quoted} != {"标题", "单位", "来源"} or len(quoted) != 3:
        return []
    return ["".join((a or b or c).split()) for _, a, b, c in quoted]


def _visible_captions(text: str) -> str:
    # Metadata, cue identifiers and markup cannot stand in for a visible caption.
    if "-->" not in text:
        return text
    lines: list[str] = []
    for block in re.split(r"\n[ \t]*\n+", text.replace("\r\n", "\n").replace("\r", "\n")):
        cue = block.strip().splitlines()
        if (
            not cue
            or cue[0].startswith(("NOTE ", "NOTE\t"))
            or cue[0] in ("NOTE", "STYLE", "REGION")
        ):
            continue
        for i, line in enumerate(cue[:2]):
            if "-->" in line:
                lines.extend(cue[i + 1 :])
                break
    return html.unescape(re.sub(r"<[^<>]*>|\{\\[^{}]*\}", "", "\n".join(lines)))


async def check(
    row: Creation,
    guest: Sandbox,
    inventory: dict[str, list[Any]],
    outputs: list[dict[str, Any]],
    *,
    saving: str | None = None,
) -> str | None:
    theme = current(row)
    if not theme:
        return None
    root = PurePosixPath(next(iter(inventory))).parts[0]

    def pin(name: str) -> str:
        if not isinstance(name, str) or not name or "/" in name or "\\" in name:
            raise ValueError("Invalid filename")
        digest: str = inventory[root + "/" + name][1]
        return digest

    async def read(name: str, limit: int = 131072) -> str:
        item = inventory[root + "/" + name]
        if not 0 < item[0] <= limit:
            raise ValueError("Invalid preflight file size")
        path = f"/workspace/projects/{root}/{name}"
        raw = dict(await guest.download([path]))[path]
        if len(raw) != item[0] or hashlib.sha256(raw).hexdigest() != pin(name):
            raise ValueError("Changed preflight file")
        return raw.decode("utf-8-sig")

    try:
        brief = json.loads(await read("creation-brief.json"))
        report = json.loads(await read("creation-check.json"))
        if not isinstance(brief, dict) or not isinstance(report, dict):
            raise ValueError("Malformed preflight")
        if (
            brief["schema"] != 1
            or not isinstance(brief["request"], str)
            or brief["request"].strip() != theme
        ):
            raise ValueError("The creation brief differs from the original request")
        if (
            report["schema"] != 1
            or report["checker"] != "project_preview.py"
            or report["brief_sha256"] != pin("creation-brief.json")
            or report["source_sha256"] != pin("render-source.html")
            or report["index_sha256"] != pin("index.html")
        ):
            raise ValueError("Stale project preflight")
        digest = pin("creation-brief.json")
        if row.data.get("saved_brief_sha256", digest) != digest:
            raise ValueError("The frozen brief changed after the first save")
        if saving is not None or row.data.get("saved_brief_sha256"):
            review = report.get("review")
            if not isinstance(review, dict):
                raise ValueError("Missing frame review")
            images = review.get("images")
            if (
                not isinstance(images, dict)
                or not 2 <= len(images) <= 32
                or not {"review-beats.jpg", "review-phone.jpg"} <= images.keys()
                or not all(
                    isinstance(v, str) and re.fullmatch("[0-9a-f]{64}", v)
                    for v in (review.get("source"), *images.values())
                )
            ):
                raise ValueError("Invalid frame review")
        if saving is not None:
            outputs.extend(
                [
                    {
                        "role": role,
                        "relative_path": report[role]["name"],
                        "sha256": report[role]["sha256"],
                    }
                    for role in ("main", "subtitles")
                    if report.get(role) is not None
                ]
            )
            if saving not in {item["relative_path"] for item in outputs}:
                raise ValueError("Only save the checked main and subtitles")
        by_role = {f["role"]: f for f in outputs}
        main = by_role["main"]
        sub = by_role.get("subtitles")
        if not sub and "subtitles" in (row.data.get("intent") or {}).get("required_roles", []):
            raise ValueError("Missing required subtitles")
        if ("subtitles" in brief or saving is not None) and brief.get("subtitles") != (
            sub["relative_path"] if sub else None
        ):
            raise ValueError("Declared subtitles differ from the frozen brief")
        for role, file in (("main", main), ("subtitles", sub)):
            if file is None:
                if report.get(role) is not None:
                    raise ValueError("Undeclared subtitles")
                continue
            name = file["relative_path"]
            if (
                report.get(role) != {"name": name, "sha256": file["sha256"]}
                or pin(name) != file["sha256"]
            ):
                raise ValueError("Delivery differs from checked files")
        if sub:
            fields = _chart_fields(theme)
            exact = (
                _DECIMAL.findall(theme)
                if re.search(r"原值|原样|保留.{0,6}小数|四位小数", theme)
                else []
            )
            if exact or fields:
                text = _visible_captions(await read(sub["relative_path"], 2097152))
                if exact and not set(exact) <= set(_DECIMAL.findall(text)):
                    raise ValueError("Restore the requested exact decimals in subtitles")
                compact = "".join(text.split())
                if any(not field or field not in compact for field in fields):
                    raise ValueError("Invalid subtitle: restore the chart title, unit and source")
        return digest
    except (KeyError, ValueError, TypeError, RecursionError) as exc:
        reason = str(exc) if type(exc) is ValueError else "Missing or invalid creation preflight"
        raise ValueError(f"{reason}. {HINT}") from exc
