"""Core download engine — a thin, typed wrapper around ``yt_dlp.YoutubeDL``."""

from __future__ import annotations

import os
from datetime import datetime
from typing import List, Optional

from . import presets
from .config import Settings
from .models import DownloadRequest, DownloadResult, MediaProbe
from .progress import ProgressReporter

try:  # yt-dlp is the single third-party runtime dependency
    import yt_dlp
except Exception as exc:  # pragma: no cover
    raise RuntimeError(
        "yt_dlp topilmadi. `pip install yt-dlp` buyrug'ini ishgarting."
    ) from exc


class DownloadEngine:
    def __init__(self, settings: Settings, progress_callback=None) -> None:
        self.settings = settings
        # Optional live observer used by the desktop app. The callback is
        # deliberately optional so the CLI stays backwards-compatible.
        self.progress_callback = progress_callback

    # ---- option building ---------------------------------------------------
    def _base_opts(self) -> dict:
        s = self.settings
        opts: dict = {
            "quiet": True,
            "no_warnings": True,
            "noprogress": True,
            "ignoreerrors": False,
            "retries": s.retries,
            "fragment_retries": s.retries,
            "noplaylist": s.noplaylist,
            "http_chunk_size": _parse_chunk(s.http_chunk_size),
            "concurrent_fragment_downloads": s.concurrent_fragments,
            "newline": False,
        }
        if s.windows_safe_filenames:
            opts["windowsfilenames"] = True
        if s.ignore_existing:
            opts["overwrites"] = False
        if s.cookiefile:
            opts["cookiefile"] = s.cookiefile
        elif s.cookiesfrombrowser:
            # Read cookies straight from an installed browser, so login-only
            # sites work without exporting cookies.txt by hand.
            opts["cookiesfrombrowser"] = (s.cookiesfrombrowser,)
        if s.proxy:
            opts["proxy"] = s.proxy
        if s.user_agent:
            opts["http_headers"] = {"User-Agent": s.user_agent}
        if s.write_info_json:
            opts["writeinfojson"] = True
        if s.write_thumbnail:
            opts["writethumbnail"] = True
            opts.setdefault("postprocessors", []).append(
                {"key": "EmbedThumbnail", "already_have_thumbnail": False}
            )
        return opts

    def _build_opts(self, req: DownloadRequest) -> dict:
        s = self.settings
        preset = presets.get_preset(req.preset)
        dest = req.dest or s.download_dir
        os.makedirs(dest, exist_ok=True)

        outtmpl = os.path.join(dest, s.outtmpl())
        # when subfolders-by-site is on we cannot know extractor before download,
        # so rely on %(uploader)s-free numeric dir; keep simple: use destination.
        opts = self._base_opts()
        opts.update(preset.ydl_opts())
        opts.update(
            {
                "outtmpl": outtmpl,
                "paths": {"temp": os.path.join(dest, ".partials")},
                "progress_hooks": [ProgressReporter(
                    enabled=self.progress_callback is None,
                    callback=self.progress_callback,
                )],
                "postprocessor_hooks": [],
            }
        )
        opts["noplaylist"] = s.noplaylist and not req.playlist
        if req.playlist:
            opts["noplaylist"] = False
        extra = dict(req.extra_opts or {})
        # Merge postprocessors by key: same key overrides (e.g. audio bitrate),
        # new keys append (subtitles, sponsorblock, cover art). Lets the bridge
        # layer options on top of the preset pipeline without clobbering it.
        extra_pp = extra.pop("postprocessors", None)
        if extra_pp:
            merged = list(opts.get("postprocessors", []))
            for pp in extra_pp:
                key = pp.get("key")
                idx = next((i for i, x in enumerate(merged) if x.get("key") == key), None)
                if idx is None:
                    merged.append(pp)
                else:
                    merged[idx] = pp
            opts["postprocessors"] = merged
        opts.update(extra)
        return opts

    # ---- public API --------------------------------------------------------
    def probe(self, url: str) -> MediaProbe:
        """Fetch lightweight metadata without downloading media."""
        opts = self._base_opts()
        opts.update(
            {
                "skip_download": True,
                "extract_flat": "in_playlist",
                "noplaylist": self.settings.noplaylist,
            }
        )
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        return _probe_from_info(url, info)

    def download(self, req: DownloadRequest) -> DownloadResult:
        preset = presets.get_preset(req.preset)
        opts = self._build_opts(req)
        reporter = opts["progress_hooks"][0]
        dest = req.dest or self.settings.download_dir
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(req.url, download=True)
                if info is None:
                    return _error(req, "Ilova ma'lumot qaytarmadi")
                title = info.get("title") or req.url
                path, size = _resolve_output(ydl, info, reporter, req, preset)
                if not _is_usable(path, size):
                    _cleanup_partials(dest)
                    return _error(
                        req,
                        "Yuklab olingan fayl topilmadi yoki bo'sh. "
                        "Sayt kirishni talab qilishi mumkin — cookie fayl qo'shing.",
                    )
                return DownloadResult(
                    url=req.url,
                    status="ok",
                    preset=req.preset,
                    title=title,
                    filepath=path,
                    size_bytes=size,
                    duration=info.get("duration"),
                    created_at=datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                )
        except yt_dlp.utils.DownloadError as exc:
            _cleanup_partials(dest)
            return _error(req, _friendly_error(str(exc)))
        except Exception as exc:  # noqa: BLE001 - surface unexpected errors
            _cleanup_partials(dest)
            return _error(req, f"{type(exc).__name__}: {exc}")

    def download_many(self, reqs: List[DownloadRequest]) -> List[DownloadResult]:
        return [self.download(r) for r in reqs]


# ---- helpers ---------------------------------------------------------------
def _parse_chunk(value: str) -> Optional[int]:
    if not value:
        return None
    v = value.strip().upper()
    mult = 1
    if v.endswith("M"):
        mult, v = 1024 * 1024, v[:-1]
    elif v.endswith("K"):
        mult, v = 1024, v[:-1]
    elif v.endswith("G"):
        mult, v = 1024 * 1024 * 1024, v[:-1]
    try:
        return int(float(v) * mult)
    except ValueError:
        return None


def _probe_from_info(url: str, info: dict) -> MediaProbe:
    if not info:
        return MediaProbe(url=url)
    is_pl = info.get("_type") == "playlist" or "entries" in info
    height = None
    if info.get("height"):
        height = info["height"]
    res = f"{height}p" if height else (info.get("resolution") or "")
    # yt-dlp exposes all discovered format heights for most extractors. Keep
    # only real, positive heights so the UI offers qualities that are present.
    available_heights = sorted({
        int(fmt["height"])
        for fmt in (info.get("formats") or [])
        if isinstance(fmt, dict) and fmt.get("height") and str(fmt.get("height")).isdigit() and int(fmt["height"]) > 0
    }, reverse=True)
    thumbnails = info.get("thumbnails") or []
    thumbnail = info.get("thumbnail")
    if not thumbnail and thumbnails:
        for candidate in reversed(thumbnails):
            if isinstance(candidate, dict) and candidate.get("url"):
                thumbnail = candidate["url"]
                break
    chapters = []
    for c in (info.get("chapters") or []):
        if isinstance(c, dict):
            chapters.append({"start": float(c.get("start_time") or 0),
                             "end": float(c.get("end_time") or 0),
                             "title": str(c.get("title") or "")})
    return MediaProbe(
        url=url,
        title=info.get("title") or (info.get("id", "") if is_pl else url),
        extractor=info.get("extractor_key", ""),
        uploader=info.get("uploader", ""),
        duration=info.get("duration"),
        is_playlist=bool(is_pl),
        n_entries=info.get("n_entries") or (len(list(info.get("entries", []))) if is_pl else None),
        resolution=res,
        thumbnail=thumbnail,
        available_heights=available_heights,
        description=(info.get("description") or "")[:4000],
        is_live=bool(info.get("is_live")),
        chapters=chapters,
    )


def _resolve_output(ydl, info: dict, reporter, req, preset) -> tuple:
    """Best-effort path/size of the produced file."""
    path = None
    try:
        path = reporter.filename
    except Exception:
        path = None
    if not path:
        try:
            base = ydl.prepare_filename(info)
            ext = (preset.audio_format if preset.kind == "audio" else "mp4")
            cand = os.path.splitext(base)[0] + "." + ext
            path = cand if os.path.exists(cand) else base
        except Exception:
            path = None
    size = None
    if path and os.path.exists(path):
        try:
            size = os.path.getsize(path)
        except OSError:
            size = None
    # If yt-dlp returned per-request info with a resolved filepath prefer it
    req_info = (info or {}).get("requested_downloads")
    if req_info and isinstance(req_info, list):
        fp = req_info[0].get("filepath")
        if fp and os.path.exists(fp):
            path = fp
            size = os.path.getsize(fp)
    return path, size


def _error(req: DownloadRequest, message: str) -> DownloadResult:
    return DownloadResult(
        url=req.url,
        status="error",
        preset=req.preset,
        error=message,
        created_at=datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    )


def _is_usable(path: Optional[str], size: Optional[int]) -> bool:
    """A reported output only counts when it exists and is not empty."""
    if not path:
        return False
    try:
        return os.path.isfile(path) and os.path.getsize(path) > 0
    except OSError:
        return False


def _cleanup_partials(dest: str) -> None:
    """Drop leftover fragments so a failed run never litters the folder."""
    temp = os.path.join(dest, ".partials")
    if not os.path.isdir(temp):
        return
    for name in os.listdir(temp):
        if name.endswith(".part"):
            try:
                os.remove(os.path.join(temp, name))
            except OSError:
                pass


def _friendly_error(message: str) -> str:
    """Turn known extractor failures into an actionable message."""
    lowered = message.lower()
    if "cookies" in lowered and ("copy" in lowered or "decrypt" in lowered or "lock" in lowered):
        return (
            "Brauzer cookie'larini o'qib bo'lmadi. "
            "Brauzerni vaqtincha yopib, Sozlamalar > Cookie manbasida "
            "qayta urinib ko'ring."
        )
    if "no video formats found" in lowered or "no formats found" in lowered:
        return (
            "Bu havola videosiz (rasm yoki to'plam). Faqat video bo'lgan "
            "Pinterest pinini tanlang yoki \"Cookievalar\" dan foydalaning."
        )
    if "private" in lowered or "members-only" in lowered:
        return "Bu video shaxsiy yoki faqat a'zolar uchun. \"Cookievalar\" ni yoqing."
    if "confirm your age" in lowered:
        return "Yosh chegarasi tasdiqlanmagan. \"Cookievalar\" ni yoqing."
    if "404" in lowered or "not found" in lowered:
        return "Havola topilmadi (404). Ehtimol havola noto'g'ri yoki o'chirilgan."
    if "unsupported url" in lowered:
        return "Bu sayt qo'llab-quvvatlanmaydi. Boshqa havola urinib ko'ring."
    return message
