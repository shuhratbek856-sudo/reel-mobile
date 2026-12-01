"""A live, styled progress bar rendered from ``yt-dlp`` progress hooks."""

from __future__ import annotations

import os
import sys
from typing import Callable, Optional

from . import console
from .console import Code, paint
from .utils import format_bytes, format_eta

BAR_WIDTH = 26
FILL = "█"
EMPTY = "░"
_SPINNER = "⠋⠙⠸⠼⠴⠦⠧⠇⠏"


class ProgressReporter:
    """Callable handed to yt-dlp as ``progress_hooks``.

    Draws one in-place line while downloading, then a tidy status line on
    completion. Width math is ANSI-aware so the ``\\r`` erase is always exact.
    """

    def __init__(self, enabled: bool = True, callback: Optional[Callable[[dict], None]] = None) -> None:
        self.enabled = enabled and sys.stdout.isatty()
        self.callback = callback
        self._last = 0
        self._spin = 0
        self.filename: Optional[str] = None

    # -- yt-dlp hook ---------------------------------------------------------
    def __call__(self, d: dict) -> None:
        status = d.get("status")
        # Preserve the last produced filename even when stdout is not a TTY.
        # Desktop clients subscribe through callback and must never be forced to
        # parse terminal output to get live progress events.
        if status == "finished":
            self.filename = d.get("filename")
        if self.callback is not None:
            try:
                self.callback(dict(d))
            except Exception:
                # UI observers must not break yt-dlp's download pipeline.
                pass
        if not self.enabled:
            return
        if status == "downloading":
            self._render_downloading(d)
        elif status == "finished":
            self._clear()
            self._spin = 0
            self._render_processing()
        elif status == "error":
            self._clear()
            print("  " + console.err("✖") + "  " + console.err("Yuklashda xatolik."))

    # -- internals -----------------------------------------------------------
    def _label(self, d: dict) -> str:
        fn = d.get("filename") or ""
        return console.muted(console.truncate(os.path.basename(fn) or "yuklanmoqda", 22))

    def _render_downloading(self, d: dict) -> None:
        downloaded = d.get("downloaded_bytes") or 0
        total = d.get("total_bytes") or d.get("total_bytes_estimate")
        speed = d.get("speed")
        eta = d.get("eta")

        if total:
            frac = max(0.0, min(1.0, downloaded / total))
            filled = int(round(BAR_WIDTH * frac))
            bar = paint(FILL * filled, *console.SUCCESS) + \
                console.muted(EMPTY * (BAR_WIDTH - filled))
            pct = paint(f"{frac * 100:5.1f}%", Code.BOLD)
            line = (f"  {self._label(d)}  {bar}  {pct}  "
                    f"{console.muted(format_bytes(downloaded) + '/' + format_bytes(total))}  "
                    f"{console.info((format_bytes(speed) if speed else '--') + '/s')}  "
                    f"{console.muted('ETA ' + format_eta(eta))}")
        else:
            self._spin = (self._spin + 1) % len(_SPINNER)
            dot = paint(_SPINNER[self._spin], *console.BORDER)
            line = (f"  {self._label(d)}  {dot}  {console.muted(format_bytes(downloaded))}  "
                    f"{console.info((format_bytes(speed) if speed else '--') + '/s')}")
        self._write(line)

    def _render_processing(self) -> None:
        self._spin = (self._spin + 1) % len(_SPINNER)
        dot = paint(_SPINNER[self._spin], *console.BORDER)
        line = f"  {dot}  " + console.info("Birlashtirilmoqda / konvert qilinmoqda…")
        self._write(line)

    def _write(self, line: str) -> None:
        w = console.dwidth(line)
        extra = max(0, self._last - w)
        sys.stdout.write("\r" + line + " " * extra)
        sys.stdout.flush()
        self._last = w

    def _clear(self) -> None:
        if self._last:
            sys.stdout.write("\r" + " " * self._last + "\r")
            sys.stdout.flush()
            self._last = 0


def print_result_line(title: str, path: str, size: Optional[int]) -> None:
    print("  " + console.ok("✔ Tamom") + f"  {title}")
    print("  " + console.muted(f"→ {path}  ({format_bytes(size)})"))
