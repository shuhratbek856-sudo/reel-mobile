"""Terminal styling + a small design system for the CLI.

Highlights
----------
* Cross-platform colour without third-party packages (Windows VT via ``ctypes``).
* **Display-width aware** box/alignment helpers: ANSI escape codes and wide
  (CJK / emoji) glyphs are measured correctly, so borders never drift.
* A single, consistent palette so every screen shares the same visual language.
"""

from __future__ import annotations

import os
import platform
import re
import sys
import unicodedata

_ANSI_ENABLED = False
_STREAMS_CONFIGURED = False
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


# --------------------------------------------------------------------------- #
#  Stream / ANSI setup
# --------------------------------------------------------------------------- #
def configure_streams() -> None:
    """Force UTF-8 output so glyphs never crash a legacy (cp1251) console."""
    global _STREAMS_CONFIGURED
    if _STREAMS_CONFIGURED:
        return
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            pass
    _STREAMS_CONFIGURED = True


def enable_ansi() -> bool:
    global _ANSI_ENABLED
    configure_streams()
    if _ANSI_ENABLED:
        return True
    if os.environ.get("NO_COLOR"):
        return False
    if platform.system() == "Windows":
        try:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            for handle_id in (-11, -12):  # stdout, stderr
                handle = kernel32.GetStdHandle(handle_id)
                mode = ctypes.c_uint32()
                if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
                    kernel32.SetConsoleMode(handle, mode.value | 0x0004)
            _ANSI_ENABLED = True
        except Exception:
            _ANSI_ENABLED = False
    else:
        _ANSI_ENABLED = sys.stdout.isatty() or bool(os.environ.get("FORCE_COLOR"))
    return _ANSI_ENABLED


# --------------------------------------------------------------------------- #
#  Palette (single source of truth)
# --------------------------------------------------------------------------- #
class Code:
    RESET = "\033[0m"
    BOLD = "\033[1m"
    DIM = "\033[2m"
    ITALIC = "\033[3m"
    UNDERLINE = "\033[4m"

    FG_RED = "\033[31m"
    FG_GREEN = "\033[32m"
    FG_YELLOW = "\033[33m"
    FG_BLUE = "\033[34m"
    FG_MAGENTA = "\033[35m"
    FG_CYAN = "\033[36m"
    FG_WHITE = "\033[37m"
    FG_BRIGHT_CYAN = "\033[96m"
    FG_BRIGHT_GREEN = "\033[92m"
    FG_BRIGHT_YELLOW = "\033[93m"
    FG_BRIGHT_MAGENTA = "\033[95m"


BORDER = (Code.FG_BRIGHT_CYAN,)
TITLE = (Code.FG_BRIGHT_GREEN, Code.BOLD)
ACCENT = (Code.FG_BRIGHT_MAGENTA, Code.BOLD)
SUCCESS = (Code.FG_BRIGHT_GREEN, Code.BOLD)
WARN = (Code.FG_BRIGHT_YELLOW, Code.BOLD)
ERROR = (Code.FG_RED, Code.BOLD)
MUTED = (Code.DIM,)


# --------------------------------------------------------------------------- #
#  Text measurement (ANSI- & width-aware)
# --------------------------------------------------------------------------- #
def strip_ansi(text: str) -> str:
    return _ANSI_RE.sub("", text or "")


def _char_width(ch: str) -> int:
    if unicodedata.combining(ch):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


def dwidth(text: str) -> int:
    """Visible column width (ignores ANSI, counts wide glyphs as 2)."""
    return sum(_char_width(c) for c in strip_ansi(text))


def pad(text: str, width: int, align: str = "left") -> str:
    """Pad ``text`` to ``width`` display columns. Styled text stays aligned."""
    gap = width - dwidth(text)
    if gap <= 0:
        return text
    if align == "center":
        left = gap // 2
        return " " * left + text + " " * (gap - left)
    if align == "right":
        return " " * gap + text
    return text + " " * gap


def truncate(text: str, width: int, ellipsis: str = "…") -> str:
    if dwidth(text) <= width:
        return text
    target = width - dwidth(ellipsis)
    out, used = "", 0
    for ch in text:
        w = _char_width(ch)
        if used + w > target:
            break
        out += ch
        used += w
    return out + ellipsis


# --------------------------------------------------------------------------- #
#  Paint helpers
# --------------------------------------------------------------------------- #
def paint(text: str, *codes: str) -> str:
    if not (_ANSI_ENABLED and codes):
        return text
    return "".join(codes) + text + Code.RESET


def ok(text: str) -> str:
    return paint(text, *SUCCESS)


def warn(text: str) -> str:
    return paint(text, *WARN)


def err(text: str) -> str:
    return paint(text, *ERROR)


def info(text: str) -> str:
    return paint(text, *BORDER)


def accent(text: str) -> str:
    return paint(text, *ACCENT)


def muted(text: str) -> str:
    return paint(text, *MUTED)


def bold(text: str) -> str:
    return paint(text, Code.BOLD)


# --------------------------------------------------------------------------- #
#  Box / panel renderer
# --------------------------------------------------------------------------- #
def box(content_lines, width: int = 60, *, border=BORDER, align: str = "center") -> str:
    """Render a rounded panel. ``content_lines`` may contain styled text."""
    inner = width - 2  # columns between the two vertical borders
    top = "╭" + "─" * inner + "╮"
    bot = "╰" + "─" * inner + "╯"
    out = [paint(top, *border)]
    for line in content_lines:
        body = pad(line, inner - 2, align)
        out.append(paint("│", *border) + " " + body + " " + paint("│", *border))
    out.append(paint(bot, *border))
    return "\n".join(out)


def section(label: str, width: int = 60) -> str:
    """A labelled rule used to separate blocks of output."""
    label = f" {label} "
    line = "─" * max(0, width - dwidth(label))
    return paint("╭", *BORDER) + paint(label, *ACCENT) + paint(line + "╮", *BORDER)


def hr(char: str = "─", width: int = 60) -> str:
    return paint(char * width, *MUTED)


def kv(key: str, value: str, key_w: int = 24) -> str:
    return "  " + muted(pad(key, key_w)) + value


def clear_screen() -> None:
    os.system("cls" if platform.system() == "Windows" else "clear")


# --------------------------------------------------------------------------- #
#  Banner
# --------------------------------------------------------------------------- #
def banner(version: str) -> str:
    title = paint("VIDEO  DOWNLOADER", *TITLE)
    sub = paint(f"yt-dlp powered   ·   v{version}   ·   local", *MUTED)
    return box([title, "", sub], width=60)
