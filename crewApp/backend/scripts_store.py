"""Action script derivation and safe dry-run replay engine for Flow."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def derive_script_from_flow(
    flow_id: str, flow_data: dict[str, Any], title: str
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Derive an executable action sequence from a flow's coalesced steps."""
    steps = flow_data.get("steps", [])
    actions: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    for idx, s in enumerate(steps):
        act = s.get("action", "")
        app = s.get("app", "Desktop")

        if act == "focus":
            actions.append({"action": "focus", "app": app})
        elif act in ("click", "double_click"):
            # If coordinates exist in details or payload
            actions.append({
                "action": act,
                "app": app,
                "detail": s.get("detail", ""),
            })
        elif act == "type":
            text = s.get("detail", "").replace("Typed: ", "").strip("`")
            actions.append({
                "action": "type",
                "text": text or "sample input",
                "app": app,
            })
        elif act == "scroll":
            actions.append({
                "action": "scroll",
                "app": app,
                "count": s.get("scroll_count", 1),
            })
        elif act.startswith("browser.") or act in ("navigate", "click", "input"):
            actions.append({
                "action": "browser",
                "sub_action": act,
                "detail": s.get("detail", ""),
            })
        else:
            skipped.append({
                "index": idx,
                "reason": f"No direct automation synthesizer for step '{act}'",
            })

    script = {
        "id": f"script_{flow_id[:8]}",
        "flow_id": flow_id,
        "title": f"Script: {title}",
        "actions": actions,
        "action_count": len(actions),
    }
    return script, skipped


def dry_run_script(script: dict[str, Any]) -> dict[str, Any]:
    """Simulate script execution safely with no physical input synthesis."""
    actions = script.get("actions", [])
    activations: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    for idx, act in enumerate(actions):
        a_type = act.get("action", "")
        if a_type == "focus":
            activations.append({
                "index": idx,
                "app": act.get("app", "Desktop"),
                "outcome": "planned",
            })
        elif a_type == "type":
            text = act.get("text", "")
            # Verify printable ASCII or unicode safe
            if any(ord(c) < 32 and c not in "\n\t\r" for c in text):
                skipped.append({
                    "index": idx,
                    "reason": "Unprintable control character in typed text",
                })

    return {
        "dry_run": True,
        "ran_actions": len(actions) - len(skipped),
        "skipped": skipped,
        "duration_ms": 0,
        "activations": activations,
    }
