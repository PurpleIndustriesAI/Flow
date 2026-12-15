"""Operations Crew's AI may run on Flow (through the bridge's token-guarded /agent endpoint).

Pairing approval and CF-11 unrestricted capture are deliberately absent: both
need the owner in the Flow page.
"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from . import browser_capture, builder

MAX_DOC_CHARS = 20000


def har_summary(session_dir: Path) -> dict[str, Any]:
    har_file = session_dir / "network.har"
    if not har_file.is_file():
        return {"entries": 0, "note": "this flow captured no browser traffic"}
    entries = json.loads(har_file.read_text(encoding="utf-8", errors="replace"))["log"]["entries"]
    hosts: Counter = Counter()
    statuses: Counter = Counter()
    browsers: Counter = Counter()
    failures = []
    total_bytes = 0
    for e in entries:
        url = e["request"]["url"]
        status = int(e["response"].get("status") or 0)
        hosts[urlsplit(url).netloc] += 1
        statuses["failed" if status == 0 else f"{status // 100}xx"] += 1
        browsers[e.get("_browser", "unknown")] += 1
        total_bytes += max(0, int(e["response"].get("bodySize") or 0))
        if status == 0 or status >= 400:
            failures.append({"status": status, "method": e["request"]["method"], "url": url[:300],
                             "error": e.get("_error", "")})
    slowest = sorted(entries, key=lambda e: e.get("time", 0), reverse=True)[:5]
    return {
        "entries": len(entries),
        "total_response_bytes": total_bytes,
        "status_classes": dict(statuses),
        "browsers": dict(browsers),
        "top_hosts": hosts.most_common(10),
        "failures": failures[:15],
        "failure_count": len(failures),
        "slowest": [{"ms": round(e.get("time", 0)), "method": e["request"]["method"],
                     "url": e["request"]["url"][:300]} for e in slowest],
        "har_path": str(har_file),
    }


def make_ops(engine: Any) -> Callable[[str, dict], Any]:
    def flow_dir(args: dict) -> Path:
        session_dir = engine.find_session_dir(str(args.get("flow_id", "")))
        if session_dir is None:
            raise KeyError(f"flow '{args.get('flow_id')}' not found")
        return session_dir

    def ops(op: str, args: dict) -> Any:
        if op == "status":
            return engine.get_status()
        if op == "record_start":
            fidelity = int(args.get("fidelity") or 9)
            if not 1 <= fidelity <= 10:
                raise ValueError("fidelity must be 1-10; CF-11 unrestricted capture needs the owner in the Flow page")
            return engine.start_session(name=str(args.get("name") or "Agent recording")[:120],
                                        fidelity=fidelity, source="crew-agent")
        if op == "record_stop":
            return engine.stop_session()
        if op == "flows":
            limit = max(1, min(int(args.get("limit") or 20), 200))
            keep = ("id", "title", "started_at", "event_count", "screenshot_count", "has_har", "status", "path")
            return [{k: f.get(k) for k in keep} for f in engine.list_flows()[:limit]]
        if op == "har_summary":
            return har_summary(flow_dir(args))
        if op == "build_list":
            list_type = str(args.get("type") or "standard")
            if list_type not in {t["type"] for t in builder.LIST_TYPES}:
                raise ValueError(f"type must be one of {[t['type'] for t in builder.LIST_TYPES]}")
            doc = builder.build_list(flow_dir(args), list_type=list_type)
            return {"type": list_type, "markdown": doc[:MAX_DOC_CHARS], "truncated": len(doc) > MAX_DOC_CHARS}
        if op == "launch_browser":
            return browser_capture.launch_capture_browser(str(args.get("browser", "")).lower(),
                                                          str(args.get("url") or "about:blank"))
        raise ValueError(f"unknown op '{op}'")

    return ops
