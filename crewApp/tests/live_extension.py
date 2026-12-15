"""Live check: the real Flow extension, in real browsers, pairs with Flow and obeys AI tools.

Runs the bridge on 127.0.0.1:32146 (the port the extension's CSP allows; stop
anything else on it first), opens headless Edge, Brave and Chrome with the
bundled extension loaded and headless Firefox with it installed over BiDi, all
on throwaway profiles. Pair requests are approved the way the Flow page would.
Then for each browser: observe, type, click, read back, and a recording whose
HAR comes from the extension. Run: python tests/live_extension.py
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import types
from pathlib import Path

SCRATCH = Path(tempfile.mkdtemp(prefix="flow-live-ext-"))
os.environ["LOCALAPPDATA"] = str(SCRATCH / "appdata")  # keep the owner's Flow data untouched

ROOT = Path(__file__).resolve().parent.parent
registry = types.ModuleType("codex_crew.apps.route_registry")
registry.AppRoute = object
for name, module in (("codex_crew", types.ModuleType("codex_crew")),
                     ("codex_crew.apps", types.ModuleType("codex_crew.apps")),
                     ("codex_crew.apps.route_registry", registry)):
    sys.modules.setdefault(name, module)
sys.path.insert(0, str(ROOT))

from aiohttp import web  # noqa: E402

from backend import agent_ops, browser_capture, engine, ext_bridge  # noqa: E402

failures = 0


def check(name, condition, detail=""):
    global failures
    print(f"  {'ok  ' if condition else 'FAIL'} {name}" + ("" if condition or not detail else f" - {detail}"))
    failures += 0 if condition else 1


PAGE = """<!doctype html><title>Flow live ext</title>
<h1 id="h">waiting</h1>
<input id="name" aria-label="Your name" placeholder="name">
<button id="go" onclick="document.getElementById('h').textContent='hello ' + document.getElementById('name').value">Say hello</button>
<script>setInterval(() => fetch('/api/ping?token=sekrit'), 500);</script>"""


async def page(request):
    return web.Response(text=PAGE, content_type="text/html")


async def ping(request):
    return web.json_response({"ok": True})


def serve() -> int:
    ready, holder = threading.Event(), {}

    def run():
        loop = asyncio.new_event_loop()
        app = web.Application()
        app.add_routes([web.get("/", page), web.get("/api/ping", ping)])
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


HIDDEN = subprocess.CREATE_NO_WINDOW
site = f"http://127.0.0.1:{serve()}/"
FF_ADDON_ID = "{D18F5910-ECC8-4C3C-9ECB-7D8F2A578CA9}"
FF_UUID = "5f1c0a1e-2b3d-4c5e-8f70-9a1b2c3d4e5f"
ENABLE_JS = "{api}.storage.local.set({{crewControlAllowed: true}}).then(() => 'on')"


async def allow_crew_chromium(kind: str, runtime_id: str) -> str:
    """What ticking 'Allow Crew full control' does: set the setting inside the extension itself."""
    import aiohttp
    port = int((SCRATCH / kind / "DevToolsActivePort").read_text().split()[0])
    async with aiohttp.ClientSession() as http:
        async with http.get(f"http://127.0.0.1:{port}/json/list") as resp:
            targets = await resp.json(content_type=None)
        worker = next(t for t in targets if t["type"] == "service_worker"
                      and t["url"].startswith(f"chrome-extension://{runtime_id}/"))
        async with http.ws_connect(worker["webSocketDebuggerUrl"], max_msg_size=0) as ws:
            await ws.send_json({"id": 1, "method": "Runtime.evaluate", "params": {
                "expression": ENABLE_JS.format(api="chrome"), "awaitPromise": True, "returnByValue": True}})
            while True:
                msg = await ws.receive_json()
                if msg.get("id") == 1:
                    return str(((msg.get("result") or {}).get("result") or {}).get("value"))


async def allow_crew_firefox(port: int) -> str:
    """Firefox refuses BiDi navigation to moz-extension:// pages, so the test cannot tick the popup
    switch. It reinstalls a test-only copy whose ONLY change is crewControlAllowed defaulting to true;
    the switch's save path is the generic popup code the Chromium checks already exercise."""
    import aiohttp
    consented = SCRATCH / "ff-ext-consented"
    shutil.copytree(browser_capture.EXTENSIONS_DIR / "firefox", consented)
    bg = consented / "background-firefox.js"
    text = bg.read_text(encoding="utf-8")
    bg.write_text(text.replace("crewControlAllowed: false", "crewControlAllowed: true", 1), encoding="utf-8")
    async with aiohttp.ClientSession() as http:
        async with http.ws_connect(f"ws://127.0.0.1:{port}/session", max_msg_size=0) as ws:
            ids = iter(range(1, 100))

            async def call(method, params):
                i = next(ids)
                await ws.send_json({"id": i, "method": method, "params": params})
                while True:
                    msg = await asyncio.wait_for(ws.receive_json(), 20)
                    if msg.get("id") == i:
                        if msg.get("type") == "error":
                            raise RuntimeError(f"{method}: {msg.get('message')}")
                        return msg.get("result") or {}
            await call("session.new", {"capabilities": {}})
            try:
                await call("webExtension.uninstall", {"extension": FF_ADDON_ID})
                await call("webExtension.install", {"extensionData": {"type": "path", "path": str(consented)}})
                return "on"
            finally:
                await call("session.end", {})
eng = engine.FlowEngine()
eng.port_source = lambda: set()  # extension-only HAR in this test
eng._take_screenshot = lambda dest: False
bridge = ext_bridge.ExtensionBridge(eng, eng.primary_dir, agent_ops=agent_ops.make_ops(eng))
eng.bridge = bridge
bridge.start()
if not bridge.running:
    print(f"  FAIL bridge could not start: {bridge.error}")
    sys.exit(1)

stop_approver = threading.Event()


def approver():
    while not stop_approver.is_set():
        for p in bridge.status()["pending"]:
            bridge.approve(p["nonce"], True)
        time.sleep(0.2)


threading.Thread(target=approver, daemon=True).start()
installed = browser_capture.installed_browsers()
chromium = [k for k in ("edge", "brave", "chrome") if k in installed]
for kind in chromium:
    subprocess.Popen([installed[kind], "--headless=new", f"--user-data-dir={SCRATCH / kind}", "--no-first-run",
                      "--no-default-browser-check", "--disable-gpu", "--remote-debugging-port=0",
                      f"--load-extension={browser_capture.EXTENSIONS_DIR / 'chromium'}",
                      "--disable-features=DisableLoadExtensionCommandLineSwitch", site],
                     creationflags=HIDDEN, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
ff_note = ""
if "firefox" in installed:
    (SCRATCH / "ff").mkdir()
    # Pin the add-on's internal UUID so the test knows its popup address (moz-extension://<uuid>/popup.html).
    (SCRATCH / "ff" / "user.js").write_text(
        'user_pref("extensions.webextensions.uuids", "{\\"%s\\":\\"%s\\"}");\n' % (FF_ADDON_ID, FF_UUID),
        encoding="utf-8")
    ff_port = browser_capture._free_port()
    subprocess.Popen([installed["firefox"], "-headless", "-no-remote", "-profile", str(SCRATCH / "ff"),
                      "--remote-debugging-port", str(ff_port), site],
                     creationflags=HIDDEN, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ff_note = asyncio.run(browser_capture.install_firefox_extension(ff_port, browser_capture.EXTENSIONS_DIR / "firefox"))
        check("Firefox: extension installed over WebDriver BiDi", bool(ff_note), ff_note)
    except Exception as error:
        check("Firefox: extension installed over WebDriver BiDi", False, f"{type(error).__name__}: {error}")

try:
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        connected = [c for c in bridge.status()["clients"] if c["connected"]]
        if len({c["browser"] for c in connected}) >= len(chromium) + ("firefox" in installed):
            break
        time.sleep(0.5)
    connected = [c for c in bridge.status()["clients"] if c["connected"]]
    print(f"  info connected: {[(c['browser'], c['client_id'][:8]) for c in connected]}")
    print(f"  info all clients: {[(c['browser'], c['name'], c['connected']) for c in bridge.status()['clients']]}")
    for kind in chromium + (["firefox"] if "firefox" in installed else []):
        label = {"edge": "edge", "brave": "brave", "chrome": "chrome", "firefox": "firefox"}[kind]
        client = next((c for c in connected if c["browser"] == label), None)
        if kind == "chrome" and client is None:
            # Branded Chrome 137+ ignores --load-extension entirely (still true on 155), so a launched
            # Chrome cannot carry the extension; the owner loads it once via chrome://extensions.
            print("  skip chrome: Chrome refuses command-line extensions; use Load unpacked in your own Chrome")
            continue
        check(f"{kind}: real extension paired and connected", client is not None)
        if client is None:
            continue
        cid = client["client_id"]
        refused = bridge.run_tool("observe", {}, cid)
        check(f"{kind}: AI control refused until the owner allows it", not refused["ok"]
              and "Crew control is off" in json.dumps(refused.get("error")), json.dumps(refused)[:300])
        runtime_id = bridge.state["clients"][cid].get("runtime_id", "")
        allowed = asyncio.run(allow_crew_firefox(ff_port) if kind == "firefox" else allow_crew_chromium(kind, runtime_id))
        check(f"{kind}: owner switch 'Allow Crew full control' turned on", allowed == "on", allowed)
        if kind == "firefox":
            # The reinstalled add-on starts with empty storage, so it pairs again as a new client.
            old = cid
            end = time.monotonic() + 40
            while time.monotonic() < end:
                fresh = [c for c in bridge.status()["clients"]
                         if c["browser"] == "firefox" and c["connected"] and c["client_id"] != old]
                if fresh:
                    cid = fresh[0]["client_id"]
                    break
                time.sleep(0.5)
            check("firefox: reinstalled add-on paired again", cid != old)
        obs = bridge.run_tool("observe", {}, cid)
        page_obs = (obs.get("result") or {}).get("result") or {}
        check(f"{kind}: observe reads the page", obs["ok"] and page_obs.get("title") == "Flow live ext", json.dumps(obs)[:300])
        controls = page_obs.get("interactive") or []
        box = next((c for c in controls if c.get("tag") == "input" or "name" in json.dumps(c).lower()), None)
        button = next((c for c in controls if "Say hello" in json.dumps(c)), None)
        if not (box and button):
            check(f"{kind}: observe lists the input and button with refs", False, json.dumps(controls)[:400])
            continue
        typed = bridge.run_tool("type", {"ref": box["ref"], "text": "Crew"}, cid)
        check(f"{kind}: type into the input", typed["ok"], json.dumps(typed)[:300])
        obs2 = (bridge.run_tool("observe", {}, cid).get("result") or {}).get("result") or {}
        button = next((c for c in obs2.get("interactive") or [] if "Say hello" in json.dumps(c)), button)
        clicked = bridge.run_tool("click", {"ref": button["ref"]}, cid)
        check(f"{kind}: click the button", clicked["ok"], json.dumps(clicked)[:300])
        after = (bridge.run_tool("observe", {}, cid).get("result") or {}).get("result") or {}
        check(f"{kind}: page shows the result of AI typing and clicking", "hello Crew" in after.get("page_text", ""),
              after.get("page_text", "")[:200])

    if connected:
        started = eng.start_session(name="Live extension HAR", fidelity=9)
        time.sleep(6)
        stopped = eng.stop_session()
        entries = []
        har_file = eng.find_session_dir(started["id"]) / "network.har"
        if har_file.exists():
            entries = json.loads(har_file.read_text(encoding="utf-8"))["log"]["entries"]
        by_browser = {}
        for e in entries:
            by_browser.setdefault(e.get("_browser"), []).append(e)
        print(f"  info recording HAR: {stopped.get('har_entries')} entries by browser "
              f"{ {k: len(v) for k, v in by_browser.items()} }")
        # Chromium extensions join a Flow recording on their own. The Firefox build only records from its
        # popup; Flow covers that Firefox over BiDi instead (switched off here via port_source).
        chromium_live = [c["browser"] for c in connected if c["browser"] != "firefox"]
        for name in chromium_live:
            check(f"{name}: recording got HAR from its extension", len(by_browser.get(name, [])) > 0,
                  json.dumps(stopped)[:300])
        check("extension HAR keeps the token query redacted", all("sekrit" not in e["request"]["url"] for e in entries))
finally:
    stop_approver.set()
    bridge.stop()
    for _ in range(2):  # second pass catches children spawned during the first
        subprocess.run(["powershell.exe", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='firefox.exe' OR Name='brave.exe' OR Name='chrome.exe'\" "
                        f"| Where-Object {{ $_.CommandLine -like '*{SCRATCH.name}*' }} "
                        "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
                       capture_output=True, creationflags=HIDDEN)
        time.sleep(1)
    time.sleep(1)
    shutil.rmtree(SCRATCH, ignore_errors=True)

print(f"\n{failures} check(s) failed" if failures else "\nall checks passed")
sys.exit(1 if failures else 0)
