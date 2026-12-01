"""SQLite-backed download history (standard library only)."""

from __future__ import annotations

import os
import sqlite3
from typing import List, Optional

from . import config
from .models import DownloadResult

DB_PATH = os.path.join(config.DATA_DIR, "history.db")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS downloads (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    url         TEXT    NOT NULL,
    title       TEXT,
    preset      TEXT,
    status      TEXT,
    filepath    TEXT,
    size_bytes  INTEGER,
    duration    REAL,
    error       TEXT,
    created_at  TEXT    DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads (created_at DESC);
"""


class HistoryStore:
    def __init__(self, path: str = DB_PATH) -> None:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.path = path
        self._conn = sqlite3.connect(path)
        self._conn.row_factory = sqlite3.Row
        self._conn.executescript(_SCHEMA)
        self._conn.commit()

    def record(self, result: DownloadResult) -> int:
        cur = self._conn.execute(
            """INSERT INTO downloads
               (url, title, preset, status, filepath, size_bytes, duration, error, created_at)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (
                result.url,
                result.title,
                result.preset,
                result.status,
                result.filepath,
                result.size_bytes,
                result.duration,
                result.error,
                result.created_at or None,
            ),
        )
        self._conn.commit()
        return int(cur.lastrowid)

    def recent(self, limit: int = 20) -> List[sqlite3.Row]:
        cur = self._conn.execute(
            "SELECT * FROM downloads ORDER BY id DESC LIMIT ?", (int(limit),)
        )
        return cur.fetchall()

    def already_downloaded_ok(self, url: str) -> bool:
        cur = self._conn.execute(
            "SELECT 1 FROM downloads WHERE url = ? AND status = 'ok' LIMIT 1", (url,)
        )
        return cur.fetchone() is not None

    def stats(self) -> dict:
        total = self._conn.execute("SELECT COUNT(*) FROM downloads").fetchone()[0]
        ok = self._conn.execute(
            "SELECT COUNT(*) FROM downloads WHERE status='ok'"
        ).fetchone()[0]
        failed = self._conn.execute(
            "SELECT COUNT(*) FROM downloads WHERE status='error'"
        ).fetchone()[0]
        size = self._conn.execute(
            "SELECT COALESCE(SUM(size_bytes),0) FROM downloads WHERE status='ok'"
        ).fetchone()[0]
        return {"total": total, "ok": ok, "failed": failed, "size_bytes": int(size)}

    def clear(self) -> None:
        self._conn.execute("DELETE FROM downloads")
        self._conn.commit()

    def close(self) -> None:
        try:
            self._conn.close()
        except Exception:
            pass
