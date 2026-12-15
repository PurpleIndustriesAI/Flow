"""HAR network capture engine supporting Chrome DevTools Protocol and WebDriver BiDi.

Produces valid HAR 1.2 archives with sensitive credential redaction,
multi-browser attach, and honest readiness reporting.
"""

from __future__ import annotations

import asyncio
import json
import re
import threading
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REDACTED = "[REDACTED]"

SENSITIVE_HEADERS = {
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "api-key",
    "x-auth-token",
    "x-csrf-token",
    "x-xsrf-token",
}

SENSITIVE_KEY_PATTERN = re.compile(
    r"(token|secret|password|passwd|pwd|authorization|auth|session|api[-_]?key|access[-_]?key|refresh[-_]?token|code)",
    re.IGNORECASE,
)

COMMON_DEBUG_PORTS = [9222, 9223, 9224, 9225, 9226, 7900, 7901, 21222]


def is_sensitive_name(name: str) -> bool:
    """Return True if a header or query parameter name is sensitive."""
    lower = name.lower()
    if lower in SENSITIVE_HEADERS:
        return True
    if SENSITIVE_KEY_PATTERN.search(lower):
        return True
    squashed = lower.replace("-", "").replace("_", "")
    return "apikey" in squashed or "accesskey" in squashed


def redact_headers(headers: Any, redact: bool = True) -> list[dict[str, str]]:
    """Convert header mapping or list to HAR [{name, value}] shape with redaction."""
    output: list[dict[str, str]] = []
    if isinstance(headers, dict):
        for k, v in headers.items():
            val = str(v) if v is not None else ""
            if redact and is_sensitive_name(k):
                val = REDACTED
            output.append({"name": str(k), "value": val})
    elif isinstance(headers, list):
        for item in headers:
            if isinstance(item, dict):
                k = str(item.get("name", ""))
                val = str(item.get("value", ""))
                if redact and is_sensitive_name(k):
                    val = REDACTED
                output.append({"name": k, "value": val})
    return output


def redact_url(url: str, redact: bool = True) -> str:
    """Redact sensitive query parameter values in a URL."""
    if not redact or not url:
        return url
    try:
        parsed = urllib.parse.urlsplit(url)
        if not parsed.query:
            return url
        params = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
        new_params: list[tuple[str, str]] = []
        for k, v in params:
            new_params.append((k, REDACTED if is_sensitive_name(k) else v))
        new_query = urllib.parse.urlencode(new_params)
        return urllib.parse.urlunsplit(
            (parsed.scheme, parsed.netloc, parsed.path, new_query, parsed.fragment)
        )
    except Exception:
        return url


def parse_query_params(url: str, redact: bool = True) -> list[dict[str, str]]:
    """Extract query parameters into HAR [{name, value}] shape."""
    try:
        parsed = urllib.parse.urlsplit(url)
        if not parsed.query:
            return []
        params = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
        return [
            {"name": k, "value": REDACTED if redact and is_sensitive_name(k) else v}
            for k, v in params
        ]
    except Exception:
        return []


def _redact_json_value(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: (REDACTED if is_sensitive_name(str(k)) else _redact_json_value(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [_redact_json_value(v) for v in value]
    return value


def redact_body(text: str, mime_type: str = "", redact: bool = True) -> str:
    """Redact sensitive JSON keys and form fields in a request or response body (CF-10)."""
    if not redact or not text:
        return text
    mime = (mime_type or "").lower()
    stripped = text.lstrip()
    if "json" in mime or stripped[:1] in ("{", "["):
        try:
            return json.dumps(_redact_json_value(json.loads(text)))
        except ValueError:
            pass
    if "x-www-form-urlencoded" in mime:
        pairs = urllib.parse.parse_qsl(text, keep_blank_values=True)
        return urllib.parse.urlencode([(k, REDACTED if is_sensitive_name(k) else v) for k, v in pairs])
    return text


def create_har_entry(
    request_id: str,
    method: str,
    url: str,
    status: int = 200,
    status_text: str = "OK",
    req_headers: Any = None,
    resp_headers: Any = None,
    mime_type: str = "text/plain",
    body_text: str | None = None,
    body_size: int = 0,
    start_time: float | None = None,
    duration_ms: float = 0.0,
    fidelity_level: int = 9,
    http_version: str = "HTTP/1.1",
    timings: dict[str, float] | None = None,
    post_data: str | None = None,
    post_mime: str = "",
    redirect_url: str = "",
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Create a compliant HAR 1.2 entry from captured network parameters."""
    redact = fidelity_level < 11
    started_iso = (
        datetime.fromtimestamp(start_time or datetime.now(timezone.utc).timestamp(), timezone.utc)
        .isoformat()
    )
    if timings is None:
        timings = {"blocked": 0, "dns": -1, "connect": -1, "send": 0,
                   "wait": max(0.0, float(duration_ms)), "receive": 0, "ssl": -1}
    safe_url = redact_url(url, redact=redact)
    safe_req_headers = redact_headers(req_headers, redact=redact)
    safe_resp_headers = redact_headers(resp_headers, redact=redact)
    query_params = parse_query_params(url, redact=redact)

    content: dict[str, Any] = {
        "size": body_size or len(body_text.encode("utf-8") if body_text else b""),
        "mimeType": mime_type or "application/octet-stream",
    }
    if fidelity_level >= 10 and body_text:
        content["text"] = redact_body(body_text, mime_type, redact=redact)

    request: dict[str, Any] = {
        "method": method.upper() if method else "GET",
        "url": safe_url,
        "httpVersion": http_version,
        "cookies": [],
        "headers": safe_req_headers,
        "queryString": query_params,
        "headersSize": -1,
        "bodySize": len(post_data.encode("utf-8")) if post_data else 0,
    }
    # Request bodies carry form passwords and tokens, so they are kept only at CF-10 and above.
    if post_data and fidelity_level >= 10:
        request["postData"] = {
            "mimeType": post_mime or "application/octet-stream",
            "text": redact_body(post_data, post_mime, redact=redact),
        }

    entry: dict[str, Any] = {
        "_requestId": request_id,
        "startedDateTime": started_iso,
        "time": max(0.0, float(duration_ms)),
        "request": request,
        "response": {
            "status": int(status),
            "statusText": status_text or ("OK" if status == 200 else ""),
            "httpVersion": http_version,
            "cookies": [],
            "headers": safe_resp_headers,
            "content": content,
            "redirectURL": redact_url(redirect_url, redact=redact),
            "headersSize": -1,
            "bodySize": content["size"],
        },
        "cache": {},
        "timings": timings,
    }
    if extra:
        entry.update(extra)
    return entry


def translate_cdp_to_har_entry(
    event_dict: dict[str, Any], fidelity_level: int = 9
) -> dict[str, Any] | None:
    """Translate raw or coalesced CDP event parameters into a HAR entry."""
    req = event_dict.get("request", {})
    resp = event_dict.get("response", {})
    url = req.get("url") or event_dict.get("url", "")
    if not url:
        return None

    request_id = event_dict.get("requestId", str(id(event_dict)))
    method = req.get("method") or event_dict.get("method", "GET")
    status = resp.get("status") or event_dict.get("status", 200)
    status_text = resp.get("statusText") or event_dict.get("statusText", "OK")
    req_headers = req.get("headers") or event_dict.get("req_headers", {})
    resp_headers = resp.get("headers") or event_dict.get("resp_headers", {})
    mime_type = resp.get("mimeType") or event_dict.get("mimeType", "text/html")
    body_size = resp.get("encodedDataLength") or event_dict.get("body_size", 0)
    duration_ms = event_dict.get("duration_ms", 15.0)

    return create_har_entry(
        request_id=request_id,
        method=method,
        url=url,
        status=status,
        status_text=status_text,
        req_headers=req_headers,
        resp_headers=resp_headers,
        mime_type=mime_type,
        body_size=body_size,
        duration_ms=duration_ms,
        fidelity_level=fidelity_level,
    )


def translate_bidi_to_har_entry(
    bidi_event: dict[str, Any], fidelity_level: int = 9
) -> dict[str, Any] | None:
    """Translate WebDriver BiDi network events (Firefox) into a HAR entry."""
    params = bidi_event.get("params", bidi_event)
    req = params.get("request", {})
    resp = params.get("response", {})

    url = req.get("url") or params.get("url", "")
    if not url:
        return None

    request_id = req.get("request") or params.get("context", str(id(bidi_event)))
    method = req.get("method", "GET")
    status = resp.get("status", 200)
    status_text = resp.get("statusText", "OK")

    # BiDi headers are typically list of dicts: [{"name": ..., "value": {"type": "string", "value": ...}}]
    req_headers: list[dict[str, str]] = []
    for h in req.get("headers", []):
        name = h.get("name", "")
        v = h.get("value", "")
        val_str = v.get("value", "") if isinstance(v, dict) else str(v)
        req_headers.append({"name": name, "value": val_str})

    resp_headers: list[dict[str, str]] = []
    for h in resp.get("headers", []):
        name = h.get("name", "")
        v = h.get("value", "")
        val_str = v.get("value", "") if isinstance(v, dict) else str(v)
        resp_headers.append({"name": name, "value": val_str})

    mime_type = resp.get("mimeType", "text/html")
    body_size = resp.get("bytesReceived", 0)

    return create_har_entry(
        request_id=request_id,
        method=method,
        url=url,
        status=status,
        status_text=status_text,
        req_headers=req_headers,
        resp_headers=resp_headers,
        mime_type=mime_type,
        body_size=body_size,
        duration_ms=25.0,
        fidelity_level=fidelity_level,
    )


def build_har_archive(
    entries: list[dict[str, Any]], title: str = "Flow Recording"
) -> dict[str, Any]:
    """Assemble individual HAR entries into a complete HAR 1.2 root JSON."""
    page_id = "page_1"
    now_iso = datetime.now(timezone.utc).isoformat()
    return {
        "log": {
            "version": "1.2",
            "creator": {"name": "Flow", "version": "2.0.0"},
            "browser": {"name": "Flow Multi-Browser Network Monitor", "version": "2.0.0"},
            "pages": [
                {
                    "startedDateTime": now_iso,
                    "id": page_id,
                    "title": title,
                    "pageTimings": {"onContentLoad": -1, "onLoad": -1},
                }
            ],
            "entries": entries,
            "comment": f"Flow network archive with {len(entries)} entries",
        }
    }


def write_har_archive(path: Path, entries: list[dict[str, Any]], title: str = "Flow Recording") -> None:
    """Write complete HAR 1.2 archive to disk."""
    archive = build_har_archive(entries, title=title)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(archive, indent=2), encoding="utf-8")


class HarCaptureSession:
    """Manages background capture of network traffic for an active Flow session."""

    def __init__(self, session_dir: Path, fidelity_level: int = 9):
        self.session_dir = session_dir
        self.fidelity_level = fidelity_level
        self.entries: list[dict[str, Any]] = []
        self.entries_file = session_dir / "har-entries.jsonl"
        self.har_file = session_dir / "network.har"
        self._running = False
        self._task: asyncio.Task | None = None
        self._lock = threading.Lock()

    def start(self) -> None:
        """Start capturing network entries."""
        self._running = True
        self.session_dir.mkdir(parents=True, exist_ok=True)
        if not self.entries_file.exists():
            self.entries_file.write_text("", encoding="utf-8")

    def append_entry(self, entry: dict[str, Any]) -> None:
        """Append an entry in real-time to memory and har-entries.jsonl."""
        line = json.dumps(entry) + "\n"
        with self._lock:
            self.entries.append(entry)
            with open(self.entries_file, "a", encoding="utf-8") as f:
                f.write(line)

    def stop(self, title: str = "Flow Recording") -> int:
        """Stop capturing and write network.har; an empty capture writes no archive."""
        self._running = False
        if self._task and not self._task.done():
            self._task.cancel()
        with self._lock:
            entries = sorted(self.entries, key=lambda e: e.get("startedDateTime", ""))
        # Honest readiness: has_har must not report an empty archive as a capture.
        if entries:
            write_har_archive(self.har_file, entries, title=title)
        return len(entries)
