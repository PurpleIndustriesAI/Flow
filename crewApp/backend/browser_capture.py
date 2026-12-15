"""Live HAR capture from every debuggable browser on this machine.

Port of ListeriaAWS cdp_capture.rs (LIST-196, LIST-215, LIST-219). It only
attaches, never injects: every few seconds it re-probes loopback for browser
debug endpoints, so a browser opened mid-recording joins the same network.har.
Chromium-family browsers (Chrome, Edge, Brave, Vivaldi, Opera, WebView2,
Electron) speak CDP. Firefox 129+ speaks WebDriver BiDi.
"""

from __future__ import annotations

import asyncio
import ctypes
import itertools
import json
import os
import socket
import shutil
import sys
import subprocess
import threading
import time
import urllib.parse
from ctypes import wintypes
from pathlib import Path
from typing import Any, Callable

import aiohttp

from . import har
from .platform_paths import flow_root

PROBE_INTERVAL = 3.0
RETRY_FAILED_PORT = 6.0
BODY_LIMIT = 1_000_000
CALL_TIMEOUT = 5.0

BROWSER_EXES = {
    "chrome.exe", "msedge.exe", "brave.exe", "vivaldi.exe", "opera.exe", "launcher.exe",
    "chromium.exe", "thorium.exe", "arc.exe", "msedgewebview2.exe", "electron.exe",
    "firefox.exe", "librewolf.exe", "waterfox.exe", "floorp.exe", "zen.exe",
}

NO_BROWSER_ADVICE = (
    "No debuggable browser is open. Use Launch capture browser in Flow, or start a browser with "
    "--remote-debugging-port. Chrome, Edge and Brave ignore that flag on their default profile, so "
    "they also need a separate --user-data-dir. Firefox needs only --remote-debugging-port."
)

_PROGRAM_FILES = [os.environ.get("ProgramFiles", r"C:\Program Files"),
                  os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                  os.environ.get("LOCALAPPDATA", "")]
_BROWSER_RELPATHS = {
    "chrome": r"Google\Chrome\Application\chrome.exe",
    "edge": r"Microsoft\Edge\Application\msedge.exe",
    "brave": r"BraveSoftware\Brave-Browser\Application\brave.exe",
    "vivaldi": r"Vivaldi\Application\vivaldi.exe",
    "firefox": r"Mozilla Firefox\firefox.exe",
}

# Ports of browsers Flow launched itself, so they are probed even before their files appear.
LAUNCHED_PORTS: set[int] = set()
_LAUNCHED: dict[str, tuple[subprocess.Popen, int]] = {}


def profiles_root() -> Path:
    return flow_root() / "browser-profiles"


# ── Discovery ─────────────────────────────────────────────────────────────

def _user_data_dirs() -> list[Path]:
    if sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
        dirs = [base / name for name in ("Google/Chrome", "Microsoft Edge", "BraveSoftware/Brave-Browser", "Vivaldi", "Chromium")]
    elif os.name != "nt":
        base = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        dirs = [base / name for name in ("google-chrome", "microsoft-edge", "BraveSoftware/Brave-Browser", "vivaldi", "chromium")]
    else:
        dirs = []
    if os.name != "nt":
        root = profiles_root()
        if root.is_dir():
            dirs.extend(p for p in root.iterdir() if p.is_dir())
        return dirs
    local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    roaming = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    dirs = [
        local / "Google" / "Chrome" / "User Data",
        local / "Google" / "Chrome Beta" / "User Data",
        local / "Google" / "Chrome SxS" / "User Data",
        local / "Microsoft" / "Edge" / "User Data",
        local / "BraveSoftware" / "Brave-Browser" / "User Data",
        local / "Vivaldi" / "User Data",
        local / "Chromium" / "User Data",
        roaming / "Opera Software" / "Opera Stable",
        roaming / "Opera Software" / "Opera GX Stable",
    ]
    root = profiles_root()
    if root.is_dir():
        dirs.extend(p for p in root.iterdir() if p.is_dir())
    return dirs


def devtools_active_ports(dirs: list[Path] | None = None) -> set[int]:
    """Ports named by DevToolsActivePort files (Chromium writes one per debuggable profile)."""
    ports: set[int] = set()
    for d in dirs if dirs is not None else _user_data_dirs():
        try:
            first = (d / "DevToolsActivePort").read_text(encoding="utf-8").splitlines()[0]
            ports.add(int(first.strip()))
        except (OSError, ValueError, IndexError):
            continue
    return ports


def _process_name(pid: int, cache: dict[int, str]) -> str:
    if pid in cache:
        return cache[pid]
    name = ""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.QueryFullProcessImageNameW.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if handle:
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = wintypes.DWORD(1024)
            if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                name = Path(buf.value).name.lower()
        finally:
            kernel32.CloseHandle(handle)
    cache[pid] = name
    return name


def browser_listen_ports() -> dict[int, str]:
    """Loopback TCP listeners owned by a browser process, mapped to the exe name (Windows only)."""
    if os.name != "nt":
        return {}
    try:
        iphlp = ctypes.WinDLL("iphlpapi")
        size = wintypes.DWORD(0)
        # AF_INET=2, TCP_TABLE_OWNER_PID_LISTENER=3
        iphlp.GetExtendedTcpTable(None, ctypes.byref(size), False, 2, 3, 0)
        buf = (wintypes.DWORD * (size.value // 4 + 256))()
        size = wintypes.DWORD(ctypes.sizeof(buf))
        if iphlp.GetExtendedTcpTable(ctypes.byref(buf), ctypes.byref(size), False, 2, 3, 0) != 0:
            return {}
    except OSError:
        return {}
    found: dict[int, str] = {}
    names: dict[int, str] = {}
    for i in range(buf[0]):
        base = 1 + i * 6  # MIB_TCPROW_OWNER_PID: state, laddr, lport, raddr, rport, pid
        addr, port_raw, pid = buf[base + 1], buf[base + 2], buf[base + 5]
        if addr not in (0, 0x0100007F):
            continue
        name = _process_name(pid, names)
        if name in BROWSER_EXES:
            found[socket.ntohs(port_raw & 0xFFFF)] = name
    return found


def discover_ports() -> set[int]:
    return (devtools_active_ports() | set(browser_listen_ports())
            | set(har.COMMON_DEBUG_PORTS) | LAUNCHED_PORTS)


async def probe_cdp(http: aiohttp.ClientSession, port: int) -> dict[str, Any] | None:
    try:
        async with http.get(f"http://127.0.0.1:{port}/json/version",
                            timeout=aiohttp.ClientTimeout(total=1.0)) as resp:
            if resp.status != 200:
                return None
            info = await resp.json(content_type=None)
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, OSError):
        return None
    ws_url = info.get("webSocketDebuggerUrl") if isinstance(info, dict) else None
    if not ws_url:
        return None
    return {"protocol": "cdp", "port": port, "browser": info.get("Browser") or "Chromium", "ws": ws_url}


# ── Entry assembly ────────────────────────────────────────────────────────

def _http_version(protocol: str) -> str:
    p = (protocol or "").lower()
    return {"h2": "HTTP/2", "h3": "HTTP/3", "http/2": "HTTP/2", "http/3": "HTTP/3",
            "http/1.0": "HTTP/1.0"}.get(p, "HTTP/1.1")


def _header_value(headers: Any, wanted: str) -> str:
    for h in har.redact_headers(headers, redact=False):
        if h["name"].lower() == wanted:
            return h["value"]
    return ""


def _finish_timings(parts: dict[str, float], total_ms: float) -> tuple[dict[str, float], float]:
    """Fill receive so the HAR rule holds: time == sum of the non -1 phases (ssl sits inside connect)."""
    timings = {"blocked": 0.0, "dns": -1, "connect": -1, "ssl": -1, "send": 0.0, "wait": 0.0, "receive": 0.0}
    timings.update({k: round(v, 3) for k, v in parts.items()})
    used = sum(max(0.0, timings[k]) for k in ("blocked", "dns", "connect", "send", "wait"))
    timings["receive"] = round(max(0.0, total_ms - used), 3)
    total = used + timings["receive"]
    return timings, round(total, 3)


def cdp_timings(timing: dict[str, Any] | None, total_ms: float) -> tuple[dict[str, float], float]:
    if not timing:
        return _finish_timings({"wait": max(0.0, total_ms)}, total_ms)

    def span(a: str, b: str) -> float:
        s, e = timing.get(a, -1), timing.get(b, -1)
        return e - s if s is not None and e is not None and s >= 0 and e >= 0 else -1

    first = next((timing[k] for k in ("dnsStart", "connectStart", "sendStart")
                  if (timing.get(k) or -1) >= 0), 0)
    headers_end = timing.get("receiveHeadersEnd", timing.get("receiveHeadersStart", -1)) or -1
    return _finish_timings({
        "blocked": max(0.0, first),
        "dns": span("dnsStart", "dnsEnd"),
        "connect": span("connectStart", "connectEnd"),
        "ssl": span("sslStart", "sslEnd"),
        "send": max(0.0, span("sendStart", "sendEnd")),
        "wait": max(0.0, headers_end - (timing.get("sendEnd") or 0)) if headers_end >= 0 else 0.0,
    }, total_ms)


def bidi_timings(t: dict[str, Any] | None, total_ms: float) -> tuple[dict[str, float], float]:
    if not t or not t.get("requestStart"):
        return _finish_timings({"wait": max(0.0, total_ms)}, total_ms)

    def span(a: str, b: str) -> float:
        s, e = t.get(a) or 0, t.get(b) or 0
        return e - s if s > 0 and e >= s else -1

    start = t.get("dnsStart") or t.get("connectStart") or t.get("requestStart") or 0
    ssl = span("tlsStart", "connectEnd")
    return _finish_timings({
        "blocked": max(0.0, start - (t.get("fetchStart") or start)),
        "dns": span("dnsStart", "dnsEnd"),
        "connect": span("connectStart", "connectEnd"),
        "ssl": ssl,
        "wait": max(0.0, span("requestStart", "responseStart")),
        "receive": 0.0,
    }, max(total_ms, max(0.0, span("fetchStart", "responseEnd"))))


def _bidi_headers(headers: Any) -> list[dict[str, str]]:
    out = []
    for h in headers or []:
        v = h.get("value", "")
        if isinstance(v, dict):
            v = v.get("value", "") if v.get("type") == "string" else "[binary]"
        out.append({"name": str(h.get("name", "")), "value": str(v)})
    return out


# ── Transports ────────────────────────────────────────────────────────────

class _Runner:
    """Shared plumbing for one attached browser: a ws, a reader, call/response matching."""

    protocol = ""

    def __init__(self, capture: "BrowserCapture", port: int, browser: str):
        self.capture = capture
        self.port = port
        self.browser = browser
        self.ws: aiohttp.ClientWebSocketResponse | None = None
        self.ids = itertools.count(1)
        self.pending: dict[int, asyncio.Future] = {}
        self.records: dict[Any, dict[str, Any]] = {}
        self.attached = False
        self.entries = 0

    async def send(self, method: str, params: dict | None = None, session: str | None = None) -> int:
        msg_id = next(self.ids)
        msg: dict[str, Any] = {"id": msg_id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        await self.ws.send_str(json.dumps(msg))
        return msg_id

    async def call(self, method: str, params: dict | None = None, session: str | None = None,
                   timeout: float = CALL_TIMEOUT) -> dict:
        fut = asyncio.get_running_loop().create_future()
        msg_id = next(self.ids)
        self.pending[msg_id] = fut
        msg: dict[str, Any] = {"id": msg_id, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        await self.ws.send_str(json.dumps(msg))
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            self.pending.pop(msg_id, None)

    async def read(self) -> None:
        async for msg in self.ws:
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except ValueError:
                continue
            if "id" in data and data.get("type") != "event":
                fut = self.pending.get(data["id"])
                if fut and not fut.done():
                    fut.set_result(data)
                continue
            try:
                await self.on_event(data.get("method", ""), data.get("params") or {}, data.get("sessionId"))
            except Exception as error:  # one malformed event must not drop the browser
                self.capture.note_error(self.port, f"event {data.get('method')}: {error}")

    async def on_event(self, method: str, params: dict, session: str | None) -> None:
        raise NotImplementedError

    def emit(self, entry: dict[str, Any] | None) -> None:
        if entry:
            self.entries += 1
            self.capture.count_entry(self.port)
            self.capture.sink(entry)

    def finalize_open(self, reason: str) -> None:
        for rec in list(self.records.values()):
            self.emit(self.build(rec, incomplete=reason))
        self.records.clear()

    def build(self, rec: dict[str, Any], incomplete: str = "") -> dict[str, Any] | None:
        raise NotImplementedError

    async def close(self) -> None:
        if self.ws is not None and not self.ws.closed:
            await self.ws.close()


class CdpRunner(_Runner):
    protocol = "cdp"
    NET_TYPES = {"page", "iframe", "worker", "service_worker", "shared_worker"}

    def __init__(self, capture: "BrowserCapture", target: dict[str, Any]):
        super().__init__(capture, target["port"], target["browser"])
        self.ws_url = target["ws"]
        self.attached_targets: set[str] = set()
        self.target_sessions: dict[str, str] = {}
        self.extra_headers: dict[Any, Any] = {}
        self.doc_sessions: set[str | None] = set()

    NAV_JS = ("(() => { const n = performance.getEntriesByType('navigation')[0];"
              " return n && n.responseEnd > 0 ? JSON.stringify({o: performance.timeOrigin, n: n.toJSON()}) : ''; })()")

    async def recover_document(self, sid: str, url: str) -> None:
        for _ in range(20):
            await asyncio.sleep(0.5)
            if sid in self.doc_sessions or sid not in self.target_sessions.values():
                return
            try:
                reply = await self.call("Runtime.evaluate", {"expression": self.NAV_JS, "returnByValue": True},
                                        session=sid)
            except Exception:
                return
            raw = ((reply.get("result") or {}).get("result") or {}).get("value")
            if not raw:
                continue
            if sid in self.doc_sessions:
                return
            data = json.loads(raw)
            n, origin = data["n"], data["o"]
            t = {"fetchStart": n.get("fetchStart"), "dnsStart": n.get("domainLookupStart"),
                 "dnsEnd": n.get("domainLookupEnd"), "connectStart": n.get("connectStart"),
                 "connectEnd": n.get("connectEnd"), "tlsStart": n.get("secureConnectionStart"),
                 "requestStart": n.get("requestStart"), "responseStart": n.get("responseStart"),
                 "responseEnd": n.get("responseEnd")}
            timings, total = bidi_timings(t, max(0.0, n.get("responseEnd", 0) - n.get("startTime", 0)))
            self.doc_sessions.add(sid)
            self.capture.on_navigate(self.browser, n.get("name") or url)
            self.emit(har.create_har_entry(
                request_id=f"{self.port}:{sid}:nav", method="GET", url=n.get("name") or url,
                status=n.get("responseStatus") or 200, status_text="", mime_type="text/html",
                body_size=n.get("transferSize") or n.get("encodedBodySize") or 0,
                start_time=(origin + (n.get("startTime") or 0)) / 1000.0, duration_ms=total,
                fidelity_level=self.capture.fidelity, http_version=_http_version(n.get("nextHopProtocol", "")),
                timings=timings,
                extra={"_browser": self.browser, "_transport": "cdp", "_resourceType": "Document",
                       "_synthesized": "Navigation Timing: the tab opened straight to this URL before capture attached, so headers are unavailable"},
            ))
            return

    async def run(self, http: aiohttp.ClientSession) -> None:
        async with http.ws_connect(self.ws_url, max_msg_size=0, autoping=True) as ws:
            self.ws = ws
            reader = asyncio.create_task(self.read())
            try:
                await self.call("Target.setDiscoverTargets", {"discover": True})
                # Browser-level auto-attach pauses each NEW tab until Network is on, so a tab
                # opened mid-recording loses none of its first requests.
                await self.call("Target.setAutoAttach",
                                {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True})
                targets = await self.call("Target.getTargets")
                self.attached = True
                self.capture.on_attached(self)
                for info in (targets.get("result") or {}).get("targetInfos", []):
                    await self.maybe_attach(info)
                await reader
            finally:
                reader.cancel()

    async def maybe_attach(self, info: dict[str, Any]) -> None:
        # Fallback for browsers whose browser-level auto-attach skips existing tabs.
        tid = info.get("targetId")
        if info.get("type") == "page" and tid and tid not in self.attached_targets:
            self.attached_targets.add(tid)
            await self.send("Target.attachToTarget", {"targetId": tid, "flatten": True})

    async def on_event(self, method: str, p: dict, session: str | None) -> None:
        if method == "Target.targetCreated":
            await self.maybe_attach(p.get("targetInfo") or {})
        elif method == "Target.attachedToTarget":
            sid = p.get("sessionId")
            info = p.get("targetInfo") or {}
            kind = info.get("type")
            tid = info.get("targetId")
            if tid and tid in self.target_sessions:
                # Auto-attach and the explicit fallback both reached this tab: keep one session.
                await self.send("Target.detachFromTarget", {"sessionId": sid}, session=session)
                return
            if tid:
                self.target_sessions[tid] = sid
                self.attached_targets.add(tid)
            if kind in self.NET_TYPES:
                await self.send("Network.enable", {"maxPostDataSize": 65536}, session=sid)
            if kind in ("page", "iframe"):
                # Child frames and workers wait until Network is on, so their first request is caught.
                await self.send("Target.setAutoAttach",
                                {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True},
                                session=sid)
            if p.get("waitingForDebugger"):
                await self.send("Runtime.runIfWaitingForDebugger", session=sid)
                if kind == "page" and str(info.get("url", "")).startswith("http"):
                    # A tab opened straight to a URL starts its document fetch in the browser
                    # process before Network is on; recover it from Navigation Timing if it never shows.
                    asyncio.ensure_future(self.recover_document(sid, info["url"]))
        elif method == "Target.targetDestroyed":
            self.attached_targets.discard(p.get("targetId"))
            self.target_sessions.pop(p.get("targetId"), None)
        elif method == "Target.detachedFromTarget":
            sid = p.get("sessionId")
            for tid in [t for t, s in self.target_sessions.items() if s == sid]:
                self.target_sessions.pop(tid)
            for key in [k for k in self.records if k[0] == sid]:
                rec = self.records.pop(key)
                self.emit(self.build(rec, incomplete="" if rec.get("status") else "tab closed"))
        elif method.startswith("Network."):
            self.on_network(method, p, session)

    def on_network(self, method: str, p: dict, session: str | None) -> None:
        key = (session, p.get("requestId"))
        rec = self.records.get(key)
        if method == "Network.requestWillBeSent":
            req = p.get("request") or {}
            if rec is not None and p.get("redirectResponse"):
                self.apply_response(rec, p["redirectResponse"], p.get("timestamp"))
                rec["end_ts"] = p.get("timestamp")
                rec["redirect_url"] = req.get("url", "")
                self.emit(self.build(self.records.pop(key)))
            rec = {
                "id": f"{self.port}:{p.get('requestId')}",
                "wall": p.get("wallTime") or time.time(),
                "ts": p.get("timestamp") or 0.0,
                "method": req.get("method", "GET"),
                "url": req.get("url", ""),
                "req_headers": self.extra_headers.pop(key, None) or req.get("headers") or {},
                "post": req.get("postData"),
                "type": p.get("type", ""),
            }
            self.records[key] = rec
            if rec["type"] == "Document" and rec["url"].startswith("http"):
                self.doc_sessions.add(session)
                self.capture.on_navigate(self.browser, rec["url"])
        elif method == "Network.requestWillBeSentExtraInfo":
            if rec is not None:
                rec["req_headers"] = p.get("headers") or rec["req_headers"]
            else:
                self.extra_headers[key] = p.get("headers")
        elif rec is None:
            return
        elif method == "Network.responseReceived":
            self.apply_response(rec, p.get("response") or {}, p.get("timestamp"))
            rec["type"] = p.get("type", rec["type"])
        elif method == "Network.dataReceived":
            rec["data_len"] = rec.get("data_len", 0) + int(p.get("dataLength") or 0)
        elif method == "Network.loadingFinished":
            rec["end_ts"] = p.get("timestamp")
            rec["encoded_len"] = p.get("encodedDataLength") or rec.get("encoded_len")
            self.records.pop(key, None)
            if self.capture.fidelity >= 10:
                asyncio.ensure_future(self.finish_with_body(rec, session, p.get("requestId")))
            else:
                self.emit(self.build(rec))
        elif method == "Network.loadingFailed":
            rec["end_ts"] = p.get("timestamp")
            rec["error"] = p.get("errorText") or ("canceled" if p.get("canceled") else "failed")
            self.emit(self.build(self.records.pop(key)))

    @staticmethod
    def apply_response(rec: dict[str, Any], resp: dict[str, Any], timestamp: float | None) -> None:
        rec.update({
            "status": resp.get("status", 0),
            "status_text": resp.get("statusText", ""),
            "resp_headers": resp.get("headers") or {},
            "mime": resp.get("mimeType", ""),
            "protocol": resp.get("protocol", ""),
            "timing": resp.get("timing"),
            "encoded_len": resp.get("encodedDataLength") or 0,
            "resp_ts": timestamp,
        })

    async def finish_with_body(self, rec: dict[str, Any], session: str | None, request_id: str) -> None:
        try:
            reply = await self.call("Network.getResponseBody", {"requestId": request_id}, session=session)
            result = reply.get("result") or {}
            body = result.get("body") or ""
            if result.get("base64Encoded"):
                rec["body_note"] = "binary body omitted"
            elif len(body) > BODY_LIMIT:
                rec["body_note"] = f"body omitted: {len(body)} chars over the 1 MB limit"
            else:
                rec["body"] = body
        except Exception:
            pass  # bodies are best-effort: redirects, 204s and evicted buffers have none
        self.emit(self.build(rec))

    def build(self, rec: dict[str, Any], incomplete: str = "") -> dict[str, Any] | None:
        if not rec.get("url"):
            return None
        end = rec.get("end_ts") or rec.get("resp_ts") or rec.get("ts")
        timings, total = cdp_timings(rec.get("timing"), max(0.0, (end - rec["ts"]) * 1000.0))
        extra: dict[str, Any] = {"_browser": self.browser, "_transport": "cdp",
                                 "_resourceType": rec.get("type", "")}
        if rec.get("error"):
            extra["_error"] = rec["error"]
        if incomplete:
            extra["_incomplete"] = incomplete
        if rec.get("body_note"):
            extra["_bodyNote"] = rec["body_note"]
        return har.create_har_entry(
            request_id=rec["id"], method=rec["method"], url=rec["url"],
            status=rec.get("status", 0), status_text=rec.get("status_text", ""),
            req_headers=rec.get("req_headers"), resp_headers=rec.get("resp_headers"),
            mime_type=rec.get("mime", ""), body_text=rec.get("body"),
            body_size=rec.get("encoded_len") or rec.get("data_len", 0),
            start_time=rec["wall"], duration_ms=total, fidelity_level=self.capture.fidelity,
            http_version=_http_version(rec.get("protocol", "")), timings=timings,
            post_data=rec.get("post"), post_mime=_header_value(rec.get("req_headers"), "content-type"),
            redirect_url=rec.get("redirect_url", ""), extra=extra,
        )


class BidiRunner(_Runner):
    protocol = "bidi"
    EVENTS = ["network.beforeRequestSent", "network.responseCompleted", "network.fetchError"]

    def __init__(self, capture: "BrowserCapture", port: int, browser: str = "Firefox"):
        super().__init__(capture, port, browser)
        self.session_open = False

    async def run(self, http: aiohttp.ClientSession) -> None:
        connect = http.ws_connect(f"ws://127.0.0.1:{self.port}/session", max_msg_size=0)
        async with await asyncio.wait_for(connect, 3.0) as ws:
            self.ws = ws
            reader = asyncio.create_task(self.read())
            try:
                # A starting Firefox can take many seconds here. Giving up early leaves a half-made
                # session that Firefox keeps, and it then refuses every later attach
                # ("Maximum number of active sessions"), so wait it out.
                created = await self.call("session.new", {"capabilities": {}}, timeout=30.0)
                if created.get("type") == "error":
                    message = created.get("message") or created.get("error")
                    if "Maximum number of active sessions" in str(message):
                        message = f"{message} (another WebDriver client holds Firefox; close it or restart Firefox)"
                    raise RuntimeError(f"BiDi session refused: {message}")
                self.session_open = True
                caps = (created.get("result") or {}).get("capabilities") or {}
                name, version = caps.get("browserName"), caps.get("browserVersion")
                if name:
                    self.browser = f"{name.title()}/{version}" if version else name.title()
                subscribed = await self.call("session.subscribe", {"events": self.EVENTS}, timeout=15.0)
                if subscribed.get("type") == "error":
                    raise RuntimeError(f"BiDi subscribe refused: {subscribed.get('message')}")
                self.attached = True
                self.capture.on_attached(self)
                await reader
            finally:
                # Never leave a session behind: Firefox allows one, and a leaked one blocks every later attach.
                await self.end_session()
                reader.cancel()

    async def end_session(self) -> None:
        if self.session_open and self.ws is not None and not self.ws.closed:
            self.session_open = False
            try:
                await self.call("session.end", timeout=2.0)
            except Exception:
                pass

    async def close(self) -> None:
        # End the session while the reader still runs; this clears Firefox's remote-control marker.
        await self.end_session()
        await super().close()

    async def on_event(self, method: str, p: dict, session: str | None) -> None:
        req = p.get("request") or {}
        key = (req.get("request"), p.get("redirectCount", 0))
        if method == "network.beforeRequestSent":
            self.records[key] = {
                "id": f"{self.port}:{req.get('request')}:{p.get('redirectCount', 0)}",
                "wall": (p.get("timestamp") or time.time() * 1000) / 1000.0,
                "method": req.get("method", "GET"), "url": req.get("url", ""),
                "req_headers": _bidi_headers(req.get("headers")),
            }
            if p.get("navigation") and str(req.get("url", "")).startswith("http"):
                self.capture.on_navigate(self.browser, req["url"])
            return
        rec = self.records.pop(key, None) or {
            "id": f"{self.port}:{req.get('request')}:{p.get('redirectCount', 0)}",
            "wall": (p.get("timestamp") or time.time() * 1000) / 1000.0,
            "method": req.get("method", "GET"), "url": req.get("url", ""),
            "req_headers": _bidi_headers(req.get("headers")),
        }
        rec["end"] = (p.get("timestamp") or 0) / 1000.0
        rec["timings"] = req.get("timings")
        if method == "network.responseCompleted":
            resp = p.get("response") or {}
            headers = _bidi_headers(resp.get("headers"))
            rec.update({
                "status": resp.get("status", 0), "status_text": resp.get("statusText", ""),
                "resp_headers": headers, "mime": resp.get("mimeType", ""),
                "protocol": resp.get("protocol", ""),
                "size": resp.get("bytesReceived") or (resp.get("content") or {}).get("size") or 0,
                "redirect_url": _header_value(headers, "location") if 300 <= int(resp.get("status") or 0) < 400 else "",
            })
        else:
            rec["error"] = p.get("errorText") or "fetch error"
        self.emit(self.build(rec))

    def build(self, rec: dict[str, Any], incomplete: str = "") -> dict[str, Any] | None:
        if not rec.get("url"):
            return None
        total = max(0.0, ((rec.get("end") or rec["wall"]) - rec["wall"]) * 1000.0)
        timings, total = bidi_timings(rec.get("timings"), total)
        extra: dict[str, Any] = {"_browser": self.browser, "_transport": "bidi"}
        if rec.get("error"):
            extra["_error"] = rec["error"]
        if incomplete:
            extra["_incomplete"] = incomplete
        if self.capture.fidelity >= 10:
            extra["_bodyNote"] = "Firefox BiDi does not expose bodies to Flow yet"
        return har.create_har_entry(
            request_id=rec["id"], method=rec["method"], url=rec["url"],
            status=rec.get("status", 0), status_text=rec.get("status_text", ""),
            req_headers=rec.get("req_headers"), resp_headers=rec.get("resp_headers"),
            mime_type=rec.get("mime", ""), body_size=rec.get("size", 0),
            start_time=rec["wall"], duration_ms=total, fidelity_level=self.capture.fidelity,
            http_version=_http_version(rec.get("protocol", "")), timings=timings,
            redirect_url=rec.get("redirect_url", ""), extra=extra,
        )


# ── Manager ───────────────────────────────────────────────────────────────

class BrowserCapture:
    """Attaches to every debuggable browser for the life of one recording."""

    def __init__(
        self,
        sink: Callable[[dict[str, Any]], None],
        fidelity: int = 9,
        on_event: Callable[[str, dict[str, Any]], None] | None = None,
        port_source: Callable[[], set[int]] = discover_ports,
        interval: float | None = None,
    ):
        self.sink = sink
        self.fidelity = fidelity
        self.event_sink = on_event or (lambda kind, payload: None)
        self.port_source = port_source
        self.interval = interval if interval is not None else PROBE_INTERVAL
        self.browsers: dict[int, dict[str, Any]] = {}
        self.active_ports: set[int] = set()
        self.retry_after: dict[int, float] = {}
        self.runners: dict[int, _Runner] = {}
        self.last_error = ""
        self.probe_errors: dict[int, str] = {}
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop: asyncio.Event | None = None
        self._ready = threading.Event()

    # thread side
    def start(self) -> None:
        self._thread = threading.Thread(target=self._thread_main, name="flow-har-capture", daemon=True)
        self._thread.start()
        self._ready.wait(2.0)

    def stop(self, timeout: float = 8.0) -> None:
        if self._loop and self._stop and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self._stop.set)
        if self._thread:
            self._thread.join(timeout)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            browsers = [dict(b) for b in self.browsers.values()]
        attached = [b for b in browsers if b["state"] == "attached"]
        return {
            "browsers": browsers,
            "attached": len(attached),
            "entries": sum(b["entries"] for b in browsers),
            "advice": "" if attached else NO_BROWSER_ADVICE,
            "last_error": self.last_error,
            # Skip the blind common-port probes: those would be all noise.
            "probe_errors": {p: e for p, e in self.probe_errors.items() if p not in har.COMMON_DEBUG_PORTS},
        }

    def _thread_main(self) -> None:
        self._loop = asyncio.new_event_loop()
        try:
            self._loop.run_until_complete(self._main())
        finally:
            self._loop.close()

    async def _main(self) -> None:
        self._stop = asyncio.Event()
        self._ready.set()
        tasks: set[asyncio.Task] = set()
        async with aiohttp.ClientSession() as http:
            while not self._stop.is_set():
                try:
                    ports = await asyncio.get_running_loop().run_in_executor(None, self.port_source)
                except Exception as error:
                    self.note_error(0, f"discovery: {error}")
                    ports = set()
                for port in sorted(ports):
                    if port in self.active_ports or time.monotonic() < self.retry_after.get(port, 0):
                        continue
                    self.active_ports.add(port)
                    task = asyncio.create_task(self._attach(http, port))
                    tasks.add(task)
                    task.add_done_callback(tasks.discard)
                try:
                    await asyncio.wait_for(self._stop.wait(), self.interval)
                except asyncio.TimeoutError:
                    pass
            for runner in list(self.runners.values()):
                await runner.close()
            if tasks:
                await asyncio.wait(tasks, timeout=5.0)

    async def _attach(self, http: aiohttp.ClientSession, port: int) -> None:
        runner: _Runner | None = None
        try:
            target = await probe_cdp(http, port)
            runner = CdpRunner(self, target) if target else BidiRunner(self, port)
            self.runners[port] = runner
            await runner.run(http)
        except Exception as error:
            message = f"{type(error).__name__}: {error}"
            if runner is not None and runner.attached:
                self.note_error(port, message)
            else:
                self.probe_errors[port] = message
        finally:
            self.runners.pop(port, None)
            self.active_ports.discard(port)
            attached = runner is not None and runner.attached
            self.retry_after[port] = time.monotonic() + (self.interval if attached else max(self.interval, RETRY_FAILED_PORT))
            if attached:
                runner.finalize_open("browser closed or recording stopped before the response")
                with self._lock:
                    if port in self.browsers:
                        self.browsers[port]["state"] = "detached"
                        self.browsers[port]["entries"] = runner.entries
                self.event_sink("browser.detached", {"browser": runner.browser, "port": port,
                                                     "protocol": runner.protocol, "text": runner.browser})

    # runner callbacks (capture thread)
    def on_attached(self, runner: _Runner) -> None:
        with self._lock:
            self.browsers[runner.port] = {"browser": runner.browser, "port": runner.port,
                                          "protocol": runner.protocol, "state": "attached", "entries": 0}
        self.event_sink("browser.attached", {"browser": runner.browser, "port": runner.port,
                                             "protocol": runner.protocol, "text": runner.browser})

    def on_navigate(self, browser: str, url: str) -> None:
        safe = har.redact_url(url, redact=self.fidelity < 11)
        self.event_sink("browser.navigate", {"browser": browser, "url": safe,
                                             "text": urllib.parse.urlsplit(safe).netloc or safe})

    def note_error(self, port: int, message: str) -> None:
        self.last_error = f"port {port}: {message}" if port else message
        with self._lock:
            if port in self.browsers:
                self.browsers[port]["error"] = message

    def count_entry(self, port: int) -> None:
        with self._lock:
            if port in self.browsers:
                self.browsers[port]["entries"] += 1


# ── Launch ────────────────────────────────────────────────────────────────

def installed_browsers() -> dict[str, str]:
    found: dict[str, str] = {}
    if os.name != "nt":
        names = {"chrome": ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"),
                 "edge": ("microsoft-edge", "microsoft-edge-stable"), "brave": ("brave-browser", "brave"),
                 "vivaldi": ("vivaldi", "vivaldi-stable"), "firefox": ("firefox",)}
        apps = {"chrome": "Google Chrome", "edge": "Microsoft Edge", "brave": "Brave Browser",
                "vivaldi": "Vivaldi", "firefox": "Firefox"}
        for kind, candidates in names.items():
            for name in candidates:
                exe = shutil.which(name)
                if exe:
                    found[kind] = exe
                    break
            if kind not in found and sys.platform == "darwin":
                app = apps[kind]
                binary = "firefox" if kind == "firefox" else app
                for base in (Path("/Applications"), Path.home() / "Applications"):
                    exe = base / f"{app}.app" / "Contents" / "MacOS" / binary
                    if exe.is_file() and os.access(exe, os.X_OK):
                        found[kind] = str(exe)
                        break
        return found
    for kind, rel in _BROWSER_RELPATHS.items():
        for base in _PROGRAM_FILES:
            if base and (Path(base) / rel).is_file():
                found[kind] = str(Path(base) / rel)
                break
    return found


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


EXTENSIONS_DIR = Path(__file__).resolve().parents[1] / "extensions"


async def install_firefox_extension(port: int, path: Path, timeout: float = 30.0) -> str:
    """Temporarily install the Flow extension into a debuggable Firefox over WebDriver BiDi.

    Release Firefox only installs unsigned add-ons temporarily; it stays until Firefox exits.
    The BiDi session is ended afterwards so Flow's HAR capture can open its own.
    """
    deadline = time.monotonic() + timeout
    async with aiohttp.ClientSession() as http:
        while True:
            try:
                ws = await asyncio.wait_for(http.ws_connect(f"ws://127.0.0.1:{port}/session"), 3.0)
                break
            except (aiohttp.ClientError, asyncio.TimeoutError, OSError):
                if time.monotonic() > deadline:
                    raise TimeoutError(f"Firefox BiDi on port {port} did not come up")
                await asyncio.sleep(0.5)
        async with ws:
            async def call(i: int, method: str, params: dict) -> dict:
                await ws.send_json({"id": i, "method": method, "params": params})
                while True:
                    msg = await asyncio.wait_for(ws.receive_json(), 15.0)
                    if msg.get("id") == i:
                        if msg.get("type") == "error":
                            raise RuntimeError(f"{method}: {msg.get('message') or msg.get('error')}")
                        return msg.get("result") or {}
            await call(1, "session.new", {"capabilities": {}})
            try:
                result = await call(2, "webExtension.install",
                                    {"extensionData": {"type": "path", "path": str(path)}})
            finally:
                await call(3, "session.end", {})
    return str(result.get("extension", ""))


def launch_capture_browser(kind: str, url: str = "about:blank", with_extension: bool = True) -> dict[str, Any]:
    """Open a browser on its own Flow profile with a loopback debug port, minimized.

    with_extension loads the Flow extension too, so Crew's AI can drive the browser once its
    pair request is approved in Flow. Flow drops the duplicate HAR copies that then arrive twice.
    """
    exe = installed_browsers().get(kind)
    if not exe:
        raise ValueError(f"{kind} is not installed")
    if not (url == "about:blank" or url.startswith(("http://", "https://"))):
        raise ValueError("url must be http(s) or about:blank")
    running = _LAUNCHED.get(kind)
    if running and running[0].poll() is None:
        return {"ok": True, "browser": kind, "port": running[1], "pid": running[0].pid, "reused": True}

    port = _free_port()
    profile = profiles_root() / kind
    profile.mkdir(parents=True, exist_ok=True)
    if kind == "firefox":
        args = [exe, "-profile", str(profile), "-no-remote", "--remote-debugging-port", str(port), url]
    else:
        args = [exe, f"--remote-debugging-port={port}", "--remote-debugging-address=127.0.0.1",
                f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check"]
        if with_extension:
            # Branded Chrome 137+ ignores --load-extension unless this switch is disabled.
            args += [f"--load-extension={EXTENSIONS_DIR / 'chromium'}",
                     "--disable-features=DisableLoadExtensionCommandLineSwitch"]
        args.append(url)
    startup = None
    if os.name == "nt":
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 7  # SW_SHOWMINNOACTIVE: open minimized, never steal focus
    proc = subprocess.Popen(args, startupinfo=startup, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    LAUNCHED_PORTS.add(port)
    _LAUNCHED[kind] = (proc, port)
    result = {"ok": True, "browser": kind, "port": port, "pid": proc.pid, "profile": str(profile), "reused": False}
    if kind == "chrome" and with_extension:
        result["extension_error"] = ("Chrome ignores --load-extension since version 137, so this window has HAR "
                                     "capture but no Flow extension; load it once from chrome://extensions instead")
    if kind == "firefox" and with_extension:
        try:
            result["extension"] = asyncio.run(install_firefox_extension(port, EXTENSIONS_DIR / "firefox"))
        except Exception as error:  # the browser still works for HAR capture without it
            result["extension_error"] = f"{type(error).__name__}: {error}"
    return result
