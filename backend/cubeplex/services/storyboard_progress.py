"""Four-stage creation progress and script_data.json persistence."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from cubeplex.models.creation import Creation
from cubeplex.services.creation_store import patch
from cubeplex.utils.time import utc_isoformat

STAGE_KEYS: tuple[str, ...] = (
    "script_data",
    "storyboard_charts",
    "voice_subtitles",
    "render_verify",
)

STAGE_LABELS: dict[str, str] = {
    "script_data": "脚本与数据核验",
    "storyboard_charts": "分镜与图表生成",
    "voice_subtitles": "配音与字幕对齐",
    "render_verify": "成片渲染与质检",
}


def _now() -> str:
    return utc_isoformat(datetime.now(UTC))


def default_stages() -> list[dict[str, Any]]:
    return [
        {
            "stage_key": key,
            "label": STAGE_LABELS[key],
            "order": idx + 1,
            "status": "pending",
            "updated_at": None,
            "detail": None,
        }
        for idx, key in enumerate(STAGE_KEYS)
    ]


def record_stage_progress(
    row: Creation,
    *,
    stage_key: str,
    status: str = "running",
    detail: str | None = None,
    script_data_path: str | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """Advance or update one of the 4 storyboard stages on a locked Creation row."""
    if stage_key not in STAGE_LABELS:
        raise ValueError(f"Unsupported stage_key: {stage_key}")
    if status not in ("pending", "running", "completed", "failed"):
        raise ValueError(f"Unsupported stage status: {status}")

    ts = now or _now()
    existing = dict(row.data.get("progress") or {})
    stages = list(existing.get("stages") or default_stages())
    by_key = {
        item["stage_key"]: dict(item) for item in stages if item.get("stage_key") in STAGE_LABELS
    }
    ordered_stages: list[dict[str, Any]] = []

    for idx, key in enumerate(STAGE_KEYS):
        entry = by_key.get(
            key,
            {
                "stage_key": key,
                "label": STAGE_LABELS[key],
                "order": idx + 1,
                "status": "pending",
                "updated_at": None,
                "detail": None,
            },
        )
        if key == stage_key:
            entry["status"] = status
            entry["updated_at"] = ts
            if detail is not None:
                entry["detail"] = detail
        ordered_stages.append(entry)

    progress_payload: dict[str, Any] = {
        "stage_key": stage_key,
        "status": status,
        "updated_at": ts,
        "stages": ordered_stages,
    }
    if script_data_path:
        progress_payload["script_data_path"] = script_data_path
    elif existing.get("script_data_path"):
        progress_payload["script_data_path"] = existing["script_data_path"]

    patch(row, progress=progress_payload)
    return progress_payload


def current_progress(row: Creation) -> dict[str, Any]:
    """Return normalized 4-stage progress payload for status polling."""
    existing = row.data.get("progress")
    if isinstance(existing, dict) and existing.get("stage_key") in STAGE_LABELS:
        return {k: v for k, v in existing.items() if k != "script_data_path"}
    return {
        "stage_key": STAGE_KEYS[0],
        "status": "pending",
        "updated_at": None,
        "stages": default_stages(),
    }


def persist_script_data(workspace_dir: str | Path, script_data: dict[str, Any]) -> Path:
    """Persist readable script_data.json after stage 1 (script_data) for preview & archiving."""
    target_dir = Path(workspace_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    normalized = dict(script_data)
    facts = normalized.get("supplemental_facts")
    if not isinstance(facts, list):
        normalized["supplemental_facts"] = []
    else:
        normalized["supplemental_facts"] = [
            {
                "metric": str(item.get("metric") or ""),
                "value": str(item["value"]) if item.get("value") is not None else "",
                "as_of_date": str(item.get("as_of_date") or ""),
                "source_url": str(item.get("source_url") or ""),
                "badge": str(item.get("badge") or "[制作时补查]"),
            }
            for item in facts
            if isinstance(item, dict)
        ]
    target_file = target_dir / "script_data.json"
    target_file.write_text(
        json.dumps(normalized, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return target_file
