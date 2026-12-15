"""Flow Interfaces: a synthetic HAR becomes an agent CLI that plans the recorded requests exactly,
refuses an unconfirmed write, and scores a model's invocations. No network.
Run: python tests/test_interfaces.py
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend import interfaces  # noqa: E402

D = chr(45)
failures = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global failures
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else "  " + str(detail)[:400]))
    failures += 0 if ok else 1


def entry(method, url, status=200, mime="application/json", resource="XHR", post=None):
    request = {"method": method, "url": url, "headers": [{"name": "Cookie", "value": "[redacted]"}],
               "queryString": []}
    if post is not None:
        request["postData"] = post
    return {"request": request, "response": {"status": status, "content": {"mimeType": mime}},
            "_resourceType": resource}


HAR = [
    entry("GET", "https://shop.test/api/v1/orders/12345?status=open&page=2"),
    entry("GET", "https://shop.test/api/v1/orders/777?status=closed"),
    entry("POST", "https://shop.test/api/v1/orders/12345/notes", post={"mimeType": "application/json",
                                                                        "text": json.dumps({"note": "x", "pin": True})}),
    entry("GET", "https://shop.test/static/app.js", mime="application/javascript", resource="Script"),
    entry("GET", "https://shop.test/logo.png", mime="image/png", resource="Image"),
    entry("GET", "https://www.google" + D + "analytics.com/collect?v=1"),
    entry("GET", "https://shop.test/checkout", mime="text/html", resource="Document"),
    entry("OPTIONS", "https://shop.test/api/v1/orders/1"),
    entry("GET", "https://shop.test/old", status=302),
]

with tempfile.TemporaryDirectory() as tmp:
    data = Path(tmp)
    session = data / "sessions" / "flow1"
    session.mkdir(parents=True)
    (session / "session.json").write_text(json.dumps({"id": "flow1", "title": "Shop orders", "fidelity": "CF" + D + "9"}))
    # A zero width space recorded from a page once broke describe on a Windows console.
    (session / "flow.json").write_text(json.dumps({"title": "Shop orders", "steps": [{"summary": "Open\u200b orders"}]}))
    (session / "network.har").write_text(json.dumps({"log": {"entries": HAR}}))

    commands = interfaces.endpoints_from_entries(HAR)
    check("keeps only API requests", sorted(c["method"] + " " + c["path"] for c in commands) ==
          ["GET /api/v1/orders/{orders_id}", "POST /api/v1/orders/{orders_id}/notes"], [c["path"] for c in commands])
    get = next(c for c in commands if c["method"] == "GET")
    post = next(c for c in commands if c["method"] == "POST")
    check("query options collected", [q["name"] for q in get["query"]] == ["status", "page"], get["query"])
    check("write risk and body fields", post["risk"] == "write" and post["body"]["fields"] == ["note", "pin"], post)
    check("auth header names only", get["auth_headers"] == ["cookie"], get["auth_headers"])

    summary = interfaces.generate("flow1", session, data)
    target = data / "interfaces" / "flow1"
    check("writes cli, manifest and skill", all((target / n).is_file() for n in ("flowcli.py", "manifest.json", "SKILL.md")))
    check("summary counts", summary["commands"] == 2 and summary["writes"] == 1, summary)
    check("fidelity warning for writes below CF 10", any("CF 9" in w for w in summary["warnings"]), summary["warnings"])
    check("no recorded values in the CLI", "12345" not in (target / "flowcli.py").read_text(encoding="utf-8"))
    steps = interfaces.call(target, ["steps"])
    check("invisible characters stripped from steps", steps["exit"] == 0 and (steps["output"] or {}).get("steps") == ["Open orders"], steps)

    planned = interfaces.call(target, [get["name"], D * 2 + "orders_id", "42", D * 2 + "status", "open"])
    out = planned["output"] or {}
    check("dry run plans the request", planned["exit"] == 0 and out.get("dry_run") is True and
          out.get("url") == "https://shop.test/api/v1/orders/42?status=open", planned)
    # Found by the Claude model validation on 2026-12-04: hidden body option and no content type.
    skill = (target / "SKILL.md").read_text(encoding="utf-8")
    check("skill documents the body option of write commands", D * 2 + "body (application/json; fields: note, pin)" in skill, skill)
    jbody = interfaces.call(target, [post["name"], D * 2 + "orders_id", "7", D * 2 + "body", '{"note": "hi"}'])
    check("JSON body planned with its content type", (jbody["output"] or {}).get("content_type") == "application/json", jbody)
    session_less = dict(post, body={"mime": "", "fields": [], "captured": False})
    (target / "manifest.json").write_text(json.dumps(dict(json.loads((target / "manifest.json").read_text()), commands=[get, session_less])))
    (target / "flowcli.py").write_text(interfaces.render_cli(json.loads((target / "manifest.json").read_text())), encoding="utf-8")
    tbody = interfaces.call(target, [post["name"], D * 2 + "orders_id", "7", D * 2 + "body", "plain words"])
    guessed = interfaces.call(target, [post["name"], D * 2 + "orders_id", "7", D * 2 + "body", "{}"])
    check("uncaptured body: JSON guessed as JSON, other text as text",
          (guessed["output"] or {}).get("content_type") == "application/json" and
          str((tbody["output"] or {}).get("content_type", "")).startswith("text/plain"), (guessed, tbody))
    interfaces.generate("flow1", session, data)
    stripped = interfaces.call(target, [get["name"], D * 2 + "orders_id", "42", D * 2 + "live"])
    check("live is stripped unless allowed", (stripped["output"] or {}).get("dry_run") is True, stripped)

    report = interfaces.validate(target, session)
    check("deterministic validation passes", report["ok"], report)
    check("replay matches every recorded request", report["replay"] == {"matched": 3, "total": 3}, report["replay"])
    check("unconfirmed write refused", any(c["name"] == "write needs confirm" and c["ok"] for c in report["checks"]), report)

    scored = interfaces.record_model_validation(target, "test model", "test", [
        {"task": "open order 9", "argv": [get["name"], D * 2 + "orders_id", "9"]},
        {"task": "made up", "argv": ["delete_everything"]},
    ])
    check("model invocations scored by Flow", scored["passed"] == 1 and scored["total"] == 2 and not scored["ok"], scored)
    listed = interfaces.list_interfaces(data)
    check("list shows checks and latest model", listed and listed[0]["checks"]["ok"] and listed[0]["model"]["passed"] == 1, listed)
    try:
        interfaces.interface_dir(data, "../flow1")
        check("rejects path traversal", False)
    except ValueError:
        check("rejects path traversal", True)

# MCP tools, through the real call_tool, against a temporary LOCALAPPDATA.
import os  # noqa: E402

with tempfile.TemporaryDirectory() as tmp:
    os.environ["LOCALAPPDATA"] = tmp
    session = Path(tmp) / "flow" / "sessions" / "flow2"
    session.mkdir(parents=True)
    (session / "session.json").write_text(json.dumps({"id": "flow2", "title": "Shop orders"}))
    (session / "network.har").write_text(json.dumps({"log": {"entries": HAR}}))
    sys.path.insert(0, str(ROOT / "backend"))
    import mcp_server  # noqa: E402

    names = {t["name"] for t in mcp_server.list_tools()}
    check("MCP lists the interface tools", {"flow_interfaces", "flow_interface_generate", "flow_interface_call",
                                            "flow_interface_validate", "flow_interface_record_validation"} <= names)
    generated = json.loads(mcp_server.call_tool("flow_interface_generate", {"flow_id": "flow2"}))
    check("MCP generate validates", generated["checks"]["ok"] and generated["commands"] == 2, generated)
    listed = json.loads(mcp_server.call_tool("flow_interfaces", {}))
    check("MCP list", [i["id"] for i in listed] == ["flow2"], listed)
    name = next(c["name"] for c in json.loads(mcp_server.call_tool("flow_interfaces", {"interface_id": "flow2"}))
                ["manifest"]["commands"] if c["method"] == "GET")
    called = json.loads(mcp_server.call_tool("flow_interface_call", {"interface_id": "flow2", "argv": [
        name, D * 2 + "orders_id", "5", D * 2 + "live"]}))
    check("MCP call stays a dry run without live", called["output"]["dry_run"] is True, called)
    recorded = json.loads(mcp_server.call_tool("flow_interface_record_validation", {
        "interface_id": "flow2", "model": "m", "invocations": [{"task": "t", "argv": [name, D * 2 + "orders_id", "5"]}]}))
    check("MCP record scores the invocation", recorded["ok"] and recorded["passed"] == 1, recorded)
    check("MCP unknown interface is an error", mcp_server.call_tool("flow_interfaces", {"interface_id": "nope"}).startswith("Error:"))

# HTTP routes the Interfaces page uses, with the same mock request as test_flow_backend.py.
import asyncio  # noqa: E402

with tempfile.TemporaryDirectory() as tmp:
    os.environ["LOCALAPPDATA"] = tmp
    session = Path(tmp) / "flow" / "sessions" / "flow3"
    session.mkdir(parents=True)
    (session / "session.json").write_text(json.dumps({"id": "flow3", "title": "Shop orders"}))
    (session / "network.har").write_text(json.dumps({"log": {"entries": HAR}}))
    (session / "flow.json").write_text(json.dumps({"title": "Shop orders", "steps": []}))
    from backend import routes  # noqa: E402  (engine binds LOCALAPPDATA at import)

    class Req:
        def __init__(self, user=None, match_info=None, body=None):
            self._user, self.match_info, self.query, self._body = user, match_info or {}, {}, body or {}

        def get(self, key, default=None):
            return self._user if key == "user" else default

        async def json(self):
            return self._body

    def hit(handler, user=True, **kw):
        resp = asyncio.run(handler(Req({"name": "t"} if user else None, **kw), None))
        return resp.status, json.loads(resp.body.decode("utf-8")) if resp.body else None

    paths = {r.path for r in routes.register_routes(None)}
    check("routes registered", {"/flows/{id}/interface", "/interfaces", "/interfaces/{id}",
                                "/interfaces/{id}/validate", "/interfaces/{id}/call"} <= paths, paths)
    check("401 without a user", hit(routes.handle_list_interfaces, user=False)[0] == 401)
    check("400 for a bad id", hit(routes.handle_get_interface, match_info={"id": "../x"})[0] == 400)
    check("404 before generation", hit(routes.handle_get_interface, match_info={"id": "flow3"})[0] == 404)
    status, body = hit(routes.handle_to_interface, match_info={"id": "flow3"})
    check("generate route", status == 200 and body["interface"]["checks"]["ok"], body)
    status, body = hit(routes.handle_list_interfaces)
    check("list route", status == 200 and [i["id"] for i in body["interfaces"]] == ["flow3"], body)
    status, body = hit(routes.handle_get_interface, match_info={"id": "flow3"})
    check("detail route has manifest and skill", status == 200 and body["manifest"]["commands"] and
          body["skill"].startswith(D * 3), status)
    status, body = hit(routes.handle_validate_interface, match_info={"id": "flow3"})
    check("validate route", status == 200 and body["checks"]["ok"], body)
    status, body = hit(routes.handle_call_interface, match_info={"id": "flow3"}, body={"argv": ["describe", D * 2 + "live"]})
    check("call route is dry run only", status == 200 and D * 2 + "live" not in body["argv"], body)
    status, body = hit(routes.handle_call_interface, match_info={"id": "flow3"}, body={"argv": "describe"})
    check("call route rejects bad argv", status == 400, body)

print(f"\n{failures} check(s) failed" if failures else "\nall checks passed")
sys.exit(1 if failures else 0)
