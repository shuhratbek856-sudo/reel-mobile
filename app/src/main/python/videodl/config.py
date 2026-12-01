"""Configuration handling.

Resolution order (later wins): built-in defaults  ->  ``config/settings.json``.
The settings file is created automatically on first run, so the app always has
a place for the user to tweak behaviour without editing code.
"""

from __future__ import annotations

import json
import os
import ntpath
import re
import sys
from dataclasses import asdict, dataclass, field
from typing import Optional

# ---- Project layout ---------------------------------------------------------
PKG_DIR = os.path.dirname(os.path.abspath(__file__))          # ...\src\videodl
SRC_DIR = os.path.dirname(PKG_DIR)                            # ...\src
PROJECT_ROOT = os.path.dirname(SRC_DIR)                       # ...\VideoDownloader

_env_data_root = os.environ.get("REEL_DATA_DIR", "").strip()
if _env_data_root:
    # Android (Chaquopy): there is no APPDATA and expanduser("~") may not be
    # writable, so the Java layer passes a private data dir and everything
    # (config/, data/, logs/) derives from it.
    USER_DATA_ROOT = os.path.join(_env_data_root, "videodl")
    CONFIG_DIR = os.path.join(USER_DATA_ROOT, "config")
    DATA_DIR = os.path.join(USER_DATA_ROOT, "data")
    LOG_DIR = os.path.join(USER_DATA_ROOT, "logs")
elif getattr(sys, "frozen", False):
    # A PyInstaller build extracts code into a temporary directory. Keep the
    # user's settings/history in a stable, writable location instead.
    _appdata = os.environ.get("APPDATA") or os.path.expanduser("~")
    USER_DATA_ROOT = os.path.join(_appdata, "Reel")
    # Installs made before the rename must not lose settings or history.
    _legacy_root = os.path.join(_appdata, "VideoDownloader")
    if not os.path.isdir(USER_DATA_ROOT) and os.path.isdir(_legacy_root):
        USER_DATA_ROOT = _legacy_root
    CONFIG_DIR = os.path.join(USER_DATA_ROOT, "config")
    DATA_DIR = os.path.join(USER_DATA_ROOT, "data")
    LOG_DIR = os.path.join(USER_DATA_ROOT, "logs")
else:
    CONFIG_DIR = os.path.join(PROJECT_ROOT, "config")
    DATA_DIR = os.path.join(PROJECT_ROOT, "data")
    LOG_DIR = os.path.join(PROJECT_ROOT, "logs")
SETTINGS_PATH = os.path.join(CONFIG_DIR, "settings.json")

_env_download_dir = os.environ.get("REEL_DOWNLOAD_DIR", "").strip()
DEFAULT_DOWNLOAD_DIR = _env_download_dir or r"D:\Downloads"


@dataclass
class Settings:
    download_dir: str = DEFAULT_DOWNLOAD_DIR
    default_preset: str = "best"
    filename_template: str = "%(title)s [%(id)s].%(ext)s"
    create_subfolders_by_site: bool = False
    windows_safe_filenames: bool = True
    ignore_existing: bool = True
    write_thumbnail: bool = False
    write_info_json: bool = False
    retries: int = 3
    concurrent_fragments: int = 4
    http_chunk_size: str = "10M"
    noplaylist: bool = True
    cookiefile: str = ""
    cookiesfrombrowser: str = ""
    proxy: str = ""
    user_agent: str = ""
    extra_ydl_opts: dict = field(default_factory=dict)

    # ---- derived helpers ---------------------------------------------------
    def resolved_download_dir(self, extractor_key: Optional[str] = None) -> str:
        base = self.download_dir or DEFAULT_DOWNLOAD_DIR
        if self.create_subfolders_by_site and extractor_key:
            # Keep Windows-style configured paths stable when unit tests or
            # metadata tooling run on a non-Windows host.
            if re.match(r"^[A-Za-z]:[\\/]", base):
                return ntpath.join(base, extractor_key)
            return os.path.join(base, extractor_key)
        return base

    def outtmpl(self) -> str:
        return self.filename_template


def _coerce(data: dict) -> Settings:
    """Build Settings from a dict, ignoring unknown keys."""
    valid = Settings.__dataclass_fields__
    clean = {k: v for k, v in data.items() if k in valid}
    return Settings(**clean)


def load_settings() -> Settings:
    os.makedirs(CONFIG_DIR, exist_ok=True)
    os.makedirs(DATA_DIR, exist_ok=True)
    os.makedirs(LOG_DIR, exist_ok=True)

    defaults = asdict(Settings())
    if os.path.exists(SETTINGS_PATH):
        try:
            with open(SETTINGS_PATH, "r", encoding="utf-8") as fh:
                stored = json.load(fh)
            merged = {**defaults, **stored}
        except (json.JSONDecodeError, OSError):
            merged = defaults
    else:
        merged = defaults
        save_settings(_coerce(merged))
    return _coerce(merged)


def save_settings(settings: Settings) -> str:
    os.makedirs(CONFIG_DIR, exist_ok=True)
    with open(SETTINGS_PATH, "w", encoding="utf-8") as fh:
        json.dump(asdict(settings), fh, indent=2, ensure_ascii=False)
    return SETTINGS_PATH
