"""Small, dependency-free helpers used across the package."""

from __future__ import annotations

import os
import re
from datetime import datetime


def ensure_dir(path: str) -> str:
    """Create ``path`` (and parents) if missing and return it."""
    os.makedirs(path, exist_ok=True)
    return path


def format_bytes(num: float | int | None) -> str:
    if not num:
        return "0 B"
    units = ["B", "KB", "MB", "GB", "TB"]
    size = float(num)
    for unit in units:
        if size < 1024 or unit == units[-1]:
            return f"{size:.1f} {unit}" if unit != "B" else f"{int(size)} B"
        size /= 1024
    return f"{size:.1f} TB"


def format_eta(seconds: float | int | None) -> str:
    if seconds is None:
        return "--:--"
    seconds = int(seconds)
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def format_duration(seconds: float | int | None) -> str:
    return format_eta(seconds)


_URL_RE = re.compile(r"^(https?://)\S+", re.IGNORECASE)


def looks_like_url(text: str) -> bool:
    return bool(_URL_RE.match(text.strip()))


def sanitize_console(text: str) -> str:
    """Best-effort strip of characters that break Windows consoles."""
    return (text or "").replace("\x00", "").strip()


def timestamp() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")
