"""Loopback bridge for the Flow browser extensions (Chrome, Brave, Edge, Firefox).

Speaks the ListeriaAWS extension protocol (v2) on 127.0.0.1:32146, the only
endpoint the installed extensions' CSP may reach, so an extension paired to the
retired desktop app works against Flow in Crew with no reinstall:

- pairing: ``pair.request`` waits for an owner Approve/Deny in the Flow page
  (existing clients reconnect with their token); ``pair.approved`` carries the token.
- control: authenticated ``bridge.hello`` sockets receive ``session.started`` /
  ``session.stopped`` and ``agent.tool.request``; they answer with
  ``agent.tool.result``. This is how Crew's AI drives the browser.
- capture: ``har.entry`` / ``browser.action`` / ``har.complete`` stream into the
  active Flow recording, which covers default profiles that have no debug port.

A second, token-guarded HTTP endpoint (``POST /agent``) lets Flow's MCP server,
a separate process, reach the bridge and the engine. Pairing approval is never
exposed there: a model can use a paired browser but cannot pair one.
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import os
import tempfile
import secrets
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from aiohttp import WSMsgType, web

PORT = 32146
PROTOCOL_VERSION = 2
MAX_PENDING_PAIRS = 3
PAIR_TIMEOUT = 60.0
KEEPALIVE_SECONDS = 20.0
SUPPORTED_TOOLS = {
    "observe", "navigate", "reload", "back", "forward", "click", "double_click", "hover", "focus",
    "type", "clear", "select", "press", "scroll", "wait", "screenshot", "tab_list", "tab_open",
    "tab_select", "tab_close", "window_list", "window_open", "download", "upload_choose",
}
CHAT_REJECTED = "The extension's own chat is retired. Ask Crew instead: Flow drives this browser from Crew chats."


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _web_origin(request: web.Request) -> bool:
    """True for a request a web PAGE made. Extensions and local processes are allowed."""
    origin = request.headers.get("Origin", "")
    return origin.startswith(("http://", "https://")) or origin == "null"


class ExtensionBridge:
    def __init__(self, engine: Any, data_dir: Path, port: int = PORT,
                 agent_ops: Callable[[str, dict], Any] | None = None):
        self.engine = engine
        self.port = port
        self.agent_ops = agent_ops
        self.state_file = data_dir / "extension-bridge.json"
        self.token_file = data_dir / "agent-token"
        self.state = self._load()
        self.pending: dict[str, dict[str, Any]] = {}
        self.sockets: dict[web.WebSocketResponse, dict[str, Any]] = {}
        self.diagnostics: dict[str, Any] = {}
        self.results: dict[str, asyncio.Future] = {}
        self.ext_sessions: dict[str, str] = {}  # extension-owned session id -> Flow session id
        self.error = ""
        self.running = False
        self.loop: asyncio.AbstractEventLoop | None = None
        self._runner: web.AppRunner | None = None
        self._lock = threading.Lock()
        self._ready = threading.Event()

    # ── persistence ──────────────────────────────────────────────────────
    def _load(self) -> dict[str, Any]:
        try:
            if os.name != "nt" and self.state_file.exists():
                self.state_file.chmod(0o600)
            state = json.loads(self.state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
        state.setdefault("clients", {})
        return state

    @staticmethod
    def _private_write(path: Path, content: str) -> None:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
                temporary = Path(handle.name)
                if os.name != "nt":
                    os.fchmod(handle.fileno(), 0o600)
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def _save(self) -> None:
        self._private_write(self.state_file, json.dumps(self.state, indent=2))

    def agent_token(self) -> str:
        try:
            token = self.token_file.read_text(encoding="utf-8").strip()
            if token:
                if os.name != "nt":
                    self.token_file.chmod(0o600)
                return token
        except OSError:
            pass
        token = secrets.token_urlsafe(32)
        self._private_write(self.token_file, token)
        return token

    # ── lifecycle ────────────────────────────────────────────────────────
    def start(self) -> None:
        if self.running:
            return
        threading.Thread(target=self._thread_main, name="flow-extension-bridge", daemon=True).start()
        self._ready.wait(5.0)

    def _thread_main(self) -> None:
        self.loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self.loop)
        app = web.Application(client_max_size=8 * 1024 * 1024)
        app.add_routes([web.get("/ws", self._ws), web.get("/status", self._http_status),
                        web.post("/agent", self._http_agent)])
        self._runner = web.AppRunner(app, access_log=None)
        try:
            self.loop.run_until_complete(self._runner.setup())
            self.loop.run_until_complete(web.TCPSite(self._runner, "127.0.0.1", self.port).start())
            self.running = True
            self.agent_token()
            self.loop.create_task(self._keepalive())
        except OSError as error:
            self.error = (f"port {self.port} is in use (is the old ListeriaAWS desktop app still running?): {error}")
        finally:
            self._ready.set()
        if self.running:
            self.loop.run_forever()

    def stop(self) -> None:
        if self.loop and self.running:
            fut = asyncio.run_coroutine_threadsafe(self._runner.cleanup(), self.loop)
            try:
                fut.result(5)
            except Exception:
                pass
            self.loop.call_soon_threadsafe(self.loop.stop)
        self.running = False

    def _call(self, coro, timeout: float = 10.0):
        """Run a coroutine on the bridge loop from another thread and wait for it."""
        if not (self.loop and self.running):
            coro.close()
            raise RuntimeError(self.error or "extension bridge is not running")
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout)

    # ── thread-safe API (routes, engine, MCP) ────────────────────────────
    def status(self) -> dict[str, Any]:
        with self._lock:
            connected: dict[str, dict[str, Any]] = {}
            for info in self.sockets.values():
                if info.get("client_id"):
                    connected[info["client_id"]] = info
            clients = []
            for cid, c in self.state["clients"].items():
                live = connected.get(cid)
                clients.append({
                    "client_id": cid, "name": c.get("name", ""), "browser": (live or c).get("browser", ""),
                    "connected": bool(live), "remembered": bool(c.get("remembered")),
                    "paired_at": c.get("paired_at"), "last_seen": c.get("last_seen"),
                    "diagnostics": self.diagnostics.get(cid),
                })
            pending = [{"nonce": n, "client": p["client"], "client_id": p["client_id"],
                        "age_seconds": int(time.monotonic() - p["created"])} for n, p in self.pending.items()]
        return {"running": self.running, "port": self.port, "error": self.error,
                "clients": clients, "pending": pending}

    def approve(self, nonce: str, remember: bool = True) -> bool:
        return self._call(self._decide(nonce, True, remember))

    def deny(self, nonce: str) -> bool:
        return self._call(self._decide(nonce, False, False))

    def revoke(self, client_id: str) -> bool:
        return self._call(self._revoke(client_id))

    def broadcast_session(self, started: bool, session_id: str) -> int:
        """Tell connected extensions a recording started or stopped; returns how many were told."""
        if not (self.loop and self.running):
            return 0
        with self._lock:
            listeners = sum(1 for ws, i in self.sockets.items() if i.get("authed") and not ws.closed)
        if listeners:
            message = {"type": "session.started" if started else "session.stopped", "session_id": session_id,
                       "occurred_at": _now(), "payload": {"settings": self.session_settings()}}
            asyncio.run_coroutine_threadsafe(self._broadcast(message), self.loop)
        return listeners

    def run_tool(self, tool: str, arguments: dict | None = None, client_id: str = "",
                 run_id: str = "", deadline_ms: int = 30000) -> dict[str, Any]:
        if tool not in SUPPORTED_TOOLS:
            raise ValueError(f"unsupported tool '{tool}'; supported: {', '.join(sorted(SUPPORTED_TOOLS))}")
        deadline_ms = max(1000, min(int(deadline_ms or 30000), 120000))
        return self._call(self._run_tool(tool, arguments or {}, client_id, run_id), deadline_ms / 1000 + 5)

    @staticmethod
    def session_settings() -> dict[str, Any]:
        return {"capture_network_har": True, "capture_browser_steps": True}

    # ── loop side ────────────────────────────────────────────────────────
    async def _decide(self, nonce: str, approve: bool, remember: bool) -> bool:
        pending = self.pending.pop(nonce, None)
        if not pending or pending["future"].done():
            return False
        if approve:
            pending["future"].set_result(self._issue(pending, remember))
        else:
            pending["future"].set_result(None)
        return True

    def _issue(self, pending: dict[str, Any], remember: bool) -> str:
        cid = pending["client_id"] or f"anon-{uuid.uuid4().hex[:12]}"
        token = secrets.token_urlsafe(32)
        with self._lock:
            entry = self.state["clients"].setdefault(cid, {})
            entry.update({"token": token, "name": pending["client"], "paired_at": _now(),
                          "remembered": remember or entry.get("remembered", False)})
            self._save()
        return token

    async def _revoke(self, client_id: str) -> bool:
        with self._lock:
            removed = self.state["clients"].pop(client_id, None)
            self._save()
        for ws, info in list(self.sockets.items()):
            if info.get("client_id") == client_id:
                await ws.close()
        return removed is not None

    async def _keepalive(self) -> None:
        # Chromium suspends an idle MV3 service worker after ~30 s, closing its socket; only real
        # WebSocket messages (not ping frames) reset that timer, so send one every 20 s.
        while True:
            await asyncio.sleep(KEEPALIVE_SECONDS)
            await self._broadcast({"type": "bridge.keepalive", "occurred_at": _now()})

    async def _broadcast(self, message: dict[str, Any]) -> None:
        for ws, info in list(self.sockets.items()):
            if info.get("authed") and not ws.closed:
                try:
                    await ws.send_json(message)
                except ConnectionError:
                    pass

    def _control_socket(self, client_id: str) -> tuple[web.WebSocketResponse, dict[str, Any]]:
        live = [(ws, i) for ws, i in self.sockets.items() if i.get("authed") and not ws.closed]
        if client_id:
            live = [(ws, i) for ws, i in live if i["client_id"] == client_id]
        ids = {i["client_id"] for _, i in live}
        if not live:
            raise RuntimeError("no paired browser extension is connected" + (f" as {client_id}" if client_id else ""))
        if len(ids) > 1:
            raise RuntimeError(f"several browsers are connected ({', '.join(sorted(ids))}); pass client_id")
        # The extension opens one control socket plus one per recording; any of them handles tools,
        # but prefer the longest-lived (the control channel).
        return min(live, key=lambda pair: pair[1]["since"])

    async def _run_tool(self, tool: str, arguments: dict, client_id: str, run_id: str) -> dict[str, Any]:
        ws, info = self._control_socket(client_id)
        action_id = uuid.uuid4().hex
        request = {
            "protocol_version": PROTOCOL_VERSION, "run_id": run_id or f"crew-{uuid.uuid4().hex[:12]}",
            "action_id": action_id, "tool": tool, "arguments": arguments, "deadline_ms": 30000,
            "scope": {"kind": "extension_browser", "client_id": info["client_id"], "runtime_id": info["runtime_id"]},
        }
        future = asyncio.get_running_loop().create_future()
        self.results[action_id] = future
        try:
            await ws.send_json({"type": "agent.tool.request", "occurred_at": _now(), "payload": request})
            reply = await asyncio.wait_for(future, 60)
        finally:
            self.results.pop(action_id, None)
        return {"client_id": info["client_id"], "browser": info["browser"], "run_id": request["run_id"],
                "ok": reply.get("error") is None, "error": reply.get("error"),
                "result": self._compact(reply.get("result"), action_id)}

    def _compact(self, result: Any, action_id: str) -> Any:
        """Keep tool results model-sized: screenshots go to a file, before/after shrink to url+title."""
        if not isinstance(result, dict):
            return result
        result = dict(result)
        for side in ("before", "after"):
            snap = result.get(side)
            if isinstance(snap, dict):
                result[side] = {k: snap.get(k) for k in ("url", "title", "generation")}
        inner = result.get("result")
        data_url = inner.get("data_url") if isinstance(inner, dict) else None
        if isinstance(data_url, str) and data_url.startswith("data:image/png;base64,"):
            shots = self.state_file.parent / "screens"
            shots.mkdir(parents=True, exist_ok=True)
            path = shots / f"{action_id}.png"
            path.write_bytes(base64.b64decode(data_url.split(",", 1)[1]))
            result["result"] = {"path": str(path), "bytes": path.stat().st_size}
        return result

    # ── HTTP ─────────────────────────────────────────────────────────────
    async def _http_status(self, request: web.Request) -> web.Response:
        # The extension popup probes this to show "desktop running"; it reveals nothing private.
        return web.json_response({"ok": True, "app": "flow", "protocol_version": PROTOCOL_VERSION})

    async def _http_agent(self, request: web.Request) -> web.Response:
        if _web_origin(request):
            return web.json_response({"error": "forbidden"}, status=403)
        supplied = request.headers.get("Authorization", "").removeprefix("Bearer ").strip()
        if not supplied or not hmac.compare_digest(supplied, self.agent_token()):
            return web.json_response({"error": "unauthorized"}, status=401)
        try:
            body = await request.json()
            op, args = str(body.get("op", "")), body.get("args") or {}
            if op == "browser_tool":
                result = await self._run_tool(str(args.get("tool", "")), args.get("arguments") or {},
                                              str(args.get("client_id") or ""), str(args.get("run_id") or "")) \
                    if args.get("tool") in SUPPORTED_TOOLS else None
                if result is None:
                    return web.json_response({"error": f"unsupported tool '{args.get('tool')}'"}, status=400)
                return web.json_response({"result": result})
            if op == "browser_clients":
                return web.json_response({"result": self.status()})
            if self.agent_ops is None:
                return web.json_response({"error": f"unknown op '{op}'"}, status=400)
            loop = asyncio.get_running_loop()
            result = await loop.run_in_executor(None, self.agent_ops, op, args)
            return web.json_response({"result": result})
        except (ValueError, RuntimeError, KeyError, asyncio.TimeoutError) as error:
            return web.json_response({"error": f"{type(error).__name__}: {error}"}, status=400)

    # ── WebSocket ────────────────────────────────────────────────────────
    async def _ws(self, request: web.Request) -> web.WebSocketResponse:
        if _web_origin(request):
            # A web page must never reach the pairing prompt or a paired socket.
            return web.Response(status=403, text="forbidden")
        ws = web.WebSocketResponse(heartbeat=30, max_msg_size=8 * 1024 * 1024)
        await ws.prepare(request)
        info: dict[str, Any] = {"authed": False, "since": time.monotonic(), "client_id": "", "browser": "",
                                "runtime_id": ""}
        try:
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    message = json.loads(msg.data)
                except ValueError:
                    continue
                if not info["authed"]:
                    if not await self._pre_auth(ws, info, message):
                        break
                    continue
                await self._handle(ws, info, message)
        finally:
            with self._lock:
                self.sockets.pop(ws, None)
        return ws

    async def _pre_auth(self, ws: web.WebSocketResponse, info: dict, message: dict) -> bool:
        kind = message.get("type")
        payload = message.get("payload") or {}
        if kind == "pair.request":
            await self._pair(ws, payload)
            return False
        if kind == "bridge.hello":
            cid = self._client_for_token(str(message.get("token") or ""))
            if cid is None:
                await ws.send_json({"type": "bridge.error", "error": "authentication failed"})
                return False
            with self._lock:
                record = self.state["clients"][cid]
                # The extension's per-recording socket says hello without its identity (browser
                # defaults to "chrome"); the token already names the client, so trust the record.
                identified = bool(payload.get("client_id"))
                browser = str(payload.get("browser", "")) if identified else record.get("browser", "")
                info.update({"authed": True, "client_id": cid, "browser": browser,
                             "runtime_id": str(payload.get("runtime_id", "") or record.get("runtime_id", ""))})
                self.sockets[ws] = info
                record["last_seen"] = _now()
                if identified:
                    record.update({"browser": browser, "runtime_id": info["runtime_id"]})
                self._save()
            active = self.engine.get_status() if self.engine else {}
            await ws.send_json({"type": "bridge.ready", "occurred_at": _now(),
                                "session_id": active.get("id") if active.get("recording") else None,
                                "settings": self.session_settings()})
            return True
        await ws.send_json({"type": "bridge.error", "error": "authenticate with bridge.hello first"})
        return False

    def _client_for_token(self, token: str) -> str | None:
        if not token:
            return None
        with self._lock:
            for cid, c in self.state["clients"].items():
                if c.get("token") and hmac.compare_digest(c["token"], token):
                    return cid
        return None

    async def _pair(self, ws: web.WebSocketResponse, payload: dict) -> None:
        cid = str(payload.get("client_id") or "")[:128]
        client = str(payload.get("client") or "Browser extension")[:80]
        # A client ID is not a credential. Reconnect using bridge.hello and the
        # existing token; any new pairing requires owner approval.
        if len(self.pending) >= MAX_PENDING_PAIRS:
            await ws.send_json({"type": "pair.denied", "payload": {"reason": "too many pending pairing requests"}})
            return
        nonce = uuid.uuid4().hex
        future = asyncio.get_running_loop().create_future()
        self.pending[nonce] = {"client": client, "client_id": cid, "created": time.monotonic(), "future": future}
        try:
            token = await asyncio.wait_for(future, PAIR_TIMEOUT)
        except asyncio.TimeoutError:
            token = None
            reason = "nobody approved the request in Flow within 60 seconds"
        else:
            reason = "denied in Flow"
        finally:
            self.pending.pop(nonce, None)
        if ws.closed:
            return
        if token:
            await ws.send_json({"type": "pair.approved", "token": token, "occurred_at": _now()})
        else:
            await ws.send_json({"type": "pair.denied", "payload": {"reason": reason}})

    async def _handle(self, ws: web.WebSocketResponse, info: dict, message: dict) -> None:
        kind = str(message.get("type") or "")
        payload = message.get("payload") or {}
        cid = info["client_id"]
        if kind == "agent.tool.result":
            future = self.results.get(str(payload.get("action_id")))
            if future and not future.done():
                future.set_result(payload)
        elif kind == "client.diagnostics":
            self.diagnostics[cid] = payload
        elif kind == "agent.run.start":
            await ws.send_json({"type": "agent.run.rejected", "occurred_at": _now(),
                                "payload": {"run_id": payload.get("run_id"), "reason": CHAT_REJECTED}})
        elif kind == "agent.run.status":
            await ws.send_json({"type": "agent.run.status.result", "occurred_at": _now(),
                                "payload": {"run_id": payload.get("run_id"), "state": "missing"}})
        elif kind.startswith("agent."):
            pass  # popup chat settings and secrets lived in the desktop app; nothing to store here
        elif self.engine is not None:
            await asyncio.get_running_loop().run_in_executor(
                None, self.ingest, info, kind, message.get("session_id"), payload, message.get("occurred_at"))

    # ── capture stream → Flow engine (runs in a worker thread) ───────────
    def ingest(self, info: dict, kind: str, ext_session: str | None, payload: dict, occurred_at: str | None) -> None:
        eng = self.engine
        browser = info.get("browser") or "extension"
        if kind == "session.start":
            status = eng.get_status()
            if status.get("recording"):
                self.ext_sessions[str(ext_session)] = status["id"]
            else:
                started = eng.start_session(name=str(payload.get("name") or "") or "Browser recording",
                                            fidelity=9, source=f"{browser}-extension")
                if started.get("ok"):
                    self.ext_sessions[str(ext_session)] = started["id"]
            return
        if kind == "session.stop":
            flow_id = self.ext_sessions.pop(str(ext_session), None)
            status = eng.get_status()
            if flow_id and status.get("recording") and status.get("id") == flow_id and status.get("source", "").endswith("-extension"):
                eng.stop_session()
            return
        if kind == "har.entry":
            entry = dict(payload)
            entry.setdefault("_browser", browser)
            entry.setdefault("_transport", "extension")
            eng.ingest_har_entry(entry)
            return
        if kind.startswith("browser.") or kind in ("har.complete", "recorder.error"):
            event_kind = str(payload.get("kind") or kind) if kind == "browser.action" else kind
            event_payload = {k: v for k, v in payload.items() if k not in ("kind", "entries", "pages")}
            if kind == "har.complete":
                event_payload = {"creator": payload.get("creator")}
            event_payload["browser"] = browser
            eng.record_browser_event(event_kind, event_payload, occurred_at)
