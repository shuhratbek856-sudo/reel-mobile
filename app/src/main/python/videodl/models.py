"""Typed data containers shared by the CLI, engine and history store."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional


@dataclass
class DownloadRequest:
    """One unit of work handed to :class:`videodl.engine.DownloadEngine`."""

    url: str
    preset: str = "best"
    dest: Optional[str] = None
    filename_template: Optional[str] = None
    playlist: bool = False
    extra_opts: dict = field(default_factory=dict)


@dataclass
class MediaProbe:
    """Lightweight metadata gathered before a download starts."""

    url: str
    title: str = "Unknown"
    extractor: str = ""
    uploader: str = ""
    duration: Optional[float] = None
    is_playlist: bool = False
    n_entries: Optional[int] = None
    resolution: str = ""
    thumbnail: Optional[str] = None
    available_heights: list[int] = field(default_factory=list)
    description: str = ""
    is_live: bool = False
    chapters: list = field(default_factory=list)


@dataclass
class DownloadResult:
    """Outcome of a completed (or failed) download."""

    url: str
    status: str  # "ok" | "error" | "skipped"
    preset: str = "best"
    title: str = ""
    filepath: Optional[str] = None
    size_bytes: Optional[int] = None
    duration: Optional[float] = None
    error: Optional[str] = None
    created_at: str = ""

    @property
    def success(self) -> bool:
        return self.status == "ok"
