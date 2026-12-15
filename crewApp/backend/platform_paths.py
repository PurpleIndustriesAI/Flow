"""Platform aware paths shared by the Flow engine and MCP process."""
from __future__ import annotations

import os
import sys
from pathlib import Path


def data_base() -> Path:
    """Use the per user data directory, with an explicit override for tests."""
    override = os.environ.get("FLOW_DATA_ROOT")
    if override:
        path = Path(override).expanduser()
        if not path.is_absolute():
            raise ValueError("FLOW_DATA_ROOT must be absolute")
        return path
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support"
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg and Path(xdg).is_absolute():
        return Path(xdg)
    return Path.home() / ".local" / "share"


def flow_root() -> Path:
    return data_base() / "flow"
