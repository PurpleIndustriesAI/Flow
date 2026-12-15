"""In-process backend for Flow.

Serves the complete self-contained Flow API natively inside Codex Crew
with zero external desktop app dependency.
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any

import aiohttp
from aiohttp import web
from codex_crew.apps.route_registry import AppRoute

from . import (agent_ops, browser_capture, builder, engine, ext_bridge, fidelity_catalog, har, interfaces, providers,
               scripts_store)

_FLOW_ENGINE = engine.FlowEngine()
_BRIDGE = ext_bridge.ExtensionBridge(_FLOW_ENGINE, _FLOW_ENGINE.primary_dir,
                                     agent_ops=agent_ops.make_ops(_FLOW_ENGINE))

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _unauthorized(request: web.Request) -> web.Response | None:
    """Return a 401 response when the request carries no authenticated user."""
    if request.get("user") is None:
        return web.json_response({"error": "unauthorized"}, status=401)
    return None


def _validate_id(request: web.Request) -> str | web.Response:
    """Extract and validate flow ID from match_info."""
    flow_id = request.match_info.get("id", "")
    if not _ID_RE.match(flow_id):
        return web.json_response({"error": "invalid id"}, status=400)
    return flow_id


def _validate_name(request: web.Request) -> str | web.Response:
    """Extract and validate filename from match_info."""
    name = request.match_info.get("name", "")
    if not _NAME_RE.match(name):
        return web.json_response({"error": "invalid name"}, status=400)
    return name


async def handle_status(request: web.Request, ctx: Any) -> web.Response:
    """GET /status: Return live recording and capture engine status."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response(_FLOW_ENGINE.get_status())


async def handle_list_flows(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows: List all recorded flows, newest first."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flows = _FLOW_ENGINE.list_flows()
    return web.json_response({"flows": flows})


async def handle_flow_detail(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}: Detailed manifest and summary of a flow."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    detail = _FLOW_ENGINE.get_flow(flow_id)
    if not detail:
        return web.json_response({"error": f"Flow '{flow_id}' not found"}, status=404)
    return web.json_response(detail)


async def handle_delete_flow(request: web.Request, ctx: Any) -> web.Response:
    """DELETE /flows/{id}: Delete a flow."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    ok = _FLOW_ENGINE.delete_flow(flow_id)
    if not ok:
        return web.json_response({"error": f"Flow '{flow_id}' not found or could not delete"}, status=404)
    return web.json_response({"ok": True, "deleted": flow_id})


async def handle_rename_flow(request: web.Request, ctx: Any) -> web.Response:
    """POST /flows/{id}/rename: Rename a flow."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    try:
        body = await request.json()
    except Exception:
        body = {}
    new_title = body.get("title", "").strip()
    if not new_title:
        return web.json_response({"error": "Missing title in body"}, status=400)

    ok = _FLOW_ENGINE.rename_flow(flow_id, new_title)
    if not ok:
        return web.json_response({"error": f"Flow '{flow_id}' not found"}, status=404)
    return web.json_response({"ok": True, "title": new_title})


async def handle_get_list_md(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/list.md: Return list.md markdown content."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": f"Flow '{flow_id}' not found"}, status=404)

    list_file = session_dir / "list.md"
    if not list_file.is_file():
        # Build standard list if missing
        builder.build_list(session_dir, "standard")

    text = list_file.read_text(encoding="utf-8", errors="replace")
    return web.Response(text=text, content_type="text/markdown")


async def handle_list_screenshots(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/screenshots: List screenshots for a flow."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": f"Flow '{flow_id}' not found"}, status=404)

    shots_dir = session_dir / "screenshots"
    shots: list[str] = []
    if shots_dir.is_dir():
        shots = sorted([f.name for f in shots_dir.iterdir() if f.name.endswith(".png")])
    return web.json_response({"screenshots": shots})


async def handle_get_screenshot(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/screenshots/{name}: Serve PNG image bytes."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id
    name = _validate_name(request)
    if isinstance(name, web.Response):
        return name

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    shot_path = session_dir / "screenshots" / name
    if not shot_path.is_file():
        return web.json_response({"error": "Screenshot not found"}, status=404)

    data = shot_path.read_bytes()
    return web.Response(body=data, content_type="image/png")


async def handle_get_events_jsonl(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/events.jsonl: Return raw events."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    efile = session_dir / "events.jsonl"
    text = efile.read_text(encoding="utf-8", errors="replace") if efile.is_file() else ""
    return web.Response(text=text, content_type="text/plain")


async def handle_get_system_events(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/system-events: Return system events."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    efile = session_dir / "system-events.jsonl"
    text = efile.read_text(encoding="utf-8", errors="replace") if efile.is_file() else ""
    return web.Response(text=text, content_type="text/plain")


async def handle_get_har_entries(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/har-entries.jsonl: Return HAR entries."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    efile = session_dir / "har-entries.jsonl"
    text = efile.read_text(encoding="utf-8", errors="replace") if efile.is_file() else ""
    return web.Response(text=text, content_type="text/plain")


async def handle_get_network_har(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/network.har: Return full HAR archive."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    hfile = session_dir / "network.har"
    if not hfile.is_file():
        # Generate empty valid archive
        archive = har.build_har_archive([], title=f"Flow {flow_id}")
        return web.json_response(archive)

    try:
        data = json.loads(hfile.read_text(encoding="utf-8", errors="replace"))
        return web.json_response(data)
    except Exception:
        return web.Response(text=hfile.read_text(encoding="utf-8", errors="replace"), content_type="application/json")


async def handle_get_agent_brief(request: web.Request, ctx: Any) -> web.Response:
    """GET /flows/{id}/agent-brief: Return brief for agents."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    brief_file = session_dir / "agent-brief.json"
    if brief_file.is_file():
        try:
            return web.json_response(json.loads(brief_file.read_text(encoding="utf-8")))
        except Exception:
            pass

    events = builder.load_events(session_dir)
    steps = builder.coalesce_events(events)
    brief = {
        "flow_id": flow_id,
        "title": builder.derive_flow_title(events, {}),
        "steps_count": len(steps),
        "summary": [s["summary"] for s in steps[:10]],
        "has_network_har": (session_dir / "network.har").is_file(),
    }
    return web.json_response(brief)


async def handle_build_list(request: web.Request, ctx: Any) -> web.Response:
    """POST /flows/{id}/build-list: Build/rebuild List in specified shape."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    list_type = request.query.get("type")
    if not list_type:
        try:
            body = await request.json()
            list_type = body.get("type", "standard")
        except Exception:
            list_type = "standard"

    doc = builder.build_list(session_dir, list_type=list_type)
    return web.Response(text=doc, content_type="text/markdown")


async def handle_to_script(request: web.Request, ctx: Any) -> web.Response:
    """POST /flows/{id}/to-script: Derive an action script from flow steps."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    flow_json_path = session_dir / "flow.json"
    if not flow_json_path.is_file():
        builder.build_list(session_dir, "standard")

    try:
        flow_data = json.loads(flow_json_path.read_text(encoding="utf-8"))
    except Exception:
        flow_data = {"steps": []}

    title = flow_data.get("title", f"Flow {flow_id[:8]}")
    script, skipped = scripts_store.derive_script_from_flow(flow_id, flow_data, title)
    _FLOW_ENGINE.save_script(script)
    return web.json_response({"script": script, "skipped": skipped})


async def handle_to_interface(request: web.Request, ctx: Any) -> web.Response:
    """POST /flows/{id}/interface: Generate the flow's agent CLI (Interfaces) and validate it."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id
    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)
    if not (session_dir / "flow.json").is_file():
        builder.build_list(session_dir, "standard")

    def work() -> dict:
        summary = interfaces.generate(flow_id, session_dir, _FLOW_ENGINE.primary_dir)
        interfaces.validate(interfaces.interface_dir(_FLOW_ENGINE.primary_dir, flow_id), session_dir)
        return interfaces.summary(interfaces.interface_dir(_FLOW_ENGINE.primary_dir, flow_id)) or summary

    return web.json_response({"interface": await asyncio.get_running_loop().run_in_executor(None, work)})


async def handle_list_interfaces(request: web.Request, ctx: Any) -> web.Response:
    """GET /interfaces: Generated agent CLIs with their latest checks and model validation."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response({"interfaces": interfaces.list_interfaces(_FLOW_ENGINE.primary_dir)})


def _interface(request: web.Request):
    iid = _validate_id(request)
    if isinstance(iid, web.Response):
        return iid
    try:
        return iid, interfaces.interface_dir(_FLOW_ENGINE.primary_dir, iid)
    except (KeyError, ValueError):
        return web.json_response({"error": "Interface not found"}, status=404)


async def handle_get_interface(request: web.Request, ctx: Any) -> web.Response:
    """GET /interfaces/{id}: Summary, manifest, SKILL.md text and full validation record."""
    denied = _unauthorized(request)
    if denied:
        return denied
    found = _interface(request)
    if isinstance(found, web.Response):
        return found
    _, target = found
    return web.json_response({
        "interface": interfaces.summary(target),
        "manifest": json.loads((target / "manifest.json").read_text(encoding="utf-8")),
        "skill": (target / "SKILL.md").read_text(encoding="utf-8"),
        "validation": json.loads((target / "validation.json").read_text(encoding="utf-8"))
        if (target / "validation.json").is_file() else {},
    })


async def handle_validate_interface(request: web.Request, ctx: Any) -> web.Response:
    """POST /interfaces/{id}/validate: Deterministic checks (compile, describe, help, replay, write guard)."""
    denied = _unauthorized(request)
    if denied:
        return denied
    found = _interface(request)
    if isinstance(found, web.Response):
        return found
    iid, target = found
    session_dir = _FLOW_ENGINE.find_session_dir(iid)
    report = await asyncio.get_running_loop().run_in_executor(None, lambda: interfaces.validate(target, session_dir))
    return web.json_response({"checks": report, "interface": interfaces.summary(target)})


async def handle_call_interface(request: web.Request, ctx: Any) -> web.Response:
    """POST /interfaces/{id}/call {argv}: Dry run only from the panel; live calls stay with agents and the CLI."""
    denied = _unauthorized(request)
    if denied:
        return denied
    found = _interface(request)
    if isinstance(found, web.Response):
        return found
    _, target = found
    try:
        body = await request.json()
    except Exception:
        body = {}
    argv = body.get("argv") if isinstance(body, dict) else None
    try:
        result = await asyncio.get_running_loop().run_in_executor(None, lambda: interfaces.call(target, argv))
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error)}, status=400)
    return web.json_response(result)


async def handle_providers(request: web.Request, ctx: Any) -> web.Response:
    """GET /providers: Provider and model choices for Flow's chat, from Core's registry (OpenCode first)."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response(providers.choices())


async def handle_replay(request: web.Request, ctx: Any) -> web.Response:
    """POST /flows/{id}/replay: Plan dry-run replay of a flow."""
    denied = _unauthorized(request)
    if denied:
        return denied
    flow_id = _validate_id(request)
    if isinstance(flow_id, web.Response):
        return flow_id

    session_dir = _FLOW_ENGINE.find_session_dir(flow_id)
    if not session_dir:
        return web.json_response({"error": "Flow not found"}, status=404)

    flow_json_path = session_dir / "flow.json"
    if not flow_json_path.is_file():
        builder.build_list(session_dir, "standard")

    try:
        flow_data = json.loads(flow_json_path.read_text(encoding="utf-8"))
    except Exception:
        flow_data = {"steps": []}

    title = flow_data.get("title", f"Flow {flow_id[:8]}")
    script, skipped = scripts_store.derive_script_from_flow(flow_id, flow_data, title)
    report = scripts_store.dry_run_script(script)
    report["skipped"].extend(skipped)
    return web.json_response(report)


async def handle_list_scripts(request: web.Request, ctx: Any) -> web.Response:
    """GET /scripts: List all derived scripts."""
    denied = _unauthorized(request)
    if denied:
        return denied
    scripts = _FLOW_ENGINE.list_scripts()
    return web.json_response({"scripts": scripts})


async def handle_get_script(request: web.Request, ctx: Any) -> web.Response:
    """GET /scripts/{id}: Retrieve script detail."""
    denied = _unauthorized(request)
    if denied:
        return denied
    sid = _validate_id(request)
    if isinstance(sid, web.Response):
        return sid

    script = _FLOW_ENGINE.get_script(sid)
    if not script:
        return web.json_response({"error": f"Script '{sid}' not found"}, status=404)
    return web.json_response(script)


async def handle_run_script(request: web.Request, ctx: Any) -> web.Response:
    """POST /scripts/{id}/run: Safe dry-run execution of a script."""
    denied = _unauthorized(request)
    if denied:
        return denied
    sid = _validate_id(request)
    if isinstance(sid, web.Response):
        return sid

    script = _FLOW_ENGINE.get_script(sid)
    if not script:
        return web.json_response({"error": f"Script '{sid}' not found"}, status=404)

    report = scripts_store.dry_run_script(script)
    return web.json_response(report)


async def handle_list_skills(request: web.Request, ctx: Any) -> web.Response:
    """GET /skills: List available skills."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response({"skills": []})


async def handle_list_types(request: web.Request, ctx: Any) -> web.Response:
    """GET /list-types: List recognized document types."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response({"types": builder.LIST_TYPES})


async def handle_fidelity(request: web.Request, ctx: Any) -> web.Response:
    """GET /fidelity: Return fidelity levels catalog and active level."""
    denied = _unauthorized(request)
    if denied:
        return denied
    status = _FLOW_ENGINE.get_status()
    current = status.get("fidelity", fidelity_catalog.DEFAULT_LEVEL)
    return web.json_response({
        "levels": fidelity_catalog.get_catalog(),
        "current": current,
        "remote_max_level": 10,
    })


async def _browser_readiness() -> dict[str, Any]:
    """Installed browsers plus every loopback debug endpoint that answers right now."""
    loop = asyncio.get_running_loop()
    ports = await loop.run_in_executor(None, browser_capture.discover_ports)
    owners = await loop.run_in_executor(None, browser_capture.browser_listen_ports)
    debuggable = []
    async with aiohttp.ClientSession() as http:
        for port in sorted(ports):
            target = await browser_capture.probe_cdp(http, port)
            if target:
                debuggable.append({"port": port, "protocol": "cdp", "browser": target["browser"]})
            elif "firefox" in owners.get(port, "") or "wolf" in owners.get(port, ""):
                debuggable.append({"port": port, "protocol": "bidi", "browser": owners[port]})
    return {
        "installed": browser_capture.installed_browsers(),
        "debuggable": debuggable,
        "advice": "" if debuggable else browser_capture.NO_BROWSER_ADVICE,
        "launchable": sorted(browser_capture.installed_browsers()),
    }


async def handle_extensions(request: web.Request, ctx: Any) -> web.Response:
    """GET /extensions: HAR capture readiness (kept for the existing panel)."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response(await _browser_readiness())


async def handle_browsers(request: web.Request, ctx: Any) -> web.Response:
    """GET /browsers: Debuggable browsers now, plus the live capture state while recording."""
    denied = _unauthorized(request)
    if denied:
        return denied
    state = await _browser_readiness()
    state["capture"] = _FLOW_ENGINE.get_status().get("har")
    return web.json_response(state)


async def handle_launch_browser(request: web.Request, ctx: Any) -> web.Response:
    """POST /browsers/launch {browser, url}: open a capturable browser on its own Flow profile."""
    denied = _unauthorized(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except Exception:
        body = {}
    kind = str(body.get("browser") or "").lower()
    if kind not in browser_capture.installed_browsers():
        return web.json_response({"error": f"unknown or uninstalled browser '{kind}'"}, status=400)
    try:
        # Worker thread: Firefox's extension install runs its own short BiDi event loop.
        result = await asyncio.get_running_loop().run_in_executor(
            None, browser_capture.launch_capture_browser, kind, str(body.get("url") or "about:blank"))
    except (ValueError, OSError) as error:
        return web.json_response({"error": str(error)}, status=400)
    return web.json_response(result)


async def handle_diagnostics(request: web.Request, ctx: Any) -> web.Response:
    """GET /diagnostics: Diagnostic snapshot for Flow."""
    denied = _unauthorized(request)
    if denied:
        return denied
    roots = [str(r) for r in _FLOW_ENGINE.get_sessions_roots()]
    flows = _FLOW_ENGINE.list_flows()
    return web.json_response({
        "status": "healthy",
        "engine": "Flow Native Python Engine v2.0.0",
        "bridgeDown": False,
        "sessions_roots": roots,
        "flow_count": len(flows),
        "active_session": _FLOW_ENGINE.get_status(),
        "fidelity": fidelity_catalog.DEFAULT_LEVEL,
        "har_transports": ["Chromium CDP", "Firefox WebDriver BiDi"],
        "har_readiness": await _browser_readiness(),
    })


async def handle_session_start(request: web.Request, ctx: Any) -> web.Response:
    """POST /session/start: Begin a new Flow recording session."""
    denied = _unauthorized(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except Exception:
        body = {}
    name = body.get("name") or "Recorded Flow"
    fidelity = int(body.get("fidelity") or fidelity_catalog.DEFAULT_LEVEL)
    result = _FLOW_ENGINE.start_session(name=name, fidelity=fidelity)
    return web.json_response(result)


async def handle_session_stop(request: web.Request, ctx: Any) -> web.Response:
    """POST /session/stop: Stop current recording and build deliverables."""
    denied = _unauthorized(request)
    if denied:
        return denied
    result = _FLOW_ENGINE.stop_session()
    return web.json_response(result)


async def _json_body(request: web.Request) -> dict[str, Any]:
    try:
        body = await request.json()
    except Exception:
        return {}
    return body if isinstance(body, dict) else {}


async def handle_bridge_status(request: web.Request, ctx: Any) -> web.Response:
    """GET /extension-bridge: paired extensions, live connections and pending pair requests."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response(_BRIDGE.status())


async def handle_bridge_decide(request: web.Request, ctx: Any) -> web.Response:
    """POST /extension-bridge/{action}: approve or deny a pending pair request, or revoke a client."""
    denied = _unauthorized(request)
    if denied:
        return denied
    action = request.match_info.get("action", "")
    body = await _json_body(request)
    loop = asyncio.get_running_loop()
    try:
        if action == "approve":
            ok = await loop.run_in_executor(None, _BRIDGE.approve, str(body.get("nonce", "")), bool(body.get("remember", True)))
        elif action == "deny":
            ok = await loop.run_in_executor(None, _BRIDGE.deny, str(body.get("nonce", "")))
        elif action == "revoke":
            ok = await loop.run_in_executor(None, _BRIDGE.revoke, str(body.get("client_id", "")))
        else:
            return web.json_response({"error": f"unknown action '{action}'"}, status=400)
    except RuntimeError as error:
        return web.json_response({"error": str(error)}, status=503)
    return web.json_response({"ok": ok}, status=200 if ok else 404)


async def handle_bridge_tool(request: web.Request, ctx: Any) -> web.Response:
    """POST /extension-bridge/tool {tool, arguments, client_id}: run one extension browser tool."""
    denied = _unauthorized(request)
    if denied:
        return denied
    body = await _json_body(request)
    loop = asyncio.get_running_loop()
    try:
        result = await loop.run_in_executor(None, lambda: _BRIDGE.run_tool(
            str(body.get("tool", "")), body.get("arguments") or {}, str(body.get("client_id") or "")))
    except (ValueError, RuntimeError, TimeoutError) as error:
        return web.json_response({"error": str(error) or type(error).__name__}, status=400)
    return web.json_response(result)


async def handle_open_app(request: web.Request, ctx: Any) -> web.Response:
    """POST /open-app: No-op for in-process engine (already active)."""
    denied = _unauthorized(request)
    if denied:
        return denied
    return web.json_response({"ok": True, "running": True, "engine": "in-process"})


def register_routes(ctx: Any) -> list[AppRoute]:
    """Register all Flow app routes under /api/apps/flow, and start the extension bridge."""
    if ctx is not None:  # tests register with ctx=None and must not bind the real port
        _BRIDGE.start()
        _FLOW_ENGINE.bridge = _BRIDGE
    return [
        AppRoute(method="GET", path="/status", handler=handle_status),
        AppRoute(method="GET", path="/flows", handler=handle_list_flows),
        AppRoute(method="GET", path="/flows/{id}", handler=handle_flow_detail),
        AppRoute(method="DELETE", path="/flows/{id}", handler=handle_delete_flow),
        AppRoute(method="POST", path="/flows/{id}/rename", handler=handle_rename_flow),
        AppRoute(method="GET", path="/flows/{id}/list.md", handler=handle_get_list_md),
        AppRoute(method="GET", path="/flows/{id}/screenshots", handler=handle_list_screenshots),
        AppRoute(method="GET", path="/flows/{id}/screenshots/{name}", handler=handle_get_screenshot),
        AppRoute(method="GET", path="/flows/{id}/events.jsonl", handler=handle_get_events_jsonl),
        AppRoute(method="GET", path="/flows/{id}/system-events", handler=handle_get_system_events),
        AppRoute(method="GET", path="/flows/{id}/har-entries.jsonl", handler=handle_get_har_entries),
        AppRoute(method="GET", path="/flows/{id}/network.har", handler=handle_get_network_har),
        AppRoute(method="GET", path="/flows/{id}/agent-brief", handler=handle_get_agent_brief),
        AppRoute(method="POST", path="/flows/{id}/build-list", handler=handle_build_list),
        AppRoute(method="POST", path="/flows/{id}/to-script", handler=handle_to_script),
        AppRoute(method="POST", path="/flows/{id}/replay", handler=handle_replay),
        AppRoute(method="POST", path="/flows/{id}/interface", handler=handle_to_interface),
        AppRoute(method="GET", path="/interfaces", handler=handle_list_interfaces),
        AppRoute(method="GET", path="/interfaces/{id}", handler=handle_get_interface),
        AppRoute(method="POST", path="/interfaces/{id}/validate", handler=handle_validate_interface),
        AppRoute(method="POST", path="/interfaces/{id}/call", handler=handle_call_interface),
        AppRoute(method="GET", path="/providers", handler=handle_providers),
        AppRoute(method="GET", path="/scripts", handler=handle_list_scripts),
        AppRoute(method="GET", path="/scripts/{id}", handler=handle_get_script),
        AppRoute(method="POST", path="/scripts/{id}/run", handler=handle_run_script),
        AppRoute(method="GET", path="/skills", handler=handle_list_skills),
        AppRoute(method="GET", path="/list-types", handler=handle_list_types),
        AppRoute(method="GET", path="/fidelity", handler=handle_fidelity),
        AppRoute(method="GET", path="/extensions", handler=handle_extensions),
        AppRoute(method="GET", path="/browsers", handler=handle_browsers),
        AppRoute(method="POST", path="/browsers/launch", handler=handle_launch_browser),
        AppRoute(method="GET", path="/extension-bridge", handler=handle_bridge_status),
        AppRoute(method="POST", path="/extension-bridge/tool", handler=handle_bridge_tool),
        AppRoute(method="POST", path="/extension-bridge/{action}", handler=handle_bridge_decide),
        AppRoute(method="GET", path="/diagnostics", handler=handle_diagnostics),
        AppRoute(method="POST", path="/session/start", handler=handle_session_start),
        AppRoute(method="POST", path="/session/stop", handler=handle_session_stop),
        AppRoute(method="POST", path="/open-app", handler=handle_open_app),
    ]
