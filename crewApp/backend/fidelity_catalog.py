"""Capture fidelity levels (CF-1 through CF-11) for Flow."""

from __future__ import annotations

from typing import Any

MIN_LEVEL = 1
MAX_LEVEL = 11
DEFAULT_LEVEL = 9
CONFIRM_FROM_LEVEL = 11

_LEVEL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "level": 1,
        "id": "CF-1",
        "name": "Essential steps",
        "summary": "Clicks, screenshots, window changes, browser steps, and mouse drags.",
        "adds": "Clicks, screenshots, window focus, browser interactions, drags.",
        "records": "User actions and UI state changes.",
        "withholds": "Scrolls, typing, continuous cursor positions, network traffic.",
        "requires_confirmation": False,
    },
    {
        "level": 2,
        "id": "CF-2",
        "name": "Scroll gestures",
        "summary": "Adds scroll tracking and page offsets.",
        "adds": "Wheel scrolls, scroll bar drags, page displacement.",
        "records": "Scroll directions, amounts, and targets.",
        "withholds": "Typing, cursor positions, network traffic.",
        "requires_confirmation": False,
    },
    {
        "level": 3,
        "id": "CF-3",
        "name": "Shortcut keys & pauses",
        "summary": "Adds named keyboard shortcuts and typing pauses.",
        "adds": "Shortcuts (Ctrl+C, Alt+Tab), pacing pauses between inputs.",
        "records": "Modifier combinations and pacing.",
        "withholds": "Raw text content, cursor stream, network traffic.",
        "requires_confirmation": False,
    },
    {
        "level": 4,
        "id": "CF-4",
        "name": "Key stream identities",
        "summary": "Adds raw key press identities without characters.",
        "adds": "Key codes and press durations without character values.",
        "records": "Keystroke sequence timing.",
        "withholds": "Typed character content, cursor stream, network traffic.",
        "requires_confirmation": False,
    },
    {
        "level": 5,
        "id": "CF-5",
        "name": "Continuous cursor",
        "summary": "Adds continuous mouse movement sampling.",
        "adds": "Mouse trajectory samples and hover durations.",
        "records": "Cursor movement paths.",
        "withholds": "Typed text, network traffic.",
        "requires_confirmation": False,
    },
    {
        "level": 6,
        "id": "CF-6",
        "name": "Process detail",
        "summary": "Adds complete window and process metadata.",
        "adds": "Process executable paths, window titles, module names.",
        "records": "Full OS window context.",
        "withholds": "Private window details, network traffic.",
        "requires_confirmation": False,
    },
    {
        "level": 7,
        "id": "CF-7",
        "name": "Complete URLs",
        "summary": "Adds full URL query strings and fragments.",
        "adds": "Query parameters, anchor fragments, path segments.",
        "records": "Complete navigation destinations.",
        "withholds": "Sensitive credentials in queries, network traffic.",
        "requires_confirmation": False,
    },
    {
        "level": 8,
        "id": "CF-8",
        "name": "Network metadata",
        "summary": "Network capture begins: host connections and request metadata.",
        "adds": "HTTP methods, statuses, URLs, timestamps, durations.",
        "records": "HAR archive metadata.",
        "withholds": "Headers, request and response bodies.",
        "requires_confirmation": False,
    },
    {
        "level": 9,
        "id": "CF-9",
        "name": "Network headers & typed text",
        "summary": "Request/response headers, browser capture, typed text.",
        "adds": "HTTP headers, MIME types, text input fields.",
        "records": "Standard HAR entries with redacted credentials.",
        "withholds": "Authentication tokens, cookies, passwords, response bodies.",
        "requires_confirmation": False,
    },
    {
        "level": 10,
        "id": "CF-10",
        "name": "Response bodies",
        "summary": "Request and response bodies, excluding credentials.",
        "adds": "JSON, HTML, and text response payloads up to 1 MB.",
        "records": "Full response content with sensitive field redaction.",
        "withholds": "Login credentials, secret keys, passwords.",
        "requires_confirmation": False,
    },
    {
        "level": 11,
        "id": "CF-11",
        "name": "Unrestricted full capture",
        "summary": "Unrestricted: credentials, auth headers, cookies, hashes.",
        "adds": "Authorization headers, session cookies, raw tokens, binary bodies.",
        "records": "Raw traffic verbatim with nothing withheld.",
        "withholds": "Nothing withheld.",
        "requires_confirmation": True,
    },
]


def get_catalog() -> list[dict[str, Any]]:
    """Return the complete CF-1 through CF-11 fidelity catalog."""
    return [dict(item) for item in _LEVEL_DEFINITIONS]


def get_level(level: int) -> dict[str, Any]:
    """Retrieve catalog definition for a given level (clamped 1-11)."""
    clamped = max(MIN_LEVEL, min(level, MAX_LEVEL))
    return dict(_LEVEL_DEFINITIONS[clamped - 1])
