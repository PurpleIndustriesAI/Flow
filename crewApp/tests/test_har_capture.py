"""HAR capture from attached browsers, end to end over real WebSockets.

Fake Chromium (CDP) and fake Firefox (WebDriver BiDi) servers speak the wire
protocol, and the real FlowEngine records them. Covers redirects, POST bodies,
response bodies with redaction, failed and in-flight requests, a browser that
opens mid-recording, navigation and attach events, and honest empty captures.
Run: python tests/test_har_capture.py
"""

from __future__ import annotations

import asyncio
import json
import socket
import sys
import tempfile
import threading
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
registry = types.ModuleType("codex_crew.apps.route_registry")
registry.AppRoute = type("AppRoute", (), {"__init__": lambda s, method, path, handler=None: None})
for name, module in (
    ("codex_crew", types.ModuleType("codex_crew")),
    ("codex_crew.apps", types.ModuleType("codex_crew.apps")),
    ("codex_crew.apps.route_registry", registry),
):
    sys.modules.setdefault(name, module)
sys.path.insert(0, str(ROOT))

from aiohttp import web  # noqa: E402

from backend import browser_capture, engine, har  # noqa: E402

failures = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global failures
    if condition:
        print(f"  ok   {name}")
    else:
        failures += 1
        print(f"  FAIL {name}" + (f" - {detail}" if detail else ""))


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ── Fake browsers ─────────────────────────────────────────────────────────

def cdp_script(sid: str) -> list[dict]:
    """Network events a real Chromium page emits for a short browse."""
    def ev(method, **params):
        return {"method": method, "sessionId": sid, "params": params}
    hdr = {"Content-Type": "application/json", "Authorization": "Bearer live-secret"}
    timing = {"requestTime": 1.0, "dnsStart": 0.5, "dnsEnd": 2.5, "connectStart": 2.5, "connectEnd": 10.0,
              "sslStart": 4.0, "sslEnd": 10.0, "sendStart": 10.5, "sendEnd": 11.0, "receiveHeadersEnd": 40.0}
    return [
        ev("Network.requestWillBeSent", requestId="1", wallTime=1_790_000_000.0, timestamp=100.0, type="Document",
           request={"url": "http://shop.test/start", "method": "GET", "headers": {}}),
        ev("Network.requestWillBeSent", requestId="1", wallTime=1_790_000_000.05, timestamp=100.05, type="Document",
           request={"url": "http://shop.test/home?session=abc123", "method": "GET", "headers": {}},
           redirectResponse={"status": 302, "statusText": "Found", "headers": {"Location": "/home"},
                             "mimeType": "", "protocol": "http/1.1"}),
        ev("Network.responseReceived", requestId="1", timestamp=100.09, type="Document",
           response={"status": 200, "statusText": "OK", "headers": {"Set-Cookie": "sid=xyz"},
                     "mimeType": "text/html", "protocol": "h2", "timing": timing, "encodedDataLength": 300}),
        ev("Network.loadingFinished", requestId="1", timestamp=100.12, encodedDataLength=5120),
        ev("Network.requestWillBeSentExtraInfo", requestId="2", headers={"Cookie": "sid=xyz", "Content-Type": "application/json"}),
        ev("Network.requestWillBeSent", requestId="2", wallTime=1_790_000_001.0, timestamp=101.0, type="Fetch",
           request={"url": "http://shop.test/api/login", "method": "POST", "headers": hdr,
                    "postData": json.dumps({"user": "ann", "password": "hunter2"})}),
        ev("Network.responseReceived", requestId="2", timestamp=101.05, type="Fetch",
           response={"status": 200, "statusText": "OK", "headers": {"Content-Type": "application/json"},
                     "mimeType": "application/json", "protocol": "http/1.1", "encodedDataLength": 80}),
        ev("Network.loadingFinished", requestId="2", timestamp=101.06, encodedDataLength=180),
        ev("Network.requestWillBeSent", requestId="3", wallTime=1_790_000_002.0, timestamp=102.0, type="Image",
           request={"url": "http://cdn.test/missing.png", "method": "GET", "headers": {}}),
        ev("Network.loadingFailed", requestId="3", timestamp=102.2, errorText="net::ERR_NAME_NOT_RESOLVED"),
        ev("Network.requestWillBeSent", requestId="4", wallTime=1_790_000_003.0, timestamp=103.0, type="EventSource",
           request={"url": "http://shop.test/stream", "method": "GET", "headers": {}}),
        ev("Network.responseReceived", requestId="4", timestamp=103.1, type="EventSource",
           response={"status": 200, "statusText": "OK", "headers": {}, "mimeType": "text/event-stream"}),
    ]


async def cdp_ws(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    async for msg in ws:
        data = json.loads(msg.data)
        method, sid = data["method"], data.get("sessionId")
        result: dict = {}
        if method == "Target.getTargets":
            result = {"targetInfos": [{"targetId": "T1", "type": "page", "url": "about:blank"},
                                      {"targetId": "B1", "type": "browser"}]}
        elif method == "Network.getResponseBody":
            result = {"body": json.dumps({"ok": True, "access_token": "tok-999", "name": "ann"}),
                      "base64Encoded": False} if data["params"]["requestId"] == "2" else {"body": "<html>", "base64Encoded": False}
        reply = {"id": data["id"], "result": result}
        if sid:
            reply["sessionId"] = sid
        await ws.send_str(json.dumps(reply))
        if method == "Target.attachToTarget":
            await ws.send_str(json.dumps({"method": "Target.attachedToTarget", "params": {
                "sessionId": "S1", "targetInfo": {"targetId": "T1", "type": "page"}, "waitingForDebugger": False}}))
        elif method == "Network.enable" and sid == "S1":
            for event in cdp_script("S1"):
                await ws.send_str(json.dumps(event))
    return ws


async def cdp_version(request: web.Request) -> web.Response:
    port = request.url.port
    return web.json_response({"Browser": "FakeChrome/140.0",
                              "webSocketDebuggerUrl": f"ws://127.0.0.1:{port}/devtools/browser/abc"})


BIDI_STATE = {"ended": False}


async def bidi_ws(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    async for msg in ws:
        data = json.loads(msg.data)
        method = data["method"]
        result: dict = {}
        if method == "session.new":
            result = {"sessionId": "bidi-1", "capabilities": {"browserName": "firefox", "browserVersion": "145.0"}}
        if method == "session.end":
            BIDI_STATE["ended"] = True
        await ws.send_str(json.dumps({"type": "success", "id": data["id"], "result": result}))
        if method == "session.subscribe":
            t0 = 1_790_000_010_000
            req = {"request": "r1", "url": "https://maps.test/search?q=coffee&api_key=K", "method": "GET",
                   "headers": [{"name": "Accept", "value": {"type": "string", "value": "text/html"}},
                               {"name": "Authorization", "value": {"type": "string", "value": "Basic zzz"}}],
                   "timings": {"timeOrigin": 0, "fetchStart": 10, "dnsStart": 12, "dnsEnd": 15, "connectStart": 15,
                               "tlsStart": 18, "connectEnd": 30, "requestStart": 31, "responseStart": 80, "responseEnd": 95}}
            events = [
                ("network.beforeRequestSent", {"context": "c1", "navigation": "n1", "redirectCount": 0,
                                               "request": req, "timestamp": t0}),
                ("network.responseCompleted", {"context": "c1", "redirectCount": 0, "request": req, "timestamp": t0 + 95,
                                               "response": {"url": req["url"], "protocol": "h2", "status": 200,
                                                            "statusText": "OK", "mimeType": "text/html",
                                                            "bytesReceived": 4096, "headers": []}}),
                ("network.beforeRequestSent", {"context": "c1", "redirectCount": 0, "timestamp": t0 + 200,
                                               "request": {"request": "r2", "url": "https://ads.test/px", "method": "GET", "headers": []}}),
                ("network.fetchError", {"context": "c1", "redirectCount": 0, "timestamp": t0 + 210,
                                        "request": {"request": "r2", "url": "https://ads.test/px", "method": "GET", "headers": []},
                                        "errorText": "NS_ERROR_CONNECTION_REFUSED"}),
            ]
            for name, params in events:
                await ws.send_str(json.dumps({"type": "event", "method": name, "params": params}))
    return ws


class FakeBrowser:
    def __init__(self, routes, port=None):
        self.port = port or free_port()
        self.routes = routes
        self.loop = asyncio.new_event_loop()
        self.runner: web.AppRunner | None = None
        self.ready = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()
        self.ready.wait(5)

    def _run(self):
        asyncio.set_event_loop(self.loop)
        app = web.Application()
        app.add_routes(self.routes)
        self.runner = web.AppRunner(app)
        self.loop.run_until_complete(self.runner.setup())
        self.loop.run_until_complete(web.TCPSite(self.runner, "127.0.0.1", self.port).start())
        self.ready.set()
        self.loop.run_forever()

    def close(self):
        fut = asyncio.run_coroutine_threadsafe(self.runner.cleanup(), self.loop)
        fut.result(5)
        self.loop.call_soon_threadsafe(self.loop.stop)


def wait_for(predicate, timeout=10.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.1)
    return False


# ── 1. Pure helpers ───────────────────────────────────────────────────────
timings, total = browser_capture.cdp_timings(
    {"dnsStart": 1, "dnsEnd": 3, "connectStart": 3, "connectEnd": 9, "sslStart": 5, "sslEnd": 9,
     "sendStart": 9.5, "sendEnd": 10, "receiveHeadersEnd": 30}, 50.0)
summed = sum(max(0, timings[k]) for k in ("blocked", "dns", "connect", "send", "wait", "receive"))
check("CDP timings obey the HAR sum rule", abs(summed - total) < 0.01, f"{timings} total={total}")
check("CDP timings keep dns/connect/ssl", timings["dns"] == 2 and timings["connect"] == 6 and timings["ssl"] == 4, str(timings))
check("CDP wait is send end to headers", timings["wait"] == 20, str(timings))
check("missing timing becomes all wait", browser_capture.cdp_timings(None, 12.0)[0]["wait"] == 12.0)

check("JSON body keys are redacted", '"password": "[REDACTED]"' in har.redact_body('{"user":"a","password":"p"}', "application/json"))
check("nested JSON body keys are redacted", "zq9" not in har.redact_body('{"a":[{"refresh_token":"zq9"}]}', ""))
check("form body fields are redacted", "pwd=%5BREDACTED%5D" in har.redact_body("u=a&pwd=x", "application/x-www-form-urlencoded"))
check("CF-11 keeps bodies raw", har.redact_body('{"password":"p"}', "application/json", redact=False) == '{"password":"p"}')
check("binary BiDi header values are masked", browser_capture._bidi_headers([{"name": "x", "value": {"type": "base64", "value": "AA=="}}])[0]["value"] == "[binary]")

with tempfile.TemporaryDirectory() as tmp:
    a, b = Path(tmp, "a"), Path(tmp, "b")
    a.mkdir()
    b.mkdir()
    (a / "DevToolsActivePort").write_text("9333\n/devtools/browser/x\n")
    (b / "DevToolsActivePort").write_text("garbage\n")
    check("DevToolsActivePort ports are read, junk is ignored", browser_capture.devtools_active_ports([a, b]) == {9333})

    empty = har.HarCaptureSession(Path(tmp, "s"))
    empty.start()
    check("an empty capture writes no network.har", empty.stop() == 0 and not (Path(tmp, "s") / "network.har").exists())

listeners = browser_capture.browser_listen_ports()
check("listener scan runs and returns a mapping", isinstance(listeners, dict), type(listeners).__name__)
check("installed browser lookup returns paths", all(Path(p).is_file() for p in browser_capture.installed_browsers().values()))

# ── 2. End to end through FlowEngine ──────────────────────────────────────
browser_capture.PROBE_INTERVAL = 0.3
chrome = FakeBrowser([web.get("/json/version", cdp_version), web.get("/devtools/browser/abc", cdp_ws)])
firefox_port = free_port()  # Firefox "opens" mid-recording on this port
ports = {chrome.port, firefox_port}

eng = engine.FlowEngine()
eng.port_source = lambda: set(ports)
eng._take_screenshot = lambda dest: False  # keep the test off the real screen
started = eng.start_session(name="HAR capture test", fidelity=10)
check("recording starts", started.get("ok") is True, str(started))
session_dir = Path(started["dir"])

check("CDP browser attaches and its requests arrive",
      wait_for(lambda: eng.get_status().get("har_entries", 0) >= 4), str(eng.get_status().get("har")))
time.sleep(1.0)  # let a redundant attach show up if there were one
firefox = FakeBrowser([web.get("/session", bidi_ws)], firefox_port)
check("browser opened mid-recording joins the same HAR",
      wait_for(lambda: eng.get_status().get("har_entries", 0) >= 6, 15), str(eng.get_status().get("har")))
live = eng.get_status()["har"]
check("status lists both attached browsers", live["attached"] == 2, json.dumps(live))
stopped = eng.stop_session()
chrome.close()

check("stop reports the HAR entry count", stopped.get("har_entries") == 7, str(stopped))
check("stop names both browsers", any("FakeChrome" in b for b in stopped["har_browsers"]) and any("Firefox" in b for b in stopped["har_browsers"]), str(stopped))
check("BiDi session is ended on stop", wait_for(lambda: BIDI_STATE["ended"], 3))

archive = json.loads((session_dir / "network.har").read_text(encoding="utf-8"))
entries = archive["log"]["entries"]
by_url = {e["request"]["url"]: e for e in entries}
check("network.har is HAR 1.2 with 7 entries", archive["log"]["version"] == "1.2" and len(entries) == 7, str(len(entries)))
check("entries are sorted by start time", [e["startedDateTime"] for e in entries] == sorted(e["startedDateTime"] for e in entries))

redirect = by_url.get("http://shop.test/start")
check("redirect hop recorded as 302 with redirectURL", redirect is not None and redirect["response"]["status"] == 302
      and redirect["response"]["redirectURL"].startswith("http://shop.test/home"), str(redirect and redirect["response"]))
home = next((e for e in entries if e["request"]["url"].startswith("http://shop.test/home")), None)
check("redirect target keeps its session query redacted", home is not None and "abc123" not in home["request"]["url"], home and home["request"]["url"])
check("h2 protocol becomes HTTP/2", home is not None and home["response"]["httpVersion"] == "HTTP/2")
check("Set-Cookie response header is redacted", home is not None and all(h["value"] == har.REDACTED for h in home["response"]["headers"] if h["name"] == "Set-Cookie"))
check("real CDP timings land in the entry", home is not None and home["timings"]["dns"] == 2.0 and home["timings"]["ssl"] == 6.0, str(home and home["timings"]))
check("entry time equals its timings sum", all(abs(e["time"] - sum(max(0, e["timings"][k]) for k in ("blocked", "dns", "connect", "send", "wait", "receive"))) < 0.01 for e in entries))

login = by_url.get("http://shop.test/api/login")
check("POST entry captured", login is not None and login["request"]["method"] == "POST")
check("extra-info Cookie header replaced and redacted", login is not None and any(h["name"] == "Cookie" and h["value"] == har.REDACTED for h in login["request"]["headers"]))
check("CF-10 keeps the POST body with the password redacted", login is not None and "hunter2" not in json.dumps(login)
      and '"user": "ann"' in login["request"]["postData"]["text"], str(login and login["request"].get("postData")))
check("CF-10 response body captured with token redacted", login is not None and "tok-999" not in login["response"]["content"].get("text", "x")
      and "ann" in login["response"]["content"].get("text", ""), str(login and login["response"]["content"]))
failed = by_url.get("http://cdn.test/missing.png")
check("failed request kept with status 0 and its error", failed is not None and failed["response"]["status"] == 0
      and failed["_error"] == "net::ERR_NAME_NOT_RESOLVED")
stream = by_url.get("http://shop.test/stream")
check("in-flight request is finalized and labelled at stop", stream is not None and stream["response"]["status"] == 200 and stream.get("_incomplete"))

maps = next((e for e in entries if e["request"]["url"].startswith("https://maps.test/")), None)
check("Firefox BiDi request captured", maps is not None and maps["_transport"] == "bidi" and maps["response"]["status"] == 200)
check("BiDi api_key query and Authorization redacted", maps is not None and "api_key=%5BREDACTED%5D" in maps["request"]["url"]
      and any(h["name"] == "Authorization" and h["value"] == har.REDACTED for h in maps["request"]["headers"]))
check("BiDi timings derived (dns 3, wait 49)", maps is not None and maps["timings"]["dns"] == 3 and maps["timings"]["wait"] == 49, str(maps and maps["timings"]))
check("BiDi fetch error kept", any(e["request"]["url"] == "https://ads.test/px" and e.get("_error") == "NS_ERROR_CONNECTION_REFUSED" for e in entries))

jsonl = [json.loads(l) for l in (session_dir / "har-entries.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
check("har-entries.jsonl streamed every entry", len(jsonl) == 7, str(len(jsonl)))
events = [json.loads(l) for l in (session_dir / "events.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
kinds = [e["kind"] for e in events]
check("browser.attached events written for both browsers", kinds.count("browser.attached") == 2, str(kinds))
check("browser.navigate events written", kinds.count("browser.navigate") >= 2, str(kinds))
check("browser.detached events written", kinds.count("browser.detached") == 2, str(kinds))
check("session.stopped is the last event", kinds[-1] == "session.stopped", str(kinds[-3:]))
report = json.loads((session_dir / "har-capture.json").read_text(encoding="utf-8"))
check("har-capture.json records browsers and count", report["entries"] == 7 and len(report["browsers"]) == 2)
manifest = json.loads((session_dir / "session.json").read_text(encoding="utf-8"))
check("manifest records har_entries", manifest.get("har_entries") == 7)
listed = next((f for f in eng.list_flows() if f["id"] == started["id"]), {})
check("flow list shows has_har", listed.get("has_har") is True)
eng.delete_flow(started["id"])

# ── 3. Nothing to attach: honest result ───────────────────────────────────
eng2 = engine.FlowEngine()
eng2.port_source = lambda: {free_port()}
eng2._take_screenshot = lambda dest: False
s2 = eng2.start_session(name="No browser", fidelity=9)
time.sleep(0.8)
check("no browser: status carries advice", "remote-debugging-port" in eng2.get_status()["har"]["advice"])
r2 = eng2.stop_session()
check("no browser: 0 entries, advice returned, no network.har",
      r2["har_entries"] == 0 and r2["har_advice"] and not (Path(s2["dir"]) / "network.har").exists(), str(r2))
eng2.delete_flow(s2["id"])

print(f"\n{failures} check(s) failed" if failures else "\nall checks passed")
sys.exit(1 if failures else 0)
