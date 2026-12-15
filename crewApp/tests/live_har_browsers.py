"""Live check: Flow records HAR from real browsers it has to discover by itself.

Starts a local test site, starts a Flow recording with REAL discovery, then
opens headless Edge (CDP) and headless Firefox (WebDriver BiDi) on random debug
ports and throwaway profiles. Flow must find both through the listener scan,
capture their traffic, and catch a tab opened mid-recording from its first
request. Run: python tests/live_har_browsers.py   (needs Edge and/or Firefox)
"""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import types
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
registry = types.ModuleType("codex_crew.apps.route_registry")
registry.AppRoute = object
for name, module in (("codex_crew", types.ModuleType("codex_crew")),
                     ("codex_crew.apps", types.ModuleType("codex_crew.apps")),
                     ("codex_crew.apps.route_registry", registry)):
    sys.modules.setdefault(name, module)
sys.path.insert(0, str(ROOT))

from aiohttp import web  # noqa: E402

from backend import browser_capture, engine  # noqa: E402

failures = 0


def check(name, condition, detail=""):
    global failures
    print(f"  {'ok  ' if condition else 'FAIL'} {name}" + ("" if condition or not detail else f" - {detail}"))
    failures += 0 if condition else 1


PAGE = """<!doctype html><title>Flow live HAR</title><h1>live</h1><script>
let n = 0;
setInterval(() => {
  n += 1;
  fetch('/api/ping?n=' + n + '&token=sekrit');
  fetch('/api/login', {method: 'POST', headers: {'Content-Type': 'application/json'},
                       body: JSON.stringify({user: 'ann', password: 'hunter2'})});
}, 400);
</script>"""


async def page(request):
    return web.Response(text=PAGE, content_type="text/html")


async def api(request):
    return web.json_response({"ok": True, "session_token": "srv-secret", "path": request.path})


async def first(request):
    return web.Response(text="<!doctype html><title>first</title>first", content_type="text/html")


def serve() -> int:
    ready, holder = threading.Event(), {}

    def run():
        loop = asyncio.new_event_loop()
        app = web.Application()
        app.add_routes([web.get("/", page), web.get("/api/ping", api), web.post("/api/login", api),
                        web.get("/first-request", first)])
        runner = web.AppRunner(app)
        loop.run_until_complete(runner.setup())
        site = web.TCPSite(runner, "127.0.0.1", 0)
        loop.run_until_complete(site.start())
        holder["port"] = site._server.sockets[0].getsockname()[1]
        ready.set()
        loop.run_forever()

    threading.Thread(target=run, daemon=True).start()
    ready.wait(5)
    return holder["port"]


def wait_for(pred, timeout):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.25)
    return False


HIDDEN = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
site_port = serve()
site = f"http://127.0.0.1:{site_port}/"
installed = browser_capture.installed_browsers()
scratch = Path(tempfile.mkdtemp(prefix="flow-live-har-"))
procs: list[subprocess.Popen] = []

eng = engine.FlowEngine()
eng._take_screenshot = lambda dest: False  # real discovery, but keep off the screen
started = eng.start_session(name="Live HAR browsers", fidelity=10)
session_dir = Path(started["dir"])
try:
    if "edge" in installed:
        procs.append(subprocess.Popen([installed["edge"], "--headless=new", "--remote-debugging-port=0",
                                       f"--user-data-dir={scratch / 'edge'}", "--no-first-run",
                                       "--disable-gpu", site], creationflags=HIDDEN,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    if "firefox" in installed:
        (scratch / "ff").mkdir()
        procs.append(subprocess.Popen([installed["firefox"], "-headless", "-no-remote", "-profile", str(scratch / "ff"),
                                       "--remote-debugging-port", "0", site], creationflags=HIDDEN,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    def ours_attached() -> bool:
        # Other Crew chats may run their own debuggable browsers; Flow attaches to those too,
        # so wait for THESE two specifically: our Edge's port and any BiDi (Firefox) session.
        browsers = (eng.get_status().get("har") or {}).get("browsers", [])
        live = {(b["protocol"], b["port"]) for b in browsers if b["state"] == "attached"}
        edge_ok = "edge" not in installed or edge_port_file().exists() and ("cdp", edge_port()) in live
        ff_ok = "firefox" not in installed or any(p == "bidi" for p, _ in live)
        return edge_ok and ff_ok

    def edge_port_file() -> Path:
        return scratch / "edge" / "DevToolsActivePort"

    def edge_port() -> int:
        return int(edge_port_file().read_text().split()[0])

    attached = wait_for(ours_attached, 60)
    snap = eng.get_status().get("har") or {}
    check(f"Flow discovered and attached to the {len(procs)} test browser(s) on random ports", attached,
          f"attached={[(b['protocol'], b['port']) for b in snap.get('browsers', [])]} "
          f"probe_errors={snap.get('probe_errors')} firefox_listeners="
          f"{[p for p, n in browser_capture.browser_listen_ports().items() if 'firefox' in n]}")

    edge_port_value = edge_port() if edge_port_file().exists() else None
    edge_port = edge_port_value  # noqa: F811 - the int from here on
    if edge_port:
        # A brand-new tab, the case auto-attach exists for: its very first request must be captured.
        req = urllib.request.Request(f"http://127.0.0.1:{edge_port}/json/new?{site}first-request", method="PUT")
        urllib.request.urlopen(req, timeout=5).read()
    time.sleep(6)
finally:
    result = eng.stop_session()
    # Kill by our unique profile path: Edge's launcher can exit early, leaving children taskkill /T misses.
    for _ in range(2):  # second pass catches children spawned during the first
        subprocess.run(["powershell.exe", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='firefox.exe'\" "
                        f"| Where-Object {{ $_.CommandLine -like '*{scratch.name}*' }} "
                        "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
                       capture_output=True, creationflags=HIDDEN)
        time.sleep(1)

entries = json.loads((session_dir / "network.har").read_text(encoding="utf-8"))["log"]["entries"] \
    if (session_dir / "network.har").exists() else []
mine = [e for e in entries if f"127.0.0.1:{site_port}" in e["request"]["url"]]
by_transport = {t: [e for e in mine if e.get("_transport") == t] for t in ("cdp", "bidi")}
print(f"  info stop result: {json.dumps(result)}")
print(f"  info captured {len(mine)} test-site requests: cdp={len(by_transport['cdp'])} bidi={len(by_transport['bidi'])}")

if "edge" in installed:
    cdp = by_transport["cdp"]
    check("Edge: page and API requests captured over CDP", len(cdp) >= 5, str(len(cdp)))
    check("Edge: new tab's first request captured", any(e["request"]["url"].endswith("/first-request") for e in cdp))
    check("Edge: token query redacted", all("sekrit" not in e["request"]["url"] for e in cdp))
    logins = [e for e in cdp if e["request"]["url"].endswith("/api/login")]
    check("Edge: CF-10 POST body kept, password redacted",
          bool(logins) and all("hunter2" not in json.dumps(e) for e in logins) and "ann" in logins[0]["request"].get("postData", {}).get("text", ""))
    check("Edge: CF-10 response body kept, token redacted",
          bool(logins) and any('"ok": true' in e["response"]["content"].get("text", "") for e in logins)
          and all("srv-secret" not in json.dumps(e) for e in logins))
    check("Edge: real 200 statuses and timings", any(e["response"]["status"] == 200 and e["time"] > 0 for e in cdp))
if "firefox" in installed:
    bidi = by_transport["bidi"]
    check("Firefox: requests captured over WebDriver BiDi", len(bidi) >= 3, str(len(bidi)))
    check("Firefox: entries carry the Firefox identity", all("Firefox" in e["_browser"] for e in bidi), str({e["_browser"] for e in bidi}))
    check("Firefox: token query redacted", all("sekrit" not in e["request"]["url"] for e in bidi))
    check("Firefox: real 200 statuses", any(e["response"]["status"] == 200 for e in bidi))

kinds = [json.loads(l)["kind"] for l in (session_dir / "events.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
check("events.jsonl has browser.attached for each browser", kinds.count("browser.attached") >= len(procs), str(kinds))
check("events.jsonl has browser.navigate", "browser.navigate" in kinds, str(kinds))

eng.delete_flow(started["id"])
shutil.rmtree(scratch, ignore_errors=True)
print(f"\n{failures} check(s) failed" if failures else "\nall checks passed")
sys.exit(1 if failures else 0)
