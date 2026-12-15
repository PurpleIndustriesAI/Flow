"""Extension bridge, end to end: a fake Flow extension speaks the real WebSocket
protocol against the real bridge and engine (temp data dir, free port), and the
real MCP server process drives it. Run: python tests/test_ext_bridge.py
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import time
import types
import urllib.error
import urllib.request
from pathlib import Path

DATA = Path(tempfile.mkdtemp(prefix="flow-bridge-test-"))
os.environ["FLOW_DATA_ROOT"] = str(DATA)  # engine, bridge and MCP share the test data root

ROOT = Path(__file__).resolve().parent.parent
registry = types.ModuleType("codex_crew.apps.route_registry")
registry.AppRoute = type("AppRoute", (), {"__init__": lambda s, method, path, handler=None: None})
for name, module in (("codex_crew", types.ModuleType("codex_crew")),
                     ("codex_crew.apps", types.ModuleType("codex_crew.apps")),
                     ("codex_crew.apps.route_registry", registry)):
    sys.modules.setdefault(name, module)
sys.path.insert(0, str(ROOT))

import aiohttp  # noqa: E402

from backend import agent_ops, engine, ext_bridge  # noqa: E402

failures = 0


def check(name, condition, detail=""):
    global failures
    print(f"  {'ok  ' if condition else 'FAIL'} {name}" + ("" if condition or not detail else f" - {detail}"))
    failures += 0 if condition else 1


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


PORT = free_port()
eng = engine.FlowEngine()
eng.port_source = lambda: set()
eng._take_screenshot = lambda dest: False
bridge = ext_bridge.ExtensionBridge(eng, eng.primary_dir, port=PORT, agent_ops=agent_ops.make_ops(eng))
eng.bridge = bridge
bridge.start()
check("bridge listens on its port", bridge.running, bridge.error)
WS = f"ws://127.0.0.1:{PORT}/ws"
PNG = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode()


def in_thread(fn, delay):
    def run():
        time.sleep(delay)
        fn()
    threading.Thread(target=run, daemon=True).start()


def approve_first_pending(remember=True):
    for _ in range(50):
        pending = bridge.status()["pending"]
        if pending:
            bridge.approve(pending[0]["nonce"], remember)
            return
        time.sleep(0.1)


async def pair(http, client_id, headers=None):
    async with http.ws_connect(WS, headers=headers or {}) as ws:
        await ws.send_json({"type": "pair.request", "payload": {"client": "Flow Chrome Extension",
                                                                "client_id": client_id, "nonce": "n-" + client_id}})
        msg = await asyncio.wait_for(ws.receive_json(), 10)
        return msg


class FakeExtension:
    """Minimal stand-in for background.js: control socket, capture stream and agent executor."""

    def __init__(self, http, token, client_id, browser="brave"):
        self.http, self.token, self.client_id, self.browser = http, token, client_id, browser
        self.events: list[dict] = []
        self.ws = None

    async def connect(self):
        self.ws = await self.http.ws_connect(WS)
        await self.ws.send_json({"type": "bridge.hello", "token": self.token,
                                 "payload": {"client": "chrome-extension", "client_id": self.client_id,
                                             "runtime_id": "rt-1", "browser": self.browser, "protocol_version": 2}})
        ready = await asyncio.wait_for(self.ws.receive_json(), 5)
        self.task = asyncio.create_task(self.loop())
        return ready

    async def loop(self):
        async for msg in self.ws:
            data = json.loads(msg.data)
            self.events.append(data)
            if data["type"] == "agent.tool.request":
                req = data["payload"]
                scope_ok = req["scope"] == {"kind": "extension_browser", "client_id": self.client_id, "runtime_id": "rt-1"}
                inner = {"data_url": PNG} if req["tool"] == "screenshot" else {"echo": req["arguments"], "scope_ok": scope_ok}
                big = {"url": "https://shop.test/", "title": "Shop", "generation": "g1", "page_text": "x" * 20000}
                await self.ws.send_json({"type": "agent.tool.result", "payload": {
                    "protocol_version": 2, "run_id": req["run_id"], "action_id": req["action_id"], "error": None,
                    "result": {"dispatched": True, "verified": True, "before": big, "after": big, "result": inner}}})
            elif data["type"] == "session.started":
                sid = data["session_id"]
                for i in range(3):
                    await self.ws.send_json({"type": "har.entry", "session_id": sid, "payload": {
                        "startedDateTime": f"2026-10-25T01:00:0{i}.000Z", "time": 12,
                        "request": {"method": "GET", "url": f"https://shop.test/item/{i}", "headers": []},
                        "response": {"status": 200, "content": {"size": 10}}, "timings": {"wait": 12}}})
                await self.ws.send_json({"type": "browser.action", "session_id": sid,
                                         "occurred_at": "2026-10-25T01:00:01.000Z",
                                         "payload": {"kind": "browser.click", "url": "https://shop.test/",
                                                     "selector": "#buy", "text": "Buy"}})

    async def close(self):
        await self.ws.close()


async def main():
    async with aiohttp.ClientSession() as http:
        # ── pairing ──
        in_thread(approve_first_pending, 0.3)
        approved = await pair(http, "brave-1")
        check("pair request approved in Flow returns a token", approved.get("type") == "pair.approved" and approved.get("token"))
        token = approved["token"]
        in_thread(lambda: (time.sleep(0.2), bridge.deny(bridge.status()["pending"][0]["nonce"])), 0.2)
        again = await pair(http, "brave-1")
        check("remembered client ID alone cannot obtain a token", again.get("type") == "pair.denied" and not again.get("token"))

        in_thread(lambda: (time.sleep(0.2), bridge.deny(bridge.status()["pending"][0]["nonce"])), 0.2)
        denied = await pair(http, "chrome-2")
        check("denied pair request gets pair.denied", denied.get("type") == "pair.denied", str(denied))

        try:
            async with http.ws_connect(WS, headers={"Origin": "https://evil.test"}):
                web_ok = True
        except aiohttp.WSServerHandshakeError as error:
            web_ok = error.status != 403
        check("a web page origin cannot open the bridge socket", not web_ok)

        async with http.ws_connect(WS) as ws:
            await ws.send_json({"type": "bridge.hello", "token": "wrong", "payload": {}})
            msg = await ws.receive_json()
            check("wrong token gets 'authentication failed'", "authentication failed" in msg.get("error", ""))
        async with http.ws_connect(WS) as ws:
            await ws.send_json({"type": "har.entry", "payload": {}})
            msg = await ws.receive_json()
            check("pre-auth traffic is refused", msg.get("type") == "bridge.error")

        # ── control channel ──
        ext = FakeExtension(http, token, "brave-1")
        ready = await ext.connect()
        check("hello gets bridge.ready with no active session", ready.get("type") == "bridge.ready" and ready.get("session_id") is None, str(ready))
        status = bridge.status()
        check("status shows the client connected with its browser",
              any(c["client_id"] == "brave-1" and c["connected"] and c["browser"] == "brave" for c in status["clients"]), json.dumps(status))
        await ext.ws.send_json({"type": "client.diagnostics", "payload": {"paired": True, "sw_restarts": 2}})
        await asyncio.sleep(0.2)
        check("client.diagnostics stored", bridge.status()["clients"][0]["diagnostics"] == {"paired": True, "sw_restarts": 2})

        # ── AI tool round trip (from a worker thread, as routes/agent do) ──
        loop = asyncio.get_running_loop()
        res = await loop.run_in_executor(None, lambda: bridge.run_tool("navigate", {"url": "https://shop.test/"}))
        check("browser_tool navigate round-trips with correct scope", res["ok"] and res["result"]["result"]["scope_ok"]
              and res["result"]["result"]["echo"] == {"url": "https://shop.test/"}, json.dumps(res)[:300])
        check("before/after observations are trimmed for the model", res["result"]["before"] == {"url": "https://shop.test/", "title": "Shop", "generation": "g1"})
        shot = await loop.run_in_executor(None, lambda: bridge.run_tool("screenshot"))
        path = Path(shot["result"]["result"]["path"])
        check("screenshot saved to a PNG file instead of a data URL", path.is_file() and path.read_bytes().startswith(b"\x89PNG"), json.dumps(shot)[:200])
        try:
            await loop.run_in_executor(None, lambda: bridge.run_tool("rm_rf", {}))
            bad = False
        except ValueError:
            bad = True
        check("unsupported tool refused before reaching the browser", bad)

        # extension popup chat is retired, honestly
        await ext.ws.send_json({"type": "agent.run.start", "payload": {"run_id": "r1"}})
        await asyncio.sleep(0.3)
        check("popup chat start is rejected with a pointer to Crew",
              any(e["type"] == "agent.run.rejected" and "Crew" in e["payload"]["reason"] for e in ext.events))

        # ── recording: broadcast, HAR + steps from the extension ──
        started = await loop.run_in_executor(None, lambda: eng.start_session(name="Bridge test", fidelity=9))
        await asyncio.sleep(1.0)
        check("session.started broadcast reaches the extension",
              any(e["type"] == "session.started" and e["session_id"] == started["id"] for e in ext.events))
        check("extension HAR entries counted live", eng.get_status()["har_entries"] == 3, str(eng.get_status()["har_entries"]))
        # the same request also seen over CDP must not be counted twice
        eng.ingest_har_entry({"startedDateTime": "2026-10-25T01:00:00+00:00", "_transport": "cdp",
                              "request": {"method": "GET", "url": "https://shop.test/item/0"}, "response": {"status": 200}})
        check("cross-transport duplicate is dropped", eng.get_status()["har_entries"] == 3)
        stopped = await loop.run_in_executor(None, eng.stop_session)
        check("session.stopped broadcast reaches the extension", any(e["type"] == "session.stopped" for e in ext.events))
        check("stop reports the extension's HAR entries", stopped["har_entries"] == 3, str(stopped))
        session_dir = eng.find_session_dir(started["id"])
        har = json.loads((session_dir / "network.har").read_text(encoding="utf-8"))["log"]["entries"]
        check("network.har entries tagged with browser and transport",
              all(e["_browser"] == "brave" and e["_transport"] == "extension" for e in har))
        kinds = [json.loads(l)["kind"] for l in (session_dir / "events.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        check("extension click step lands in events.jsonl", "browser.click" in kinds, str(kinds))

        # extension-owned recording: session.start / session.stop from the extension
        await ext.ws.send_json({"type": "session.start", "session_id": "ext-1", "payload": {"name": "From popup"}})
        await asyncio.sleep(0.6)
        check("extension session.start starts a Flow recording", eng.get_status().get("recording") is True
              and eng.get_status().get("source") == "brave-extension", json.dumps(eng.get_status())[:200])
        await ext.ws.send_json({"type": "session.stop", "session_id": "ext-1", "payload": {}})
        check("extension session.stop stops it", await loop.run_in_executor(
            None, lambda: next((True for _ in range(60) if not eng.get_status()["recording"] or time.sleep(0.1)), False)))

        # ── /agent HTTP endpoint (what the MCP process uses) ──
        token_path = DATA / "flow" / "agent-token"
        token_value = token_path.read_text().strip()
        if os.name != "nt":
            check("agent token has owner only permissions", token_path.stat().st_mode & 0o777 == 0o600)
            check("pairing state has owner only permissions", (DATA / "flow" / "extension-bridge.json").stat().st_mode & 0o777 == 0o600)
        async with http.post(f"http://127.0.0.1:{PORT}/agent", json={"op": "status"}) as r:
            check("/agent without token is 401", r.status == 401)
        async with http.post(f"http://127.0.0.1:{PORT}/agent", json={"op": "status"},
                             headers={"Authorization": f"Bearer {token_value}", "Origin": "https://evil.test"}) as r:
            check("/agent from a web origin is 403 even with the token", r.status == 403)
        async with http.post(f"http://127.0.0.1:{PORT}/agent", json={"op": "approve", "args": {}},
                             headers={"Authorization": f"Bearer {token_value}"}) as r:
            check("/agent cannot approve pairing", r.status == 400)
        async with http.post(f"http://127.0.0.1:{PORT}/agent", json={"op": "record_start", "args": {"fidelity": 11}},
                             headers={"Authorization": f"Bearer {token_value}"}) as r:
            check("/agent cannot start CF-11", r.status == 400 and "owner" in (await r.json())["error"])

        # ── real MCP server process ──
        def mcp(*calls):
            lines = [{"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                "protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"}]
            lines += [{"jsonrpc": "2.0", "id": i + 1, "method": "tools/call", "params": {"name": n, "arguments": a}}
                      for i, (n, a) in enumerate(calls)]
            # Keep stdin open until every call answers, like the gateway does: Core's stdio loop
            # queues calls behind a busy worker and drops that backlog when stdin closes.
            proc = subprocess.Popen([sys.executable, str(ROOT / "backend" / "mcp_server.py")],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                    env=dict(os.environ, FLOW_AGENT_URL=f"http://127.0.0.1:{PORT}/agent"),
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            proc.stdin.write("\n".join(json.dumps(l) for l in lines) + "\n")
            proc.stdin.flush()
            replies, deadline = {}, time.monotonic() + 60
            while len(replies) < len(calls) + 1 and time.monotonic() < deadline:
                line = proc.stdout.readline()
                if not line:
                    break
                if line.strip().startswith("{"):
                    reply = json.loads(line)
                    if "id" in reply:
                        replies[reply["id"]] = reply
            proc.stdin.close()
            try:
                err = proc.communicate(timeout=15)[1]
            except subprocess.TimeoutExpired:
                proc.kill()
                err = proc.communicate()[1]
            return replies, err

        replies, err = await loop.run_in_executor(None, lambda: mcp(("browser_clients", {}),
                                                                   ("browser_tool", {"tool": "navigate", "arguments": {"url": "https://shop.test/a"}}),
                                                                   ("flow_list", {"limit": 5}),
                                                                   ("flow_record_start", {"fidelity": 11})))
        text = {i: r.get("result", {}).get("content", [{}])[0].get("text", "") for i, r in replies.items() if i}
        check("MCP browser_clients lists the paired Brave", '"brave-1"' in text.get(1, ""), text.get(1, "")[:200] + err[-300:])
        try:
            tool_ok = json.loads(text.get(2, "")).get("ok") is True
        except ValueError:
            tool_ok = False
        check("MCP browser_tool drives the extension", tool_ok and "shop.test/a" in text.get(2, ""), text.get(2, "")[:300])
        check("MCP flow_list returns flows", started["id"] in text.get(3, ""), text.get(3, "")[:200])
        check("MCP refuses CF-11", text.get(4, "").startswith("Error:") and "owner" in text.get(4, ""), text.get(4, ""))

        # ── revoke ──
        await loop.run_in_executor(None, lambda: bridge.revoke("brave-1"))
        await asyncio.sleep(0.3)
        check("revoke disconnects and forgets the client", ext.ws.closed and not bridge.status()["clients"])
        await ext.close()


asyncio.run(main())
bridge.stop()
print(f"\n{failures} check(s) failed" if failures else "\nall checks passed")
sys.exit(1 if failures else 0)
