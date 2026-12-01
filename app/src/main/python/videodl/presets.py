"""Download presets.

Each preset describes how ``yt-dlp`` should pick formats and whether to run a
post-processor (e.g. audio extraction). New presets can be added here without
touching the engine.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional


@dataclass
class Preset:
    key: str
    label: str
    kind: str = "video"  # "video" | "audio"
    format: str = "bv*+ba/b"
    merge_to_mp4: bool = True
    audio_format: Optional[str] = None  # when kind == "audio"
    height: Optional[int] = None
    description: str = ""
    postprocessors: List[dict] = field(default_factory=list)

    def ydl_opts(self) -> dict:
        """Translate the preset into a partial ``yt-dlp`` options dict."""
        opts: dict = {"format": self.format}
        if self.kind == "audio":
            opts["noplaylist"] = True
            opts["postprocessors"] = [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": self.audio_format or "mp3",
                    "preferredquality": "0",
                }
            ]
        elif self.merge_to_mp4:
            opts["merge_output_format"] = "mp4"
        if self.postprocessors:
            opts.setdefault("postprocessors", [])
            opts["postprocessors"].extend(self.postprocessors)
        return opts


_PRESETS: Dict[str, Preset] = {
    "best": Preset(
        key="best",
        label="Eng yuqori sifat",
        format="bv*+ba/b",
        description="Mavjud eng yaxshi video + audio",
    ),
    "2160": Preset(
        key="2160",
        label="4K (2160p)",
        format="bv*[height<=2160]+ba/b[height<=2160]/b",
        height=2160,
        description="Ultra HD",
    ),
    "1440": Preset(
        key="1440",
        label="2K (1440p)",
        format="bv*[height<=1440]+ba/b[height<=1440]/b",
        height=1440,
        description="Quad HD",
    ),
    "1080": Preset(
        key="1080",
        label="Full HD (1080p)",
        format="bv*[height<=1080]+ba/b[height<=1080]/b",
        height=1080,
        description="Standart yuqori sifat",
    ),
    "720": Preset(
        key="720",
        label="HD (720p)",
        format="bv*[height<=720]+ba/b[height<=720]/b",
        height=720,
        description="Yengil va aniq",
    ),
    "480": Preset(
        key="480",
        label="SD (480p)",
        format="bv*[height<=480]+ba/b[height<=480]/b",
        height=480,
        description="Tez, kam hajmli",
    ),
    "mp3": Preset(
        key="mp3",
        label="Faqat audio (MP3)",
        kind="audio",
        format="ba/b",
        audio_format="mp3",
        description="Video olmasdan ovoz olish",
    ),
    "m4a": Preset(
        key="m4a",
        label="Faqat audio (M4A)",
        kind="audio",
        format="ba/b",
        audio_format="m4a",
        description="AAC audio fayl",
    ),
}

_MENU_ORDER = ["best", "2160", "1440", "1080", "720", "480", "mp3", "m4a"]


def get_preset(key: str) -> Preset:
    key = (key or "best").lower()
    if key not in _PRESETS:
        raise KeyError(key)
    return _PRESETS[key]


def has_preset(key: str) -> bool:
    return (key or "").lower() in _PRESETS


def list_presets() -> List[Preset]:
    return [_PRESETS[k] for k in _MENU_ORDER]


def menu_map() -> Dict[str, str]:
    """Numeric menu selection -> preset key."""
    return {str(i + 1): key for i, key in enumerate(_MENU_ORDER)}
