"""Flow agent tools: record flows, read their HAR, and drive paired browser extensions.

Runs as its own process; reaches Flow inside the Crew gateway through the
extension bridge's token-guarded loopback endpoint (127.0.0.1:32146/agent).
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from codex_crew.mcp_shared import run_mcp_stdio_loop  # noqa: E402
from backend.platform_paths import flow_root  # noqa: E402

VERSION = "2.2.0"
# Tests point this at a bridge on another port; anything but loopback is ignored so the token stays local.
_OVERRIDE = os.environ.get("FLOW_AGENT_URL", "")
BRIDGE = _OVERRIDE if re.fullmatch(r"http://127\.0\.0\.1:\d{2,5}/agent", _OVERRIDE) else "http://127.0.0.1:32146/agent"
TOKEN_FILE = flow_root() / "agent-token"

S = {"type": "string", "maxLength": 2000}
I = {"type": "integer", "minimum": 0, "maximum": 1000000}
TOOLS_DOC = ("observe (read the page: text, headings and interactive elements with refs), navigate {url}, "
             "reload, back, forward, click/double_click/hover/focus {ref}, type {ref, text}, clear {ref}, "
             "select {ref, value}, press {key}, scroll {direction|ref}, wait {ms}, screenshot, tab_list, "
             "tab_open {url}, tab_select {id}, tab_close {id}, window_list, window_open {url}, "
             "download {url}, upload_choose {ref, paths}")
TOOLS = [
    ("flow_status", "Flow recording state: whether a recording runs, its counts, and which browsers its HAR "
                    "capture is attached to (with advice when none are).", {}, [], None),
    ("flow_record_start", "Start a Flow recording: window focus, screenshots, browser steps and HAR from every "
                          "debuggable browser and paired extension. fidelity 1-10 (default 9; 10 adds redacted "
                          "bodies). CF-11 is owner-only.", {"name": S, "fidelity": I}, [], "record_start"),
    ("flow_record_stop", "Stop the Flow recording and finalize network.har, events and the step list.", {}, [],
     "record_stop"),
    ("flow_list", "Recorded flows, newest first, with ids, titles, counts and whether they have a HAR.",
     {"limit": I}, [], "flows"),
    ("flow_har_summary", "Summarize one flow's network.har: request count, status classes, browsers, top hosts, "
                         "failed requests and slowest requests.", {"flow_id": S}, ["flow_id"], "har_summary"),
    ("flow_build_list", "Build a flow document. type: standard, process_map, sipoc, current_vs_ideal or "
                        "har_analysis. Returns markdown.", {"flow_id": S, "type": S}, ["flow_id"], "build_list"),
    ("flow_launch_browser", "Open chrome, edge, brave, vivaldi or firefox on a separate Flow profile with a "
                            "loopback debug port (minimized), so Flow captures its HAR.",
     {"browser": S, "url": S}, ["browser"], "launch_browser"),
    ("browser_clients", "Browser extensions paired with Flow (Chrome, Brave, Edge, Firefox): client ids, which "
                        "are connected now, and pending pair requests the owner must approve in Flow.",
     {}, [], "browser_clients"),
    ("browser_tool", "Run one action in a paired browser through the Flow extension. Call observe first: "
                     "element refs come from the latest observe and go stale after the page changes. "
                     "Give client_id when several browsers are connected. Tools: " + TOOLS_DOC,
     {"tool": S, "arguments": {"type": "object"}, "client_id": S, "run_id": S}, ["tool"], "browser_tool"),
    ("flow_interfaces", "Flow Interfaces: agent CLIs generated from recorded flows. No id lists them with their "
                        "checks and latest model validation; with interface_id returns the manifest (every command, "
                        "option and risk) and its SKILL.md.", {"interface_id": S}, [], "local:interfaces"),
    ("flow_interface_generate", "Generate (or regenerate) the agent CLI for one recorded flow from its HAR and steps, "
                                "then run Flow's deterministic checks. Returns the interface summary.",
     {"flow_id": S}, ["flow_id"], "local:generate"),
    ("flow_interface_call", "Run one Flow Interface CLI command, for example argv [\"orders\", \"" + chr(45) * 2 +
                            "orders_id\", \"42\"]. Plans the request only (dry run) unless live is true; a write "
                            "also needs \"" + chr(45) * 2 + "confirm\" in argv, and the owner's approval first.",
     {"interface_id": S, "argv": {"type": "array", "items": S, "maxItems": 60}, "live": {"type": "boolean"}},
     ["interface_id", "argv"], "local:call"),
    ("flow_interface_validate", "Run Flow's deterministic checks on an interface: compiles, describes itself, help "
                                "for every command, recorded requests replay identically, unconfirmed writes refused.",
     {"interface_id": S}, ["interface_id"], "local:validate"),
    ("flow_interface_record_validation", "Record a model validation: give the realistic agent tasks you chose and the "
                                         "exact argv you would run for each. Flow dry runs every argv itself and "
                                         "scores it; your own verdict is not used.",
     {"interface_id": S, "model": S, "provider": S,
      "invocations": {"type": "array", "maxItems": 20, "items": {
          "type": "object", "properties": {"task": S, "argv": {"type": "array", "items": S, "maxItems": 60}},
          "required": ["task", "argv"], "additionalProperties": False}}},
     ["interface_id", "model", "invocations"], "local:record"),
]


def _local(op: str, args: dict):
    """Interface tools work on Flow's files directly, so they need no gateway round trip."""
    from backend import interfaces
    from backend.engine import get_data_dirs
    primary, legacy = get_data_dirs()

    def session(flow_id: str):
        if not interfaces._ID_RE.match(flow_id):
            return None
        for root in (primary, legacy):
            candidate = root / "sessions" / flow_id
            if (candidate / "session.json").is_file():
                return candidate
        return None

    iid = str(args.get("interface_id") or "")
    if op == "interfaces":
        if not iid:
            return interfaces.list_interfaces(primary)
        target = interfaces.interface_dir(primary, iid)
        return {"interface": interfaces.summary(target),
                "manifest": json.loads((target / "manifest.json").read_text(encoding="utf-8")),
                "skill": (target / "SKILL.md").read_text(encoding="utf-8")}
    if op == "generate":
        flow_id = str(args.get("flow_id") or "")
        found = session(flow_id)
        if found is None:
            raise KeyError(f"flow '{flow_id}' not found")
        interfaces.generate(flow_id, found, primary)
        target = interfaces.interface_dir(primary, flow_id)
        interfaces.validate(target, found)
        return interfaces.summary(target)
    target = interfaces.interface_dir(primary, iid)
    if op == "call":
        return interfaces.call(target, args.get("argv"), allow_live=args.get("live") is True)
    if op == "validate":
        return interfaces.validate(target, session(iid))
    if op == "record":
        return interfaces.record_model_validation(target, str(args.get("model") or ""),
                                                  str(args.get("provider") or ""), args.get("invocations"))
    raise ValueError(f"unknown op '{op}'")


def list_tools():
    return [{"name": n, "description": d,
             "inputSchema": {"type": "object", "properties": p, "required": r, "additionalProperties": False}}
            for n, d, p, r, _ in TOOLS]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _agent(op: str, args: dict) -> dict:
    try:
        token = TOKEN_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return {"error": "Flow is not running in Crew (no agent token yet). Enable and trust the Flow app."}
    request = urllib.request.Request(BRIDGE, data=json.dumps({"op": op, "args": args}).encode("utf-8"),
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        with _LOCAL_OPENER.open(request, timeout=90) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            return json.loads(error.read().decode("utf-8"))
        except ValueError:
            return {"error": f"HTTP {error.code}"}
    except (urllib.error.URLError, OSError):
        return {"error": "Flow's bridge on 127.0.0.1:32146 is not reachable. Is the Flow app enabled and trusted in Crew?"}


def bounded_result(result):
    """Keep structured replies valid below the host's text response limit."""
    def encode(value):
        return json.dumps(value, ensure_ascii=False, default=str, separators=(",", ":"))

    encoded = encode(result)
    if len(encoded) <= 90000:
        return encoded
    result = json.loads(encoded)
    pending = [result]
    while pending:
        node = pending.pop()
        if isinstance(node, list):
            pending.extend(node)
        elif isinstance(node, dict):
            if isinstance(node.get("interactive"), list):
                compact = []
                for item in node["interactive"]:
                    if not isinstance(item, dict):
                        compact.append(item)
                        continue
                    kept = {key: item[key] for key in
                            ("ref", "role", "name", "state", "value_metadata") if key in item}
                    if isinstance(kept.get("name"), str):
                        kept["name"] = kept["name"][:96]
                    attributes = item.get("attributes")
                    if isinstance(attributes, dict):
                        kept["attributes"] = {
                            key: value for key, value in attributes.items()
                            if key in ("href", "type", "placeholder") or
                            (key.startswith("aria" + chr(45)) and key not in
                             tuple("aria" + chr(45) + label for label in ("label", "labelledby", "describedby")))
                        }
                    compact.append(kept)
                node["interactive"] = compact
                node["mcp_compacted"] = True
                truncation = node.get("truncation")
                if not isinstance(truncation, dict):
                    truncation = node["truncation"] = {}
                truncation["names"] = True
                if isinstance(node.get("page_text"), str) and len(node["page_text"]) > 8000:
                    node["page_text"] = node["page_text"][:8000]
                    truncation["page_text"] = True
                if isinstance(node.get("headings"), list) and len(node["headings"]) > 20:
                    node["headings"] = node["headings"][:20]
                    truncation["headings"] = True
            pending.extend(node.values())
    encoded = encode(result)
    if len(encoded) <= 90000:
        return encoded
    return encode({"error": "Response exceeds the MCP size limit. Request a smaller result.",
                   "code": "response_too_large", "truncated": True})


def call_tool(name, args):
    tool = next((t for t in TOOLS if t[0] == name), None)
    if tool is None or not isinstance(args, dict):
        return "Error: unknown Flow tool."
    op = tool[4] or "status"
    if op.startswith("local:"):
        try:
            return bounded_result(_local(op[6:], args))
        except (KeyError, ValueError, OSError) as error:
            return "Error: " + str(error)
    reply = _agent(op, args)
    if "error" in reply:
        return "Error: " + str(reply["error"])
    return bounded_result(reply.get("result"))


def main():
    run_mcp_stdio_loop("flow", VERSION, list_tools, call_tool)


if __name__ == "__main__":
    main()
