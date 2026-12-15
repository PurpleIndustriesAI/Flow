"""List generation and event coalescing engine for Flow.

Reads events.jsonl and network.har to build:
- Standard Step List (list.md)
- Process Map (list-process-map.md)
- SIPOC Diagram (list-sipoc.md)
- Current vs Ideal State (list-current-vs-ideal.md)
- HAR Network Analysis (list-har-analysis.md)
- Machine-readable flow.json
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

LIST_TYPES = [
    {
        "type": "standard",
        "name": "Standard List",
        "filename": "list.md",
        "description": "Numbered steps with screenshots and timestamps.",
    },
    {
        "type": "process_map",
        "name": "Process Map",
        "filename": "list-process-map.md",
        "description": "Swimlane-style markdown grouped by application.",
    },
    {
        "type": "sipoc",
        "name": "SIPOC Diagram",
        "filename": "list-sipoc.md",
        "description": "Suppliers, Inputs, Process, Outputs, and Customers table.",
    },
    {
        "type": "current_vs_ideal",
        "name": "Current vs Ideal State",
        "filename": "list-current-vs-ideal.md",
        "description": "As-is recorded steps compared against streamlined ideal flow.",
    },
    {
        "type": "har_analysis",
        "name": "HAR Network Analysis",
        "filename": "list-har-analysis.md",
        "description": "Network traffic breakdown, slow requests, and API dependencies.",
    },
]


def load_events(session_dir: Path) -> list[dict[str, Any]]:
    """Read all events from events.jsonl in a session directory."""
    events_path = session_dir / "events.jsonl"
    if not events_path.is_file():
        return []
    events: list[dict[str, Any]] = []
    try:
        with open(events_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if line:
                    try:
                        events.append(json.loads(line))
                    except json.JSONDecodeError:
                        continue
    except Exception:
        pass
    return events


def coalesce_events(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge rapid consecutive events into human-meaningful steps."""
    if not events:
        return []

    coalesced: list[dict[str, Any]] = []
    for ev in events:
        kind = ev.get("kind", "")
        payload = ev.get("payload", {})
        ts = ev.get("timestamp") or ev.get("time", "")
        screenshot = ev.get("screenshot") or payload.get("screenshot")

        app = payload.get("app") or payload.get("process") or "Desktop"
        title = payload.get("title") or payload.get("window_title") or ""

        # Normalize kind
        if kind == "desktop.window_focus" or kind == "system.window_focus":
            coalesced.append({
                "action": "focus",
                "summary": f"Switch to **{app}**",
                "detail": f"Window: {title}" if title else f"Switched to {app}",
                "app": app,
                "screenshot": screenshot,
                "timestamp": ts,
            })
        elif kind == "desktop.click":
            x = payload.get("x", 0)
            y = payload.get("y", 0)
            btn = payload.get("button", "left")
            coalesced.append({
                "action": "click",
                "summary": f"Click in **{app}**",
                "detail": f"{btn.capitalize()} click at ({x}, {y})",
                "app": app,
                "screenshot": screenshot,
                "timestamp": ts,
            })
        elif kind == "desktop.double_click":
            x = payload.get("x", 0)
            y = payload.get("y", 0)
            coalesced.append({
                "action": "double_click",
                "summary": f"Double-click in **{app}**",
                "detail": f"Double-click at ({x}, {y})",
                "app": app,
                "screenshot": screenshot,
                "timestamp": ts,
            })
        elif kind == "desktop.scroll":
            delta_y = payload.get("delta_y", 0)
            direction = "down" if delta_y < 0 else "up"
            if coalesced and coalesced[-1]["action"] == "scroll" and coalesced[-1]["app"] == app:
                coalesced[-1]["scroll_count"] = coalesced[-1].get("scroll_count", 1) + 1
                coalesced[-1]["summary"] = f"Scroll {direction} in **{app}** ({coalesced[-1]['scroll_count']}x)"
            else:
                coalesced.append({
                    "action": "scroll",
                    "summary": f"Scroll {direction} in **{app}**",
                    "detail": f"Scroll {direction}",
                    "app": app,
                    "scroll_count": 1,
                    "screenshot": screenshot,
                    "timestamp": ts,
                })
        elif kind == "desktop.typing" or kind == "keyboard.typing":
            chars = payload.get("count", 1)
            text = payload.get("text")
            if coalesced and coalesced[-1]["action"] == "type" and coalesced[-1]["app"] == app:
                coalesced[-1]["char_count"] = coalesced[-1].get("char_count", 0) + chars
                if text:
                    coalesced[-1]["summary"] = f"Type in **{app}**"
                    coalesced[-1]["detail"] = f"Typed: `{text}`"
                else:
                    coalesced[-1]["summary"] = f"Type in **{app}** ({coalesced[-1]['char_count']} characters)"
            else:
                summary = f"Type in **{app}**"
                detail = f"Typed: `{text}`" if text else f"Typed {chars} characters"
                coalesced.append({
                    "action": "type",
                    "summary": summary,
                    "detail": detail,
                    "app": app,
                    "char_count": chars,
                    "screenshot": screenshot,
                    "timestamp": ts,
                })
        elif kind.startswith("browser."):
            b_action = kind.replace("browser.", "")
            url = payload.get("url", "")
            target = payload.get("selector") or payload.get("text") or "page element"
            coalesced.append({
                "action": b_action,
                "summary": f"Browser {b_action}: {target}",
                "detail": f"Target: {target} (URL: {url})" if url else f"Target: {target}",
                "app": "Browser",
                "screenshot": screenshot,
                "timestamp": ts,
            })
        else:
            # General step
            coalesced.append({
                "action": kind,
                "summary": f"Action in **{app}** ({kind})",
                # Raw payloads (e.g. desktop.network connection tables) can be huge; a step cell needs a glimpse.
                "detail": json.dumps(payload)[:200],
                "app": app,
                "screenshot": screenshot,
                "timestamp": ts,
            })

    return coalesced


def derive_flow_title(events: list[dict[str, Any]], manifest: dict[str, Any]) -> str:
    """Derive an intelligent, human-meaningful flow title from events."""
    if manifest.get("title") and manifest["title"].strip():
        return manifest["title"].strip()

    # Tally apps and domains
    apps: dict[str, int] = {}
    sites: dict[str, int] = {}

    for ev in events:
        p = ev.get("payload", {})
        app = p.get("app") or p.get("process")
        if app and app != "Desktop":
            apps[app] = apps.get(app, 0) + 1
        url = p.get("url")
        if url:
            try:
                import urllib.parse
                host = urllib.parse.urlsplit(url).netloc
                if host:
                    sites[host] = sites.get(host, 0) + 1
            except Exception:
                pass

    if sites:
        top_site = max(sites.items(), key=lambda item: item[1])[0]
        return f"Web: {top_site}"
    if apps:
        top_app = max(apps.items(), key=lambda item: item[1])[0]
        return f"{top_app} workflow"

    name = manifest.get("name")
    if name and name.strip() and name != "Recorded workflow":
        return name.strip()

    return "Recorded Flow"


def render_standard_list(title: str, steps: list[dict[str, Any]], session_dir: Path) -> str:
    """Render standard List markdown with Quick Steps and Detailed Steps."""
    lines: list[str] = [
        f"# {title}",
        "",
        "## Quick Steps",
        "",
    ]
    if not steps:
        lines.append("No interaction steps recorded in this flow.")
    else:
        for idx, step in enumerate(steps, start=1):
            lines.append(f"{idx}. {step['summary']}")

    lines.extend([
        "",
        "---",
        "",
        "## Detailed Steps",
        "",
    ])

    # Find available screenshots in session dir
    screenshots_dir = session_dir / "screenshots"
    available_shots: list[str] = []
    if screenshots_dir.is_dir():
        available_shots = sorted(
            [f.name for f in screenshots_dir.iterdir() if f.name.endswith(".png")]
        )

    for idx, step in enumerate(steps, start=1):
        lines.append(f"### Step {idx}: {step['summary']}")
        lines.append("")
        lines.append(f"- **Application:** {step['app']}")
        lines.append(f"- **Action:** {step['action']}")
        if step.get("detail"):
            lines.append(f"- **Details:** {step['detail']}")
        if step.get("timestamp"):
            lines.append(f"- **Timestamp:** `{step['timestamp']}`")
        lines.append("")

        shot = step.get("screenshot")
        if not shot and available_shots:
            # Map index roughly to available screenshots
            shot_idx = min(idx - 1, len(available_shots) - 1)
            shot = f"screenshots/{available_shots[shot_idx]}"
        elif shot and not str(shot).startswith("screenshots/"):
            shot = f"screenshots/{shot}"

        if shot:
            lines.append(f"![Step {idx}]({shot})")
            lines.append("")

    return "\n".join(lines)


def render_process_map(title: str, steps: list[dict[str, Any]]) -> str:
    """Render Swimlane Process Map grouping steps by application."""
    lines = [
        f"# Process Map: {title}",
        "",
        "| Application (Lane) | Step # | Action | Input / Trigger | Output / State Change |",
        "|---|---|---|---|---|",
    ]
    for idx, s in enumerate(steps, start=1):
        lines.append(
            f"| **{s['app']}** | {idx} | {s['action'].capitalize()} | {s['summary']} | {s.get('detail', 'Completed')} |"
        )
    lines.append("")
    return "\n".join(lines)


def render_sipoc(title: str, steps: list[dict[str, Any]]) -> str:
    """Render SIPOC Diagram (Suppliers, Inputs, Process, Outputs, Customers)."""
    lines = [
        f"# SIPOC Diagram: {title}",
        "",
        "| Suppliers | Inputs | Process Steps | Outputs | Customers |",
        "|---|---|---|---|---|",
    ]
    for idx, s in enumerate(steps, start=1):
        lines.append(
            f"| User / System | {s['app']} state | {idx}. {s['summary']} | UI transition | User / downstream flow |"
        )
    lines.append("")
    return "\n".join(lines)


def render_current_vs_ideal(title: str, steps: list[dict[str, Any]]) -> str:
    """Render Current vs Ideal State comparison identifying automation opportunities."""
    lines = [
        f"# Current vs Ideal State: {title}",
        "",
        "| Step # | Current State (Observed) | Inefficiency / Friction | Ideal State (Automated) |",
        "|---|---|---|---|",
    ]
    for idx, s in enumerate(steps, start=1):
        friction = "Manual step"
        ideal = f"Automated script execution in {s['app']}"
        if s['action'] == 'scroll':
            friction = "Manual navigation search"
            ideal = "Direct deep link or selector focus"
        elif s['action'] == 'type':
            friction = "Manual data entry"
            ideal = "API or bulk payload integration"
        lines.append(f"| {idx} | {s['summary']} | {friction} | {ideal} |")
    lines.append("")
    return "\n".join(lines)


def render_har_analysis(title: str, session_dir: Path) -> str:
    """Render HAR Network Analysis report."""
    har_path = session_dir / "network.har"
    lines = [
        f"# HAR Network Analysis: {title}",
        "",
    ]
    if not har_path.is_file():
        lines.append("No network.har archive captured for this flow.")
        return "\n".join(lines)

    try:
        har_data = json.loads(har_path.read_text(encoding="utf-8", errors="replace"))
        entries = har_data.get("log", {}).get("entries", [])
    except Exception:
        entries = []

    lines.append(f"**Total Captured Requests:** {len(entries)}")
    lines.append("")

    if not entries:
        lines.append("Archive contains 0 entries.")
        return "\n".join(lines)

    status_counts: dict[int, int] = {}
    domains: dict[str, int] = {}
    total_size = 0

    for e in entries:
        req = e.get("request", {})
        resp = e.get("response", {})
        status = resp.get("status", 0)
        status_counts[status] = status_counts.get(status, 0) + 1
        url = req.get("url", "")
        try:
            import urllib.parse
            host = urllib.parse.urlsplit(url).netloc
            if host:
                domains[host] = domains.get(host, 0) + 1
        except Exception:
            pass
        content_size = resp.get("content", {}).get("size", 0)
        total_size += content_size

    lines.append("### Response Status Codes")
    lines.append("| Status | Count |")
    lines.append("|---|---|")
    for s, c in sorted(status_counts.items()):
        lines.append(f"| {s} | {c} |")
    lines.append("")

    lines.append("### Top Connected Domains")
    lines.append("| Domain | Requests |")
    lines.append("|---|---|")
    for d, c in sorted(domains.items(), key=lambda item: item[1], reverse=True)[:10]:
        lines.append(f"| `{d}` | {c} |")
    lines.append("")
    lines.append(f"**Total Payload Data:** {total_size:,} bytes")
    return "\n".join(lines)


def build_list(session_dir: Path, list_type: str = "standard") -> str:
    """Build the requested document shape and persist list.md / flow.json."""
    events = load_events(session_dir)
    manifest_path = session_dir / "session.json"
    manifest: dict[str, Any] = {}
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:
            pass

    title = derive_flow_title(events, manifest)
    steps = coalesce_events(events)

    # Pick renderer
    clean_type = (list_type or "standard").lower().strip()
    if clean_type == "process_map":
        doc = render_process_map(title, steps)
        outfile = session_dir / "list-process-map.md"
    elif clean_type == "sipoc":
        doc = render_sipoc(title, steps)
        outfile = session_dir / "list-sipoc.md"
    elif clean_type == "current_vs_ideal":
        doc = render_current_vs_ideal(title, steps)
        outfile = session_dir / "list-current-vs-ideal.md"
    elif clean_type == "har_analysis":
        doc = render_har_analysis(title, session_dir)
        outfile = session_dir / "list-har-analysis.md"
    else:
        doc = render_standard_list(title, steps, session_dir)
        outfile = session_dir / "list.md"

    outfile.write_text(doc, encoding="utf-8")

    # Also build and write flow.json if standard list or missing
    flow_json_path = session_dir / "flow.json"
    if not flow_json_path.exists() or clean_type == "standard":
        flow_data = {
            "id": manifest.get("id", session_dir.name),
            "title": title,
            "built_at": datetime.now(timezone.utc).isoformat(),
            "step_count": len(steps),
            "steps": steps,
            "has_har": (session_dir / "network.har").exists(),
        }
        flow_json_path.write_text(json.dumps(flow_data, indent=2), encoding="utf-8")

    return doc
