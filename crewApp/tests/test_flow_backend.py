"""Automated test suite for Flow native backend.

Tests routes, HAR capture & redaction, BiDi/CDP translation,
multi-document List generation, event coalescing, and dry-run execution.
"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import types
from pathlib import Path

# Stub gateway-only module before importing routes
ROOT = Path(__file__).resolve().parent.parent

registry = types.ModuleType("codex_crew.apps.route_registry")


class AppRoute:
    def __init__(self, method: str, path: str, handler=None):
        self.method = method
        self.path = path
        self.handler = handler


registry.AppRoute = AppRoute
for name, module in (
    ("codex_crew", types.ModuleType("codex_crew")),
    ("codex_crew.apps", types.ModuleType("codex_crew.apps")),
    ("codex_crew.apps.route_registry", registry),
):
    sys.modules.setdefault(name, module)

# Add app root to sys.path so backend package resolves
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend import builder, engine, fidelity_catalog, har, routes, scripts_store

failures = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global failures
    if condition:
        print(f"  ok   {name}")
    else:
        failures += 1
        print(f"  FAIL {name}" + (f" - {detail}" if detail else ""))


# ── 1. Routes & Security Checks ───────────────────────────────────────────
registered = routes.register_routes(None)
check("all required routes are registered", len(registered) >= 20, f"Registered: {len(registered)}")
route_paths = {r.path for r in registered}
for req_path in (
    "/status", "/flows", "/flows/{id}", "/flows/{id}/list.md",
    "/flows/{id}/screenshots", "/flows/{id}/screenshots/{name}",
    "/flows/{id}/events.jsonl", "/flows/{id}/network.har",
    "/flows/{id}/build-list", "/flows/{id}/to-script", "/flows/{id}/replay",
    "/scripts", "/scripts/{id}", "/scripts/{id}/run",
    "/list-types", "/fidelity", "/extensions", "/diagnostics",
    "/session/start", "/session/stop", "/browsers", "/browsers/launch",
):
    check(f"route {req_path} is registered", req_path in route_paths)


class _MockRequest:
    def __init__(self, user=None, match_info=None, query=None, body=None):
        self._user = user
        self.match_info = match_info or {}
        self.query = query or {}
        self._body = body or {}

    def get(self, key, default=None):
        return self._user if key == "user" else default

    async def json(self):
        return self._body


# Auth checks
unauth_req = _MockRequest(user=None)
authed_req = _MockRequest(user={"name": "test_user"})

resp = asyncio.run(routes.handle_status(unauth_req, None))
check("unauthenticated request returns 401", resp.status == 401)

resp_auth = asyncio.run(routes.handle_status(authed_req, None))
check("authenticated status request returns 200", resp_auth.status == 200)

# ID validation
invalid_id_req = _MockRequest(user={"name": "user"}, match_info={"id": "../etc/passwd"})
resp_invalid = asyncio.run(routes.handle_flow_detail(invalid_id_req, None))
check("path traversal flow id is rejected with 400", resp_invalid.status == 400)


# ── 2. Fidelity Catalog ───────────────────────────────────────────────────
catalog = fidelity_catalog.get_catalog()
check("fidelity catalog contains 11 levels", len(catalog) == 11)
check("CF-1 through CF-10 do not require confirmation", all(not l["requires_confirmation"] for l in catalog[:10]))
check("CF-11 requires explicit confirmation", catalog[10]["requires_confirmation"])


# ── 3. HAR Redaction & Translation ────────────────────────────────────────
raw_headers = {
    "Authorization": "Bearer secret_jwt_token_12345",
    "Cookie": "session_id=abcxyz987; user=admin",
    "X-Api-Key": "key_abcdef123456",
    "Content-Type": "application/json",
    "User-Agent": "Flow/2.0",
}
safe_headers = har.redact_headers(raw_headers, redact=True)
header_map = {h["name"]: h["value"] for h in safe_headers}
check("Authorization header is redacted", header_map.get("Authorization") == har.REDACTED)
check("Cookie header is redacted", header_map.get("Cookie") == har.REDACTED)
check("X-Api-Key header is redacted", header_map.get("X-Api-Key") == har.REDACTED)
check("Content-Type header is preserved", header_map.get("Content-Type") == "application/json")

raw_url = "https://api.example.com/v1/auth?token=my_secret_token&client_id=flow_app"
safe_url = har.redact_url(raw_url, redact=True)
check("URL token query parameter is redacted", "token=%5BREDACTED%5D" in safe_url or "token=[REDACTED]" in safe_url)
check("URL client_id query parameter is preserved", "client_id=flow_app" in safe_url)

# CDP Event Translation
cdp_event = {
    "requestId": "req_101",
    "request": {
        "url": "https://api.example.com/data?token=secret",
        "method": "POST",
        "headers": {"Authorization": "Bearer 123", "Accept": "application/json"},
    },
    "response": {
        "status": 200,
        "statusText": "OK",
        "mimeType": "application/json",
        "encodedDataLength": 1024,
        "headers": {"Content-Type": "application/json", "Set-Cookie": "sess=123"},
    },
    "duration_ms": 42.0,
}
har_entry_cdp = har.translate_cdp_to_har_entry(cdp_event, fidelity_level=9)
check("CDP event translated into HAR entry", har_entry_cdp is not None)
check("CDP HAR entry status is 200", har_entry_cdp["response"]["status"] == 200)
check("CDP HAR entry time is 42ms", har_entry_cdp["time"] == 42.0)

# WebDriver BiDi Event Translation (Firefox)
bidi_event = {
    "params": {
        "context": "ctx_01",
        "request": {
            "request": "req_202",
            "url": "https://service.example.org/search?q=test&api_key=priv_key",
            "method": "GET",
            "headers": [
                {"name": "X-Auth-Token", "value": "auth_token_value"},
                {"name": "Host", "value": "service.example.org"},
            ],
        },
        "response": {
            "status": 200,
            "statusText": "OK",
            "mimeType": "text/html",
            "bytesReceived": 2048,
            "headers": [
                {"name": "Server", "value": "nginx"},
            ],
        },
    }
}
har_entry_bidi = har.translate_bidi_to_har_entry(bidi_event, fidelity_level=9)
check("BiDi event translated into HAR entry", har_entry_bidi is not None)
check("BiDi HAR entry method is GET", har_entry_bidi["request"]["method"] == "GET")
check("BiDi HAR entry bytes received is 2048", har_entry_bidi["response"]["content"]["size"] == 2048)

archive = har.build_har_archive([har_entry_cdp, har_entry_bidi], title="Test Archive")
check("HAR archive version is 1.2", archive["log"]["version"] == "1.2")
check("HAR archive creator is Flow", archive["log"]["creator"]["name"] == "Flow")
check("HAR archive contains both entries", len(archive["log"]["entries"]) == 2)


# ── 4. Event Coalescing & Multi-Document Building ─────────────────────────
sample_events = [
    {
        "kind": "desktop.window_focus",
        "timestamp": "2026-10-24T16:00:00Z",
        "payload": {"app": "Firefox", "title": "Dashboard - Example"},
    },
    {
        "kind": "browser.click",
        "timestamp": "2026-10-24T16:00:02Z",
        "payload": {"selector": "#submit-btn", "url": "https://example.com/form"},
    },
    {
        "kind": "desktop.scroll",
        "timestamp": "2026-10-24T16:00:03Z",
        "payload": {"app": "Firefox", "delta_y": -120},
    },
    {
        "kind": "desktop.scroll",
        "timestamp": "2026-10-24T16:00:04Z",
        "payload": {"app": "Firefox", "delta_y": -120},
    },
    {
        "kind": "desktop.typing",
        "timestamp": "2026-10-24T16:00:05Z",
        "payload": {"app": "Firefox", "count": 10, "text": "Flow Test"},
    },
]
coalesced = builder.coalesce_events(sample_events)
check("events coalesced into steps", len(coalesced) == 4, f"Got: {len(coalesced)}")
scroll_step = next((s for s in coalesced if s["action"] == "scroll"), None)
check("consecutive scrolls merged into one step", scroll_step is not None and scroll_step["scroll_count"] == 2)

with tempfile.TemporaryDirectory() as tmp_dir:
    tmp_path = Path(tmp_dir)
    # Write events and manifest
    (tmp_path / "events.jsonl").write_text("\n".join(json.dumps(e) for e in sample_events), encoding="utf-8")
    (tmp_path / "session.json").write_text(json.dumps({"id": "test_flow", "title": "Example Checkout Flow"}), encoding="utf-8")
    har.write_har_archive(tmp_path / "network.har", [har_entry_cdp, har_entry_bidi])

    # 1. Standard List
    std_doc = builder.build_list(tmp_path, "standard")
    check("standard list.md generated", (tmp_path / "list.md").is_file())
    check("flow.json generated", (tmp_path / "flow.json").is_file())
    check("standard list contains Quick Steps", "## Quick Steps" in std_doc)
    check("standard list contains Detailed Steps", "## Detailed Steps" in std_doc)

    # 2. Process Map
    pm_doc = builder.build_list(tmp_path, "process_map")
    check("list-process-map.md generated", (tmp_path / "list-process-map.md").is_file())
    check("process map contains application lane table", "| Application (Lane) |" in pm_doc)

    # 3. SIPOC
    sipoc_doc = builder.build_list(tmp_path, "sipoc")
    check("list-sipoc.md generated", (tmp_path / "list-sipoc.md").is_file())
    check("SIPOC diagram table generated", "| Suppliers | Inputs |" in sipoc_doc)

    # 4. Current vs Ideal
    cvi_doc = builder.build_list(tmp_path, "current_vs_ideal")
    check("list-current-vs-ideal.md generated", (tmp_path / "list-current-vs-ideal.md").is_file())
    check("current vs ideal table generated", "| Current State (Observed) |" in cvi_doc)

    # 5. HAR Analysis
    har_doc = builder.build_list(tmp_path, "har_analysis")
    check("list-har-analysis.md generated", (tmp_path / "list-har-analysis.md").is_file())
    check("HAR analysis contains request counts", "Total Captured Requests" in har_doc and "2" in har_doc)


# ── 5. Script Derivation & Dry-Run Execution ──────────────────────────────
flow_data = {
    "title": "Automated Form Flow",
    "steps": coalesced,
}
script, skipped = scripts_store.derive_script_from_flow("test_123", flow_data, "Automated Form Flow")
check("script derived with actions", len(script["actions"]) > 0)
report = scripts_store.dry_run_script(script)
check("dry-run report is marked dry_run: True", report["dry_run"] is True)
check("dry-run verifies actions without synthesis", report["ran_actions"] > 0)


# ── 6. Live Engine Session Lifecycle ──────────────────────────────────────
test_eng = engine.FlowEngine()
test_eng.port_source = lambda: set()  # no real browsers; test_har_capture.py covers attach
status_before = test_eng.get_status()
check("engine starts idle", status_before["recording"] is False)

start_res = test_eng.start_session(name="Test Active Recording", fidelity=9)
check("start_session returns ok", start_res.get("ok") is True)
status_during = test_eng.get_status()
check("engine status shows recording", status_during["recording"] is True)

stop_res = test_eng.stop_session()
check("stop_session returns ok", stop_res.get("ok") is True)
status_after = test_eng.get_status()
check("engine returns to idle after stop", status_after["recording"] is False)

# Verify the stopped session was finalized
saved_dir = Path(start_res["dir"])
check("finalized session has list.md", (saved_dir / "list.md").is_file())
check("empty capture writes no network.har (honest readiness)", not (saved_dir / "network.har").is_file())
check("finalized session has har-capture.json", (saved_dir / "har-capture.json").is_file())
check("finalized session has flow.json", (saved_dir / "flow.json").is_file())

# Clean up temporary test session
test_eng.delete_flow(start_res["id"])
check("test flow successfully cleaned up", not saved_dir.exists())

print(f"\n{failures} check(s) failed" if failures else "\nall checks passed")
sys.exit(1 if failures else 0)
