"""Core storage and recording engine for Flow."""

from __future__ import annotations

import ctypes
import json
import os
import shutil
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import browser_capture, builder, har, scripts_store
from .platform_paths import data_base


def get_data_dirs() -> tuple[Path, Path]:
    """Return primary flow directory and legacy listeriaaws directory."""
    base = data_base()
    primary = base / "flow"
    legacy = base / "listeriaaws"
    return primary, legacy


class FlowEngine:
    """Manages flow sessions, recordings, and artifact storage."""

    def __init__(self):
        self.primary_dir, self.legacy_dir = get_data_dirs()
        self.primary_sessions = self.primary_dir / "sessions"
        self.legacy_sessions = self.legacy_dir / "sessions"
        self.primary_scripts = self.primary_dir / "scripts"
        self.legacy_scripts = self.legacy_dir / "scripts"

        self.primary_sessions.mkdir(parents=True, exist_ok=True)
        self.primary_scripts.mkdir(parents=True, exist_ok=True)

        self._lock = threading.Lock()
        self._active_session: dict[str, Any] | None = None
        self._capture_thread: threading.Thread | None = None
        self._har_session: har.HarCaptureSession | None = None
        self._browser_capture: browser_capture.BrowserCapture | None = None
        self._stop_event = threading.Event()
        self._event_lock = threading.Lock()
        # Tests swap this to point HAR discovery at fake browsers; None means real discovery.
        self.port_source = None
        # Set by routes when the extension bridge runs; told about session start and stop.
        self.bridge = None
        self._har_seen: dict[tuple[str, str, int], str] = {}

    def _append_event(self, session_dir: Path, ev: dict[str, Any]) -> None:
        """Append one event to events.jsonl and system-events.jsonl (window and HAR threads share this)."""
        line = json.dumps(ev) + "\n"
        with self._event_lock:
            for name in ("events.jsonl", "system-events.jsonl"):
                with open(session_dir / name, "a", encoding="utf-8") as f:
                    f.write(line)
        with self._lock:
            if self._active_session:
                self._active_session["event_count"] += 1

    @staticmethod
    def _har_key(entry: dict[str, Any]) -> tuple[str, str, int]:
        started = str(entry.get("startedDateTime", ""))
        try:
            ms = int(datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            ms = 0
        req = entry.get("request") or {}
        return (str(req.get("method", "")), str(req.get("url", "")), ms // 5)

    def _on_har_entry(self, entry: dict[str, Any]) -> None:
        har_session = self._har_session
        if har_session is None:
            return
        # A tab can be seen twice (debug port and extension both attached); keep the first copy.
        key = self._har_key(entry)
        transport = entry.get("_transport", "")
        with self._lock:
            seen = self._har_seen.get(key)
            if seen is not None and seen != transport:
                return
            self._har_seen[key] = transport
        har_session.append_entry(entry)
        with self._lock:
            if self._active_session:
                self._active_session["har_entries"] += 1

    def ingest_har_entry(self, entry: dict[str, Any]) -> bool:
        """HAR entry from a browser extension (already redacted by the extension)."""
        if self._har_session is None:
            return False
        self._on_har_entry(entry)
        return True

    def record_browser_event(self, kind: str, payload: dict[str, Any], occurred_at: str | None = None) -> bool:
        with self._lock:
            active = self._active_session
            session_dir = Path(active["dir"]) if active else None
        if session_dir is None:
            return False
        self._append_event(session_dir, {"kind": kind, "timestamp": occurred_at or datetime.now(timezone.utc).isoformat(),
                                         "payload": payload})
        return True

    def get_sessions_roots(self) -> list[Path]:
        """Return available session roots, primary first, legacy second."""
        roots = [self.primary_sessions]
        if self.legacy_sessions.is_dir() and self.legacy_sessions != self.primary_sessions:
            roots.append(self.legacy_sessions)
        return roots

    def get_scripts_roots(self) -> list[Path]:
        """Return available script roots."""
        roots = [self.primary_scripts]
        if self.legacy_scripts.is_dir() and self.legacy_scripts != self.primary_scripts:
            roots.append(self.legacy_scripts)
        return roots

    def find_session_dir(self, flow_id: str) -> Path | None:
        """Locate a session directory across primary and legacy roots."""
        # Sanitize flow_id to prevent path traversal
        clean_id = flow_id.strip()
        if not clean_id or ".." in clean_id or "/" in clean_id or "\\" in clean_id:
            return None
        for root in self.get_sessions_roots():
            candidate = root / clean_id
            if candidate.is_dir() and (candidate / "session.json").exists():
                return candidate
        return None

    def list_flows(self) -> list[dict[str, Any]]:
        """List all recorded flows across sessions directories, newest first."""
        flows: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for root in self.get_sessions_roots():
            if not root.is_dir():
                continue
            try:
                entries = list(root.iterdir())
            except OSError:
                continue

            for dir_entry in entries:
                if not dir_entry.is_dir() or dir_entry.name in seen_ids:
                    continue
                manifest_file = dir_entry / "session.json"
                if not manifest_file.is_file():
                    continue

                try:
                    manifest = json.loads(manifest_file.read_text(encoding="utf-8", errors="replace"))
                except Exception:
                    manifest = {}

                flow_id = manifest.get("id") or dir_entry.name
                seen_ids.add(dir_entry.name)
                seen_ids.add(flow_id)

                # Events and screenshots
                event_count = 0
                events_file = dir_entry / "events.jsonl"
                if events_file.is_file():
                    try:
                        with open(events_file, "r", encoding="utf-8", errors="replace") as f:
                            event_count = sum(1 for line in f if line.strip())
                    except Exception:
                        pass

                screenshot_count = 0
                shots_dir = dir_entry / "screenshots"
                if shots_dir.is_dir():
                    try:
                        screenshot_count = sum(1 for f in shots_dir.iterdir() if f.name.endswith(".png"))
                    except Exception:
                        pass

                has_har = (dir_entry / "network.har").is_file()
                has_list = (dir_entry / "list.md").is_file()
                list_built_at = None
                if has_list:
                    try:
                        mtime = (dir_entry / "list.md").stat().st_mtime
                        list_built_at = datetime.fromtimestamp(mtime, timezone.utc).isoformat()
                    except Exception:
                        pass

                started_at = manifest.get("started_at")
                if not started_at:
                    try:
                        started_at = datetime.fromtimestamp(dir_entry.stat().st_ctime, timezone.utc).isoformat()
                    except Exception:
                        started_at = datetime.now(timezone.utc).isoformat()

                title = manifest.get("title")
                if not title:
                    events = builder.load_events(dir_entry)
                    title = builder.derive_flow_title(events, manifest)

                flows.append({
                    "id": flow_id,
                    "title": title,
                    "list_title": manifest.get("list_title"),
                    "script_title": manifest.get("script_title"),
                    "started_at": started_at,
                    "event_count": event_count,
                    "screenshot_count": screenshot_count,
                    "has_har": has_har,
                    "status": manifest.get("status", "completed"),
                    "has_list": has_list,
                    "list_built_at": list_built_at,
                    "list_edited": (dir_entry / "list-meta.json").exists(),
                    "path": str(dir_entry),
                    "list_path": str(dir_entry / "list.md") if has_list else None,
                })

        flows.sort(key=lambda item: str(item.get("started_at") or ""), reverse=True)
        return flows

    def get_flow(self, flow_id: str) -> dict[str, Any] | None:
        """Get detail of one flow."""
        dir_path = self.find_session_dir(flow_id)
        if not dir_path:
            return None

        manifest_file = dir_path / "session.json"
        flow_file = dir_path / "flow.json"

        manifest = {}
        if manifest_file.is_file():
            try:
                manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
            except Exception:
                pass

        flow_json = None
        if flow_file.is_file():
            try:
                flow_json = json.loads(flow_file.read_text(encoding="utf-8"))
            except Exception:
                pass

        # Find matching flow summary
        flow_info = next((f for f in self.list_flows() if f["id"] == flow_id), None)
        return {
            "flow": flow_info,
            "manifest": manifest,
            "flow_json": flow_json,
            "path": str(dir_path),
        }

    def delete_flow(self, flow_id: str) -> bool:
        """Delete a flow and all its associated artifacts."""
        dir_path = self.find_session_dir(flow_id)
        if not dir_path:
            return False
        try:
            shutil.rmtree(dir_path)
            return True
        except OSError:
            return False

    def rename_flow(self, flow_id: str, new_title: str) -> bool:
        """Update flow title in manifest and flow.json."""
        dir_path = self.find_session_dir(flow_id)
        if not dir_path:
            return False

        clean_title = new_title.strip()
        manifest_file = dir_path / "session.json"
        if manifest_file.is_file():
            try:
                data = json.loads(manifest_file.read_text(encoding="utf-8"))
                data["title"] = clean_title
                manifest_file.write_text(json.dumps(data, indent=2), encoding="utf-8")
            except Exception:
                return False

        flow_file = dir_path / "flow.json"
        if flow_file.is_file():
            try:
                fdata = json.loads(flow_file.read_text(encoding="utf-8"))
                fdata["title"] = clean_title
                flow_file.write_text(json.dumps(fdata, indent=2), encoding="utf-8")
            except Exception:
                pass
        return True

    def list_scripts(self) -> list[dict[str, Any]]:
        """List derived action scripts across scripts roots."""
        scripts: list[dict[str, Any]] = []
        seen: set[str] = set()

        for root in self.get_scripts_roots():
            if not root.is_dir():
                continue
            try:
                files = list(root.glob("*.json"))
            except OSError:
                continue
            for sfile in files:
                if sfile.name in seen:
                    continue
                seen.add(sfile.name)
                try:
                    data = json.loads(sfile.read_text(encoding="utf-8"))
                    scripts.append(data)
                except Exception:
                    continue
        return scripts

    def get_script(self, script_id: str) -> dict[str, Any] | None:
        """Get one script by id."""
        for root in self.get_scripts_roots():
            candidate = root / f"{script_id}.json"
            if candidate.is_file():
                try:
                    return json.loads(candidate.read_text(encoding="utf-8"))
                except Exception:
                    pass
        return None

    def save_script(self, script_data: dict[str, Any]) -> str:
        """Save a script into primary scripts directory."""
        sid = script_data.get("id") or f"script_{uuid.uuid4().hex[:8]}"
        script_data["id"] = sid
        target = self.primary_scripts / f"{sid}.json"
        target.write_text(json.dumps(script_data, indent=2), encoding="utf-8")
        return sid

    def get_status(self) -> dict[str, Any]:
        """Return current recording status."""
        with self._lock:
            if not self._active_session:
                return {
                    "recording": False,
                    "active": False,
                    "bridgeDown": False,
                    "fidelity": 9,
                    "elapsed_seconds": 0,
                    "event_count": 0,
                    "screenshot_count": 0,
                    "har_entries": 0,
                }
            sess = dict(self._active_session)
            capture = self._browser_capture

        if capture is not None:
            sess["har"] = capture.snapshot()
        started = sess.get("started_epoch", time.time())
        elapsed = int(time.time() - started)
        sess["elapsed_seconds"] = elapsed
        sess["recording"] = True
        sess["bridgeDown"] = False
        return sess

    def start_session(self, name: str = "Recorded workflow", fidelity: int = 9, source: str = "flow") -> dict[str, Any]:
        result = self._start_session(name, fidelity, source)
        if result.get("ok") and self.bridge is not None:
            self.bridge.broadcast_session(True, result["id"])
        return result

    def _start_session(self, name: str, fidelity: int, source: str) -> dict[str, Any]:
        """Start a new recording session."""
        with self._lock:
            if self._active_session:
                return {"error": "A recording session is already active"}

            session_id = str(uuid.uuid4())
            session_dir = self.primary_sessions / session_id
            shots_dir = session_dir / "screenshots"
            shots_dir.mkdir(parents=True, exist_ok=True)

            started_iso = datetime.now(timezone.utc).isoformat()
            manifest = {
                "id": session_id,
                "name": name,
                "title": name,
                "started_at": started_iso,
                "status": "recording",
                "fidelity": fidelity,
                "source": source,
            }
            (session_dir / "session.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

            # Initialize HAR capture
            self._har_session = har.HarCaptureSession(session_dir, fidelity_level=fidelity)
            self._har_session.start()

            # Record initial session start event
            start_event = {
                "kind": "session.started",
                "timestamp": started_iso,
                "payload": {"id": session_id, "name": name, "fidelity": fidelity},
            }
            with open(session_dir / "events.jsonl", "w", encoding="utf-8") as f:
                f.write(json.dumps(start_event) + "\n")
            with open(session_dir / "system-events.jsonl", "w", encoding="utf-8") as f:
                f.write(json.dumps(start_event) + "\n")

            self._active_session = {
                "id": session_id,
                "title": name,
                "started_at": started_iso,
                "started_epoch": time.time(),
                "dir": str(session_dir),
                "event_count": 1,
                "screenshot_count": 0,
                "har_entries": 0,
                "fidelity": fidelity,
                "source": source,
            }
            self._har_seen = {}

            self._browser_capture = browser_capture.BrowserCapture(
                sink=self._on_har_entry,
                fidelity=fidelity,
                on_event=lambda kind, payload: self._append_event(session_dir, {
                    "kind": kind,
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "payload": payload,
                }),
                **({"port_source": self.port_source} if self.port_source else {}),
            )

            self._stop_event.clear()
            self._capture_thread = threading.Thread(
                target=self._run_desktop_capture,
                args=(session_dir, self._stop_event),
                daemon=True,
            )
            self._capture_thread.start()
            self._browser_capture.start()

            return {
                "ok": True,
                "id": session_id,
                "status": "recording",
                "dir": str(session_dir),
            }

    def _take_screenshot(self, dest_path: Path) -> bool:
        """Capture screenshot to dest_path using PIL ImageGrab or GDI."""
        try:
            from PIL import ImageGrab
            img = ImageGrab.grab()
            img.save(str(dest_path), format="PNG")
            return True
        except Exception:
            return False

    def _get_active_window(self) -> tuple[str, str]:
        """Return (app_name, window_title) for foreground window on Windows."""
        if os.name != "nt":
            return "Desktop", ""
        try:
            user32 = ctypes.windll.user32
            hwnd = user32.GetForegroundWindow()
            if not hwnd:
                return "Desktop", ""
            length = user32.GetWindowTextLengthW(hwnd)
            buff = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buff, length + 1)
            title = buff.value or ""

            pid = ctypes.c_ulong()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            # Fallback app name
            app = title.split(" - ")[-1] if " - " in title else (title or "Desktop")
            return app.strip()[:64], title[:128]
        except Exception:
            return "Desktop", ""

    def _run_desktop_capture(self, session_dir: Path, stop_event: threading.Event) -> None:
        """Background worker tracking window focus changes and periodic screenshots."""
        shots_dir = session_dir / "screenshots"
        events_file = session_dir / "events.jsonl"
        sys_file = session_dir / "system-events.jsonl"

        last_app, last_title = "", ""
        shot_idx = 1

        # Initial screenshot
        first_shot = shots_dir / f"{shot_idx:06d}.png"
        if self._take_screenshot(first_shot):
            with self._lock:
                if self._active_session:
                    self._active_session["screenshot_count"] += 1
            shot_idx += 1

        while not stop_event.is_set():
            app, title = self._get_active_window()
            if (app != last_app or title != last_title) and (app or title):
                last_app, last_title = app, title
                now_iso = datetime.now(timezone.utc).isoformat()
                shot_name = f"{shot_idx:06d}.png"
                shot_path = shots_dir / shot_name
                took_shot = self._take_screenshot(shot_path)
                if took_shot:
                    shot_idx += 1
                    with self._lock:
                        if self._active_session:
                            self._active_session["screenshot_count"] += 1

                ev = {
                    "kind": "desktop.window_focus",
                    "timestamp": now_iso,
                    "screenshot": f"screenshots/{shot_name}" if took_shot else None,
                    "payload": {
                        "app": app,
                        "window_title": title,
                        "title": title,
                    },
                }
                try:
                    self._append_event(session_dir, ev)
                except OSError:
                    pass

            stop_event.wait(0.5)

    def stop_session(self) -> dict[str, Any]:
        """Stop active session and finalize all artifacts."""
        with self._lock:
            if not self._active_session:
                return {"error": "No active recording session"}
            session_data = dict(self._active_session)
            self._active_session = None

        self._stop_event.set()
        if self._capture_thread and self._capture_thread.is_alive():
            self._capture_thread.join(timeout=2.0)

        session_dir = Path(session_data["dir"])
        if self.bridge is not None and self.bridge.broadcast_session(False, session_data["id"]):
            # Extensions flush their last har.entry messages after session.stopped; give them a moment.
            time.sleep(1.5)

        # Detach browsers first: that flushes their in-flight requests into the HAR session.
        har_report: dict[str, Any] = {}
        if self._browser_capture:
            self._browser_capture.stop()
            har_report = self._browser_capture.snapshot()
            self._browser_capture = None

        now_iso = datetime.now(timezone.utc).isoformat()
        try:
            self._append_event(session_dir, {
                "kind": "session.stopped",
                "timestamp": now_iso,
                "payload": {"id": session_data["id"]},
            })
        except OSError:
            pass

        har_count = 0
        if self._har_session:
            har_count = self._har_session.stop(title=session_data["title"])
            self._har_session = None
        har_report["entries"] = har_count
        (session_dir / "har-capture.json").write_text(json.dumps(har_report, indent=2), encoding="utf-8")

        # Build list.md and flow.json
        builder.build_list(session_dir, "standard")

        # Update manifest
        manifest_file = session_dir / "session.json"
        manifest: dict[str, Any] = {}
        if manifest_file.is_file():
            try:
                manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
            except Exception:
                pass

        manifest["status"] = "completed"
        manifest["stopped_at"] = now_iso
        manifest["har_entries"] = har_count
        manifest["har_browsers"] = [b["browser"] for b in har_report.get("browsers", [])]
        events = builder.load_events(session_dir)
        derived_title = builder.derive_flow_title(events, manifest)
        manifest["title"] = derived_title
        manifest_file.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

        return {
            "ok": True,
            "id": session_data["id"],
            "title": derived_title,
            "status": "completed",
            "har_entries": har_count,
            "har_browsers": manifest["har_browsers"],
            "har_advice": "" if har_count else har_report.get("advice", ""),
        }
