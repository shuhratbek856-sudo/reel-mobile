"""Reel Mobile — LAN server: videodl engine + static mobile UI.

Standalone: runs on the Python bundled inside Reel (yt-dlp included), so no
venv or pip install is needed:

    D:\\advanced-fullstack-chatbot\\Reel\\resources\\python\\python.exe server.py
    (or just double-click run.bat)

    REEL_MOBILE_PORT=9000 python server.py         # custom port

Android (Chaquopy): the Java layer sets REEL_WEB_DIR / REEL_DATA_DIR /
REEL_DOWNLOAD_DIR / REEL_BIND / REEL_FFMPEG_DIR before importing this module,
then calls serve(host="127.0.0.1", port=...). Unset, everything falls back to
the original Windows behaviour.

Open http://<PC-LAN-IP>:8787 on a phone in the same Wi-Fi network.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import mimetypes
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
import zipfile
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

ROOT = Path(__file__).resolve().parent
# Path overrides (Android/Chaquopy sets these) with the Windows defaults kept
# as fallback so the PC behaviour is unchanged.
WEB = Path(os.environ.get("REEL_WEB_DIR") or (ROOT / "web"))
DATA = Path(os.environ.get("REEL_DATA_DIR") or (ROOT / "reel-mobile-data"))
DOWNLOAD_DIR = Path(os.environ.get("REEL_DOWNLOAD_DIR") or (DATA / "downloads"))
APK_DIR = DATA / "apk"   # build.ps1 puts the signed shell + app.json here
# Set by the Android layer. The UI reads it from /api/init and switches its
# wording/affordances (no server address to edit, files already on the phone).
LOCAL_MODE = os.environ.get("REEL_LOCAL", "").strip().lower() in {"1", "true", "yes"}
LOG_FILE = DATA / "reel.log"
_LOG_LOCK = threading.Lock()


def _log(msg: str) -> None:
    """Append a timestamped line to the on-device log (crash/issue journal)."""
    try:
        line = time.strftime("%Y-%m-%d %H:%M:%S ") + str(msg)[:400] + "\n"
        with _LOG_LOCK:
            LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
            with open(LOG_FILE, "a", encoding="utf-8") as f:
                f.write(line)
        # keep it small but retain a long error history (persist all errors)
        if LOG_FILE.stat().st_size > 1_500_000:
            data = LOG_FILE.read_bytes()[-900_000:]
            LOG_FILE.write_bytes(data)
    except OSError:
        pass
# On-device the APK dir is simply never populated; app_manifest() already
# returns {"available": False, "reason": "no-manifest"} when app.json is absent.

# REEL_RESOURCES may not exist on device; tolerating that is fine because it is
# only probed via .is_file()/.is_dir() below and never opened unconditionally.
REEL_RESOURCES = Path(
    os.environ.get("REEL_RESOURCES", r"D:\advanced-fullstack-chatbot\Reel\resources")
).resolve()

# On Android, videodl is a sibling package sitting next to server.py on
# sys.path, so try the plain relative import first. Only if that fails do we
# fall back to the PC layout, where videodl lives under REEL_RESOURCES.
# NOTE: DownloadEngine/DownloadRequest are intentionally NOT imported here — they
# pull in more of the stdlib and yt-dlp machinery, and every function that needs
# them does a local import. Keeping them out of module scope shaves seconds off
# the embedded Python's cold start, which is what made the app feel frozen.
try:
    from videodl import config as videodl_config  # noqa: E402
    from videodl import history, presets  # noqa: E402
except ImportError:
    if str(REEL_RESOURCES) not in sys.path:
        sys.path.insert(0, str(REEL_RESOURCES))
    from videodl import config as videodl_config  # noqa: E402
    from videodl import history, presets  # noqa: E402

PORT = int(os.environ.get("REEL_MOBILE_PORT", "8787"))
# Optional shared secret: when set, every /api/* call must send X-Reel-Token.
TOKEN = os.environ.get("REEL_MOBILE_TOKEN", "").strip()
MAX_BODY_BYTES = 64 * 1024
# A home line carries ~2 heavy streams comfortably; more jobs starve playback.
MAX_ACTIVE_JOBS = int(os.environ.get("REEL_MOBILE_MAX_JOBS", "2"))
JOB_RETENTION_SECONDS = 30 * 60
# Phone-friendliness: cap ffmpeg to a couple of cores and never run two heavy
# media ops at once, so the device keeps its UI responsive instead of freezing.
FF_THREADS = os.environ.get("REEL_MOBILE_FFMPEG_THREADS", "2").strip() or "2"
FF_LOCK = threading.Semaphore(1)
# Scrub preview: only one frame grab at a time (rapid seeks drop the stale ones),
# and it must share FF_LOCK so it never runs parallel ffmpeg with a merge/poster.
PREVIEW_LOCK = threading.Lock()
FF_TIMEOUT = int(os.environ.get("REEL_MOBILE_FFMPEG_TIMEOUT", "300"))
# A reverse/boomerang buffers every frame in RAM -> on a phone a long clip OOMs
# and the whole app is killed. Guard by source duration.
FF_REVERSE_MAX_SECONDS = int(os.environ.get("REEL_MOBILE_REVERSE_MAX", "45"))

# A WebView that navigates away or times out aborts its in-flight request; on
# Android that surfaces as ConnectionError (errno 103/104/32), on Windows as
# 10053/10054. These are routine and must NEVER be shown to the user as an
# error — the client simply vanished.
_ABORT_ERRNOS = {32, 103, 104, 10053, 10054}


def _is_client_abort(exc: BaseException) -> bool:
    if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
        return True
    return isinstance(exc, OSError) and getattr(exc, "errno", None) in _ABORT_ERRNOS



MEDIA_EXTENSIONS = {
    "mp4", "mkv", "webm", "mov", "avi", "wmv", "flv", "m4v", "mpg", "mpeg",
    "ts", "m2ts", "mts", "3gp", "ogv",
}
AUDIO_EXTENSIONS = {"mp3", "m4a", "aac", "wav", "flac", "ogg", "opus", "wma"}
IMAGE_EXTENSIONS = {"jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "avif", "tiff"}
LIST_LIMIT = 500


def configure_videodl() -> None:
    data_root = DATA / "videodl"
    videodl_config.CONFIG_DIR = str(data_root / "config")
    videodl_config.DATA_DIR = str(data_root / "data")
    videodl_config.LOG_DIR = str(data_root / "logs")
    videodl_config.SETTINGS_PATH = str(Path(videodl_config.CONFIG_DIR) / "settings.json")
    history.DB_PATH = str(data_root / "data" / "history.db")
    for d in (videodl_config.CONFIG_DIR, videodl_config.DATA_DIR, videodl_config.LOG_DIR):
        Path(d).mkdir(parents=True, exist_ok=True)


def current_settings() -> videodl_config.Settings:
    DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
    ck = _ig_cookie_path()
    return videodl_config.Settings(
        download_dir=str(DOWNLOAD_DIR),
        default_preset="best",
        filename_template="%(title).180B [%(id)s].%(ext)s",
        create_subfolders_by_site=False,
        windows_safe_filenames=True,
        ignore_existing=True,
        write_thumbnail=False,
        write_info_json=False,
        retries=5,
        concurrent_fragments=4,
        http_chunk_size="10M",
        noplaylist=True,
        cookiefile=str(ck) if ck.is_file() else "",
    )


def ffmpeg_opts() -> dict:
    opts = {"socket_timeout": 60, "retries": 5, "fragment_retries": 5,
            "concurrent_fragment_downloads": 4}
    # On Android REEL_FFMPEG_DIR points at a dir with symlinks named exactly
    # "ffmpeg"/"ffprobe" — precisely what yt-dlp's ffmpeg_location expects.
    env_dir = os.environ.get("REEL_FFMPEG_DIR", "").strip()
    if env_dir and Path(env_dir).is_dir():
        opts["ffmpeg_location"] = env_dir
        return opts
    bundled = REEL_RESOURCES / "ffmpeg" / "ffmpeg.exe"
    if bundled.is_file():
        opts["ffmpeg_location"] = str(bundled.parent)
    return opts


def ffmpeg_bin(name: str = "ffmpeg") -> str:
    """Absolute path (or bare name) of ffmpeg/ffprobe for direct subprocess use."""
    env_dir = os.environ.get("REEL_FFMPEG_DIR", "").strip()
    exe = name + (".exe" if os.name == "nt" else "")
    if env_dir and (Path(env_dir) / exe).is_file():
        return str(Path(env_dir) / exe)
    bundled = REEL_RESOURCES / "ffmpeg" / exe
    if bundled.is_file():
        return str(bundled)
    return name  # rely on PATH


def _ff_popen_kwargs() -> dict:
    """Ask the OS to run ffmpeg at a below-normal priority so the phone keeps
    its own UI/threads responsive while a media op is crunching."""
    kw: dict = {}
    try:
        if os.name == "nt":
            kw["creationflags"] = 0x00004000  # BELOW_NORMAL_PRIORITY_CLASS
        else:
            kw["preexec_fn"] = lambda: os.nice(10)
    except Exception:
        pass
    return kw


def run_ffmpeg(args: list[str], timeout: int = 120) -> tuple[int, str]:
    with FF_LOCK:
        try:
            cp = subprocess.run(
                [ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-threads", FF_THREADS, *args],
                capture_output=True, text=True, timeout=timeout, **_ff_popen_kwargs())
            return cp.returncode, (cp.stderr or "")[:300]
        except (subprocess.TimeoutExpired, OSError) as exc:
            return 1, str(exc)[:300]


def _ff_info(args: list[str], timeout: int = 90) -> tuple[int, str]:
    """Run ffmpeg with info logging so showinfo/scene output is captured."""
    try:
        cp = subprocess.run([ffmpeg_bin(), "-hide_banner", "-loglevel", "info", *args],
                            capture_output=True, text=True, timeout=timeout)
        return cp.returncode, (cp.stderr or "")
    except (subprocess.TimeoutExpired, OSError) as exc:
        return 1, str(exc)


def media_duration(path) -> float:
    try:
        cp = subprocess.run([ffmpeg_bin("ffprobe"), "-v", "error",
                             "-show_entries", "format=duration",
                             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
                            capture_output=True, text=True, timeout=20)
        return float(cp.stdout.strip())
    except (ValueError, OSError, subprocess.TimeoutExpired):
        return 0.0


def smart_gif_start(src, win: float = 5.0, scan_limit: float = 240.0) -> float:
    """Pick the most dynamic `win`-second window via ffmpeg scene-change density.
    Falls back to 25% into the video (skips the usually static intro) if no cuts."""
    dur = media_duration(src)
    if dur <= win:
        return 0.0
    scan = min(dur, scan_limit)
    rc, err = _ff_info(["-ss", "0", "-t", str(scan), "-i", str(src),
                        "-vf", "select=gt(scene\\,0.3),showinfo",
                        "-an", "-f", "null", "-"], timeout=120)
    times = [float(m) for m in re.findall(r"pts_time:([0-9.]+)", err)]
    if not times:
        return round(dur * 0.25, 1)
    best_start, best_count = times[0], 0
    for t in times:
        c = sum(1 for x in times if t <= x < t + win)
        if c > best_count:
            best_count, best_start = c, t
    return round(max(0.0, min(best_start, max(0.0, dur - win))), 1)


_FF_OK: bool | None = None
_FF_INFO: dict = {}


def _tmxlib_ready() -> bool:
    """True once the background Termux-lib unpack has produced the sentinel ffmpeg
    dep (libz.so.1). LD_LIBRARY_PATH's first entry is files/tmxlib (set by
    mobile_entry). Used to auto-heal a cached 'ffmpeg unavailable' probe that ran
    before the unzip finished."""
    p = os.environ.get("LD_LIBRARY_PATH", "").split(":")[0].strip()
    return bool(p) and Path(p, "libz.so.1").is_file()


def _ffmpeg_probe() -> bool:
    global _FF_OK, _FF_INFO
    info: dict = {"path": ffmpeg_bin()}
    try:
        cp = subprocess.run([info["path"], "-hide_banner", "-version"],
                            capture_output=True, text=True, timeout=15)
        _FF_OK = cp.returncode == 0
        info["returncode"] = cp.returncode
        info["stderr"] = (cp.stderr or "")[:300]
        info["stdout_head"] = (cp.stdout or "")[:80]
    except Exception as exc:  # noqa: BLE001
        _FF_OK = False
        info["exception"] = str(exc)[:200]
    _FF_INFO = info
    return _FF_OK


def ffmpeg_available(force: bool = False) -> bool:
    """Is the bundled ffmpeg actually runnable? yt-dlp needs it to merge separate
    video+audio streams; if it cannot run we prefer a single progressive format so
    downloads still succeed (this fixes the 'ffmpeg is not installed' abort on
    devices where the ffmpeg binary is present but not executable).

    The result is cached because it is polled on the download hot path. The Termux
    library unpack (MainActivity step 6) runs in the BACKGROUND after the server is
    already up, so an early probe can legitimately fail with 'libz.so.1 not found'
    while the unzip is still going. Status callers pass force=True to re-run the
    real check; a cached failure also self-heals once the sentinel lib appears."""
    global _FF_OK
    if _FF_OK is None or force:
        return _ffmpeg_probe()
    if _FF_OK is False and _tmxlib_ready():
        return _ffmpeg_probe()  # unpack finished after our early probe — re-check
    return _FF_OK


def is_public_http_url(url: str) -> bool:
    """Reject non-http(s), credentials, localhost and non-public targets (SSRF)."""
    try:
        parsed = urlsplit(url.strip())
        if parsed.scheme.lower() not in {"http", "https"}:
            return False
        if not parsed.hostname or parsed.username or parsed.password:
            return False
        if len(url) > 4096:
            return False
        host = parsed.hostname.strip().strip("[]").rstrip(".").lower()
        if host in {"localhost", "localhost.localdomain"} or host.endswith((".local", ".internal")):
            return False
        port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
        try:
            candidate = [ipaddress.ip_address(host)]
        except ValueError:
            infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
            candidate = [ipaddress.ip_address(i[4][0]) for i in infos]
        return bool(candidate) and all(ip.is_global for ip in candidate)
    except (ValueError, OSError):
        return False


class Job:
    def __init__(self, job_id: str, url: str, preset: str, opts: dict | None = None) -> None:
        self.id = job_id
        self.url = url
        self.preset = preset
        # v3.0 media options: a validated whitelist translated into yt-dlp opts.
        self.opts = opts or {}
        self.status = "queued"          # queued|downloading|processing|done|error|cancelled
        self.percent: float | None = None
        self.downloaded = 0
        self.total = 0
        self.speed: float | None = None
        self.eta: float | None = None
        self.title = ""
        self.filepath = ""
        self.error = ""
        self.cancel_event = threading.Event()
        self.created_at = time.time()

    def snapshot(self) -> dict:
        return {
            "jobId": self.id, "status": self.status, "percent": self.percent,
            "downloaded": self.downloaded, "total": self.total, "speed": self.speed,
            "eta": self.eta, "title": self.title, "error": self.error,
            "file": Path(self.filepath).name if self.filepath else "",
        }


JOBS: dict[str, Job] = {}
JOBS_LOCK = threading.Lock()
ACTIVE = threading.Semaphore(MAX_ACTIVE_JOBS)

# yt-dlp writes its format fragments ("<title> [id].f398.mp4") and the merge
# scratch file ("<title> [id].temp.mp4") next to the final output, i.e. both
# into DOWNLOAD_DIR. Two jobs for the SAME url therefore share those names and
# destroy each other: one job renames or deletes the fragment the other one is
# still writing, which leaves orphaned .fNNN/.temp files in the library.
# "paths.temp" only isolates .part files, so the real guard is: never run two
# jobs for one url at the same time.
URL_LOCKS: dict[str, threading.Lock] = {}
URL_LOCKS_GUARD = threading.Lock()


def url_lock(url: str) -> threading.Lock:
    with URL_LOCKS_GUARD:
        lock = URL_LOCKS.get(url)
        if lock is None:
            if len(URL_LOCKS) > 256:  # bound the map: one entry per distinct url ever seen
                URL_LOCKS.clear()
            lock = URL_LOCKS[url] = threading.Lock()
        return lock


def _prune_jobs_locked() -> None:
    cutoff = time.time() - JOB_RETENTION_SECONDS
    for job_id in [
        jid
        for jid, j in JOBS.items()
        if j.status in {"done", "error", "cancelled"} and j.created_at < cutoff
    ]:
        JOBS.pop(job_id, None)


def _progress_hook(job: Job):
    def hook(event: dict) -> None:
        if job.cancel_event.is_set():
            import yt_dlp
            raise yt_dlp.utils.DownloadError("DOWNLOAD_CANCELLED_BY_USER")
        status = event.get("status")
        if status == "downloading":
            # Two-stream presets emit a second "downloading" after "finished";
            # never walk back from processing to downloading.
            if job.status in {"processing", "done", "error", "cancelled"}:
                return
            total = int(event.get("total_bytes") or event.get("total_bytes_estimate") or 0)
            done = int(event.get("downloaded_bytes") or 0)
            job.status = "downloading"
            job.downloaded, job.total = done, total
            job.percent = done / total * 100 if total else None
            job.speed = event.get("speed")
            job.eta = event.get("eta")
        elif status == "finished":
            job.status = "processing"
            job.percent = 100.0
    return hook


# ---- v3.0 media options ----------------------------------------------------
# A narrow, validated whitelist. Anything not listed is ignored, so the browser
# can never inject arbitrary yt-dlp options through the request body.
SUB_LANGS_RE = re.compile(r"^[a-z]{2,3}(-[a-z0-9]{2,4})?$", re.IGNORECASE)
SPONSOR_CATS = {"sponsor", "selfpromo", "interaction", "intro", "outro",
                "preview", "music_offtrack", "filler"}


def _clean_sub_langs(raw) -> list[str]:
    out = []
    for x in (raw or [])[:8]:
        x = str(x).strip().lower()
        if x == "all" or SUB_LANGS_RE.match(x):
            out.append(x)
    return out


def _clean_fn_template(t: str) -> str:
    """User filename template -> safe outtmpl (max one subfolder level, no
    traversal/dots/control chars). Empty string means 'use the default'."""
    t = (t or "").strip()
    if not t or len(t) > 200:
        return ""
    segs = [s for s in t.replace("\\", "/").split("/") if s and s not in (".", "..")]
    segs = segs[-2:]
    if not segs or any(".." in s or s.startswith(".") for s in segs):
        return ""
    cleaned = [re.sub(r'[<>:"|?*\x00-\x1f]', "_", s).strip() for s in segs]
    if any(not s for s in cleaned):
        return ""
    return "/".join(cleaned)


def sanitize_opts(body: dict) -> dict:
    """Whitelist the download options coming from the UI. Unknown keys dropped."""
    o = body.get("opts")
    if not isinstance(o, dict):
        return {}
    out: dict = {}
    fmt = str(o.get("format", "")).strip()
    if fmt and re.fullmatch(r"[A-Za-z0-9_\-./+]{1,40}", fmt):
        out["format"] = fmt
    if o.get("prefer_h264"):
        out["prefer_h264"] = True
    if o.get("loudnorm"):
        out["loudnorm"] = True
    if o.get("embed_thumb"):
        out["embed_thumb"] = True
    if isinstance(o.get("sub_langs"), list):
        langs = _clean_sub_langs(o.get("sub_langs"))
        if langs:
            out["sub_langs"] = langs
            out["subs_auto"] = bool(o.get("subs_auto", True))
    if isinstance(o.get("sponsorblock"), list):
        cats = {str(c).lower() for c in o["sponsorblock"]} & SPONSOR_CATS
        if cats:
            out["sponsorblock"] = sorted(cats)
    if str(o.get("audio_bitrate", "")).strip() in {"128", "192", "256", "320"}:
        out["audio_bitrate"] = str(o["audio_bitrate"]).strip()
    if o.get("playlist"):
        out["playlist"] = True
    hh = o.get("httpHeaders")
    if isinstance(hh, dict):
        clean_h = {}
        for k in ("User-Agent", "Referer", "Cookie"):
            v = str(hh.get(k) or "").replace("\r", " ").replace("\n", " ").strip()
            if v and len(v) <= 4096:
                clean_h[k] = v
        if clean_h:
            out["httpHeaders"] = clean_h
    try:
        csf = float(o.get("clipStart"))
        cef = float(o.get("clipEnd"))
        if 0 <= csf < cef <= 86400:
            out["clipStart"] = csf
            out["clipEnd"] = cef
    except (TypeError, ValueError):
        pass
    pi = o.get("playlistItem")
    if isinstance(pi, int) and 1 <= pi <= 500:
        out["playlistItem"] = pi
    if str(o.get("fragments", "")).strip() in {"4", "8", "16"}:
        out["fragments"] = int(str(o["fragments"]).strip())
    ac = str(o.get("altClient", "")).strip().lower()
    if ac in {"ios", "web", "android", "mweb"}:
        out["altClient"] = ac
    ft = _clean_fn_template(str(o.get("fnTemplate", "")))
    if ft:
        out["fnTemplate"] = ft
    return out


def ydl_opts_for(job: "Job") -> dict:
    """Translate the validated job.opts into yt-dlp extra_opts.

    Returns a dict merged into DownloadRequest.extra_opts (the videodl bridge
    merges postprocessors by key, so we may safely add new ones here)."""
    o = job.opts
    extra: dict = {}
    pps: list[dict] = []

    # Explicit format id chosen from /api/formats (advanced quality control).
    fmt = str(o.get("format", "")).strip()
    if fmt and re.fullmatch(r"[A-Za-z0-9_\-./+]+", fmt):
        extra["format"] = fmt

    # If the bundled ffmpeg cannot run (seen on some devices: binary present but
    # not executable -> yt-dlp aborts "ffmpeg is not installed" when it must merge
    # separate video+audio streams), prefer a SINGLE progressive file so downloads
    # still succeed. The selector must NOT contain a merge (bv*+ba) tier, otherwise
    # yt-dlp still asks for ffmpeg on split-only content and aborts. Only for video,
    # only when no explicit format was chosen.
    if not fmt and job.preset not in AUDIO_PRESETS and not ffmpeg_available():
        extra["format"] = "b[acodec!=none][vcodec!=none]/b[ext=mp4]/b"

    # Codec preference for the merged output (hardware decode fallback).
    if o.get("prefer_h264") and job.preset not in AUDIO_PRESETS:
        extra["format_sort"] = ["proto", "vcodec:h264", "res", "fps"]

    # Subtitles: download + embed into the file (sidecar kept too).
    langs = _clean_sub_langs(o.get("sub_langs"))
    if langs:
        extra["writesubtitles"] = True
        extra["writeautomaticsub"] = bool(o.get("subs_auto", True))
        extra["sub_langs"] = ",".join(langs)
        extra["sub_format"] = "srt/best"
        pps.append({"key": "FFmpegEmbedSubtitle", "already_have_subtitle": False})

    # Cover art / poster frame embedded as thumbnail.
    if o.get("embed_thumb"):
        extra["writethumbnail"] = True
        pps.append({"key": "EmbedThumbnail", "already_have_thumbnail": False})

    # SponsorBlock: remove segments, then rewrite chapters.
    cats = {str(c).lower() for c in (o.get("sponsorblock") or [])} & SPONSOR_CATS
    if cats:
        pps.append({"key": "SponsorBlock", "categories": sorted(cats)})
        pps.append({"key": "ModifyChapters", "remove_sponsor_segments": sorted(cats)})

    # Audio bitrate for audio presets (192k default, up to 320k).
    if job.preset in AUDIO_PRESETS:
        br = str(o.get("audio_bitrate", "")).strip()
        if br in {"128", "192", "256", "320"}:
            codec = "m4a" if job.preset == "m4a" else "mp3"
            pps.append({"key": "FFmpegExtractAudio",
                        "preferredcodec": codec, "preferredquality": br})

    if pps:
        extra["postprocessors"] = pps

    # One playlist element (per-item jobs from the playlist picker).
    pi = o.get("playlistItem")
    if isinstance(pi, int):
        extra["playlist_items"] = str(pi)
    # Parallel fragment downloads (Settings: 4/8/16; merged AFTER ffmpeg_opts
    # in _run_download, so this wins over the default 4).
    if o.get("fragments"):
        extra["concurrent_fragment_downloads"] = int(o["fragments"])
    # Alternate YouTube client (bot-check/probe-failure retry from the UI).
    ac = str(o.get("altClient", "")).strip()
    if ac:
        extra["extractor_args"] = {"youtube": {"player_client": [ac]}}

    if o.get("httpHeaders"):
        extra["http_headers"] = o["httpHeaders"]

    # Clip range (download only start..end of the media).
    if o.get("clipStart") is not None and o.get("clipEnd") is not None:
        extra["download_ranges"] = [{"start_time": float(o["clipStart"]),
                                      "end_time": float(o["clipEnd"])}]
        extra["force_keyframes_at_cuts"] = True

    # Resume interrupted downloads (yt-dlp continues .part by default).
    extra["continuedl"] = True
    return extra


def _run_download(job: Job) -> None:
    global _active_jobs
    partials = DOWNLOAD_DIR / ".partials" / job.id
    if job.cancel_event.is_set():
        job.status = "cancelled"; job.error = "Bekor qilindi"; return
    acquired = ACTIVE.acquire(timeout=30 * 60)
    if not acquired:
        job.status = "error"
        job.error = "Navbat juda uzun — keyinroq qayta urinib ko'ring"
        return
    if job.cancel_event.is_set():
        ACTIVE.release()
        job.status = "cancelled"; job.error = "Bekor qilindi"; return
    same_url = url_lock(job.url)
    url_held = same_url.acquire(timeout=30 * 60)
    if not url_held:
        ACTIVE.release()
        job.status = "error"
        job.error = "Bu havola allaqachon yuklanmoqda — birozdan keyin qayta urinib ko'ring"
        return
    if job.cancel_event.is_set():
        same_url.release(); ACTIVE.release()
        job.status = "cancelled"; job.error = "Bekor qilindi"; return
    with _ACTIVE_JOBS_LOCK:
        _active_jobs += 1
    try:
        # Per-job temp dir: videodl's shared .partials cleanup would otherwise
        # delete in-flight fragments of other concurrent jobs on any error.
        settings = current_settings()
        if job.opts.get("fnTemplate"):
            settings.filename_template = job.opts["fnTemplate"]
        # Import locally so an engine hot-update (sys.path override) is picked up.
        from videodl.engine import DownloadEngine
        from videodl.models import DownloadRequest
        engine = DownloadEngine(settings, progress_callback=_progress_hook(job))
        extra_all = {**ffmpeg_opts(), **ydl_opts_for(job),
                     "paths": {"temp": str(partials)}}
        if "instagram.com" in job.url:
            # Replay the IG session under the same UA the login WebView used.
            extra_all["http_headers"] = {"User-Agent": IG_DESKTOP_UA}
        request = DownloadRequest(
            url=job.url, preset=job.preset, dest=str(DOWNLOAD_DIR),
            playlist=bool(job.opts.get("playlist") or job.opts.get("playlistItem")),
            extra_opts=extra_all,
        )
        job.status = "downloading"
        result = engine.download(request)
        if job.cancel_event.is_set():
            job.status = "cancelled"
            job.error = "Bekor qilindi"
        elif result.status == "ok":
            job.status = "done"
            job.title = result.title or ""
            job.filepath = result.filepath or ""
            job.percent = 100.0
            if job.opts.get("loudnorm") and job.filepath:
                _apply_loudnorm(job)
            # Enqueue (non-blocking) poster warming for the worker; never holds the
            # ACTIVE/same_url semaphore — that froze the engine on low-RAM phones.
            _pregen_poster(job.filepath)
        else:
            job.status = "error"
            job.error = result.error or "noma'lum xatolik"
        # History must never downgrade a finished download to an error.
        # Pass the path explicitly: HistoryStore's default was bound at import
        # time and would otherwise write into the desktop Reel app's DB.
        try:
            store = history.HistoryStore(path=str(Path(videodl_config.DATA_DIR) / "history.db"))
            try:
                store.record(result)
            finally:
                store.close()
        except Exception:  # noqa: BLE001
            pass
    except Exception as exc:  # noqa: BLE001
        job.status = "cancelled" if job.cancel_event.is_set() else "error"
        job.error = "Bekor qilindi" if job.cancel_event.is_set() else str(exc)[:300]
        if not job.cancel_event.is_set():
            _log(f"job {job.id} error url={job.url!r} preset={job.preset}: {exc}")
    finally:
        with _ACTIVE_JOBS_LOCK:
            _active_jobs -= 1
        same_url.release()
        ACTIVE.release()
        shutil.rmtree(partials, ignore_errors=True)


PROBE_CACHE: dict[str, tuple[float, dict]] = {}


def resolve_url_redirect(url: str) -> str:
    """Follow shortener redirects (bit.ly, t.co, instagr.am...) to a public URL."""
    try:
        req = urllib.request.Request(url, method="HEAD", headers={
            "User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"})
        with urllib.request.urlopen(req, timeout=12) as r:
            final = r.geturl()
        return final if is_public_http_url(final) else url
    except Exception:  # noqa: BLE001
        return url


def disk_usage_bytes() -> dict:
    try:
        u = shutil.disk_usage(str(DOWNLOAD_DIR))
        return {"free": u.free, "total": u.total, "used": u.used}
    except OSError:
        return {"free": 0, "total": 0, "used": 0}


def probe_payload(url: str) -> dict:
    hit = PROBE_CACHE.get(url)
    if hit and time.time() - hit[0] < 300:
        return hit[1]
    from videodl.engine import DownloadEngine  # local: honours engine hot-update
    probe = DownloadEngine(current_settings()).probe(url)
    heights = [h for h in (probe.available_heights or []) if presets.has_preset(str(h))]
    payload = {
        "title": probe.title, "extractor": probe.extractor, "uploader": probe.uploader,
        "duration": probe.duration, "resolution": probe.resolution,
        "heights": heights, "thumbnail": probe.thumbnail,
        "isPlaylist": bool(probe.is_playlist), "nEntries": probe.n_entries,
        "description": getattr(probe, "description", "") or "",
        "isLive": bool(getattr(probe, "is_live", False)),
        "chapters": getattr(probe, "chapters", []) or [],
        "resolvedUrl": resolve_url_redirect(url),
    }
    if len(PROBE_CACHE) > 64:
        PROBE_CACHE.clear()
    PROBE_CACHE[url] = (time.time(), payload)
    return payload


def _safe_stem(text: str) -> str:
    text = re.sub(r"[^\w\-.\u0080-\uffff]+", "_", (text or "rasm")).strip("._ ")
    return (text[:60] or "rasm")


def _collect_images(info: dict) -> list[str]:
    """Pull image URLs out of a yt-dlp info dict (single post or a flat playlist)."""
    urls: list[str] = []
    seen: set[str] = set()

    def add(u):
        if isinstance(u, str) and u.startswith("http") and u not in seen:
            seen.add(u); urls.append(u)

    def walk(node):
        if not isinstance(node, dict):
            return
        for im in (node.get("images") or []):
            add(im.get("url") if isinstance(im, dict) else im)
        # best thumbnail only when there were no explicit images (single-image posts)
        if not node.get("images"):
            ths = node.get("thumbnails") or []
            if ths:
                best = max(ths, key=lambda t: (t.get("height") or 0) * (t.get("width") or 0), default={})
                add(best.get("url") if isinstance(best, dict) else best)
        for e in (node.get("entries") or []):
            walk(e)

    walk(info)
    return urls


# Desktop UA identical to IgLoginActivity's WebView: an IG session captured
# under this UA is far less likely to be checkpointed when yt-dlp replays it.
IG_DESKTOP_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                 "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36")
# Active Instagram cookie profile (Settings -> Profil 1/2). Profile 1 keeps the
# historical cookies.txt; profile 2 uses cookies2.txt. Switched at runtime via
# POST /api/auth/profile (and mirrored into prefs for the Java login screens).
IG_PROFILE = {"file": "cookies2.txt" if os.environ.get("REEL_IG_PROFILE") == "cookies2.txt" else "cookies.txt"}


def _lan_mode() -> bool:
    """LAN sharing on/off (Settings toggle writes lan_mode.txt pointer)."""
    try:
        return (DATA / "lan_mode.txt").read_text(encoding="utf-8", errors="ignore").strip() == "1"
    except OSError:
        return False


def _ig_cookie_path() -> Path:
    # Authority is the small pointer file the shell writes on every profile
    # switch (files/reel/ig_profile.txt), re-read per request — an env var
    # frozen at engine boot desynced from prefs whenever the switch POST
    # raced server startup, and the server then read the wrong cookie file.
    name = ""
    try:
        name = (DATA / "ig_profile.txt").read_text(encoding="utf-8", errors="ignore").strip()
    except OSError:
        name = ""
    if name not in ("cookies.txt", "cookies2.txt"):
        name = IG_PROFILE.get("file", "cookies.txt")
    IG_PROFILE["file"] = name
    return DATA / name


def _ig_has_session(ck: Path) -> bool:
    """True only if cookies.txt carries a real Instagram session. sessionid is
    HttpOnly, so IgLoginActivity writes it on a '#HttpOnly_...' line — those lines
    must be parsed, not skipped (unlike the old /api/auth check)."""
    if not ck.exists():
        return False
    try:
        for ln in ck.read_text(encoding="utf-8", errors="replace").splitlines():
            ln = ln.strip()
            if not ln or (ln.startswith("#") and not ln.startswith("#HttpOnly_")):
                continue
            body = ln[len("#HttpOnly_"):] if ln.startswith("#HttpOnly_") else ln
            f = body.split("\t")          # domain flag path secure expiry name value
            if len(f) >= 7 and f[4].strip().isdigit() and int(f[4]) < time.time():
                continue  # expired cookie (real expiries only; ours are synthetic)
            if len(f) >= 7 and f[5].strip() == "sessionid" and f[6].strip():
                return True
            if len(f) >= 2 and f[-2].strip() == "sessionid" and f[-1].strip():
                return True
    except OSError:
        return False
    return False


_SUPPORTED_HOSTS: set[str] | None = None


def supported_hosts() -> set[str]:
    """Cached set of registrable domains referenced by yt-dlp extractors, derived
    by scanning each extractor's _VALID_URL for host-like tokens. Cheap superset;
    exactness for a single URL is confirmed by url_supported()."""
    global _SUPPORTED_HOSTS
    if _SUPPORTED_HOSTS is not None:
        return _SUPPORTED_HOSTS
    hosts: set[str] = set()
    try:
        from yt_dlp.extractor import gen_extractor_classes
        # _VALID_URL is a str for most extractors but a LIST for ~38 of them, and
        # the patterns escape dots (youtube\.com). Iterate every pattern, drop the
        # regex backslashes, then match host tokens. A single list/odd pattern must
        # not abort the whole scan — that produced a 3-entry list on device.
        host_re = re.compile(r"[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}")
        for cls in gen_extractor_classes():
            v = getattr(cls, "_VALID_URL", "") or ""
            pats = v if isinstance(v, (list, tuple)) else [v]
            for pat in pats:
                if not isinstance(pat, str):
                    continue
                for tok in host_re.findall(pat.lower().replace("\\", "")):
                    tok = tok.lstrip(".")
                    if "%(" in tok or "{" in tok or len(tok) < 4:
                        continue
                    hosts.add(tok)
    except Exception as exc:  # noqa: BLE001 — never break the UI on enumeration
        _log(f"supported_hosts error: {exc}")
    _SUPPORTED_HOSTS = hosts
    return hosts


def url_supported(url: str) -> bool:
    """Authoritative single-URL check via yt-dlp's own extractor matching."""
    try:
        from yt_dlp.extractor import gen_extractor_classes
        from yt_dlp.extractor.common import InfoExtractor
        for cls in gen_extractor_classes():
            if cls is InfoExtractor:
                continue
            try:
                if cls.suitable(url) and cls.IE_NAME != "Generic":
                    return True
            except Exception:  # noqa: BLE001
                continue
    except Exception as exc:  # noqa: BLE001
        _log(f"url_supported error: {exc}")
    return False


IG_APP_ID = "936619743392459"


def _ig_cookie_header(ck: Path) -> str:
    pairs: dict[str, str] = {}
    try:
        lines = ck.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    for ln in lines:
        ln = ln.strip()
        if not ln or (ln.startswith("#") and not ln.startswith("#HttpOnly_")):
            continue
        body = ln[len("#HttpOnly_"):] if ln.startswith("#HttpOnly_") else ln
        f = body.split("\t")
        if len(f) >= 7 and f[6].strip():
            pairs[f[5].strip()] = f[6].strip()
    return "; ".join(f"{k}={v}" for k, v in pairs.items())


def _ig_fetch_json(url: str, cookie_hdr: str) -> dict:
    import json as _json
    import urllib.request
    headers = {
        "User-Agent": IG_DESKTOP_UA, "Cookie": cookie_hdr,
        "X-IG-App-ID": IG_APP_ID, "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest",
    }
    for part in cookie_hdr.split(";"):
        kv = part.strip()
        if kv.startswith("csrftoken="):
            headers["X-CSRFToken"] = kv[len("csrftoken="):]
            break
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return _json.loads(resp.read().decode("utf-8", "replace"))


def _ig_pick_url(item: dict) -> tuple[str, str]:
    vids = [v for v in (item.get("video_versions") or [])
            if isinstance(v, dict) and v.get("url")]
    if vids:
        best_v = max(vids, key=lambda v: (v.get("width") or 0) * (v.get("height") or 0))
        return best_v["url"], ".mp4"
    if item.get("video_dash_manifest"):
        # Video exists but the API gave only a DASH manifest, no direct file.
        # Sentinel ("", ".mpd"): callers must NOT save the poster image as if
        # it were the story — that is exactly the "only images downloaded"
        # failure. The video must come through yt-dlp / the WebView grab.
        return "", ".mpd"
    cands = [c for c in ((item.get("image_versions2") or {}).get("candidates") or [])
             if isinstance(c, dict) and c.get("url")]
    if cands:
        best = max(cands, key=lambda c: (c.get("width") or 0) * (c.get("height") or 0))
        return best["url"], ".jpg"
    return "", ""


def _ig_og_scrape(url: str, cookie_hdr: str) -> dict:
    """Last server-side resort: og:video / og:image meta of the story page."""
    import html as _html
    import urllib.request
    try:
        req = urllib.request.Request(url, headers={
            "User-Agent": IG_DESKTOP_UA, "Cookie": cookie_hdr,
            "Accept": "text/html",
        })
        with urllib.request.urlopen(req, timeout=30) as resp:
            page = resp.read(2 * 1024 * 1024).decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001
        _log(f"og scrape failed: {exc!r:.160}")
        return {}

    def _meta(prop: str) -> str:
        mm = re.search(rf'property="{re.escape(prop)}"\s+content="([^"]+)"', page)
        if not mm:
            mm = re.search(rf'content="([^"]+)"\s+property="{re.escape(prop)}"', page)
        return mm.group(1) if mm else ""

    vid = _html.unescape(_meta("og:video:secure_url") or _meta("og:video"))
    img = _html.unescape(_meta("og:image"))
    item: dict = {}
    if vid:
        item["video_versions"] = [{"url": vid}]
    elif img:
        item["image_versions2"] = {"candidates": [{"url": img}]}
    if item:
        item["pk"] = str(int(time.time()))
    return item


def _ig_import_urls(urls: list) -> dict:
    """Download media URLs sniffed by the in-app WebView story grab
    (IgStoryGrabActivity) — last-resort path when both yt-dlp and the IG
    web APIs reject the session. Host allowlist: IG CDNs only."""
    import urllib.parse as _up
    import urllib.request
    cookie_hdr = _ig_cookie_header(_ig_cookie_path())
    saved: list[str] = []
    for i, u in enumerate(urls[:50]):
        u = str(u or "").strip()
        if not u.startswith("https://"):
            continue
        host = (_up.urlparse(u).hostname or "").lower()
        if not (host.endswith("cdninstagram.com") or host.endswith("fbcdn.net")
                or host.endswith("instagram.com")):
            continue
        path_lower = _up.urlparse(u).path.lower()
        if path_lower.endswith(".mpd") or path_lower.endswith(".m3u8"):
            # Adaptive manifest the WebView player actually used: fetch the
            # media through yt-dlp's generic extractor instead of saving
            # manifest text as a fake media file.
            try:
                import yt_dlp
                yopts = {
                    **ffmpeg_opts(),
                    "quiet": True, "no_warnings": True, "noplaylist": True,
                    "socket_timeout": 30,
                    "http_headers": {
                        "User-Agent": IG_DESKTOP_UA, "Cookie": cookie_hdr,
                        "Referer": "https://www.instagram.com/",
                    },
                    "outtmpl": str(DOWNLOAD_DIR / f"hikoya_grab{int(time.time())}_{i}.%(ext)s"),
                }
                with yt_dlp.YoutubeDL(yopts) as ydl:
                    info = ydl.extract_info(u, download=True) or {}
                got: list[str] = []

                def _harv2(node):
                    if not isinstance(node, dict):
                        return
                    for d in (node.get("requested_downloads") or []):
                        fp = d.get("filepath")
                        if fp and Path(fp).exists():
                            got.append(Path(fp).name)
                    for e in (node.get("entries") or []):
                        _harv2(e)

                _harv2(info)
                for n in got:
                    if n not in saved:
                        saved.append(n)
            except Exception as exc:  # noqa: BLE001
                _log(f"igimport manifest failed: {exc!r:.160}")
            continue
        ext = Path(_up.urlparse(u).path).suffix.lower()
        if ext not in (".mp4", ".jpg", ".jpeg", ".png", ".webp"):
            ext = ".mp4" if "video" in u else ".jpg"
        out = DOWNLOAD_DIR / f"hikoya_grab{int(time.time())}_{i}{ext}"
        try:
            req = urllib.request.Request(u, headers={
                "User-Agent": IG_DESKTOP_UA, "Cookie": cookie_hdr,
                "Referer": "https://www.instagram.com/",
            })
            with urllib.request.urlopen(req, timeout=60) as resp, out.open("wb") as fh:
                shutil.copyfileobj(resp, fh, 256 * 1024)
            if out.is_file() and out.stat().st_size > 0:
                saved.append(out.name)
        except Exception as exc:  # noqa: BLE001
            _log(f"igimport failed: {exc!r:.160}")
    return {"ok": bool(saved), "count": len(saved), "files": saved}


def _ig_story_fallback(url: str, ck: Path) -> list[str]:
    """Direct IG web-API grab when yt-dlp's extractor is rejected
    (impersonation / login walls): media info for a single story, or the
    user's reel tray, using the logged-in web session cookies."""
    import urllib.request
    cookie_hdr = _ig_cookie_header(ck)
    if not cookie_hdr:
        return []
    m = re.search(r"instagram\.com/stories/([^/?#]+)/([^/?#]+)", url)
    user = m.group(1) if m else None
    sid = m.group(2) if m else ""
    if not m:
        m2 = re.search(r"instagram\.com/stories/([^/?#]+)/?(?:[?#].*)?$", url)
        if m2:
            user = m2.group(1)
    items: list[dict] = []

    def _try(fn):
        # Each strategy isolated: one endpoint 403/404 must not abort the rest.
        nonlocal items
        try:
            got = fn() or []
            if got:
                items = got
                return True
        except Exception as exc:  # noqa: BLE001
            _log(f"ig fallback strategy failed: {exc!r:.200}")
        return False

    if user == "highlights" and re.fullmatch(r"\d+", sid or ""):
        _try(lambda: (((_ig_fetch_json(
            f"https://www.instagram.com/api/v1/feed/reel/{sid}/", cookie_hdr) or {}).get("reel") or {}).get("items") or []))
    elif re.fullmatch(r"\d+", sid or ""):
        _try(lambda: _ig_fetch_json(
            f"https://www.instagram.com/api/v1/feed/media/{sid}/info/",
            cookie_hdr).get("items") or [])
    if not items and user and user != "highlights":
        def _tray():
            prof = _ig_fetch_json(
                f"https://www.instagram.com/api/v1/users/web_profile_info/?username={quote(user, safe='')}",
                cookie_hdr)
            u = (prof.get("data") or {}).get("user") or {}
            uid = u.get("pk") or u.get("id")
            if not uid:
                return []
            # NOTE: the reel endpoint nests items under "reel" — reading
            # top-level "items" here silently yielded an empty tray.
            tray = _ig_fetch_json(
                f"https://www.instagram.com/api/v1/feed/reel/{uid}/", cookie_hdr)
            return (tray.get("reel") or {}).get("items") or tray.get("items") or []
        _try(_tray)
    if not items:
        def _og():
            og = _ig_og_scrape(url, cookie_hdr)
            return [og] if og else []
        _try(_og)
    saved: list[str] = []
    for it in items[:100]:
        try:
            src_url, ext = _ig_pick_url(it)
            if not src_url:
                if ext == ".mpd":
                    _log(f"ig fallback: dash-only video skipped (no direct file) pk={it.get('pk')}")
                continue
            pk = str(it.get("pk") or it.get("id") or int(time.time()))
            out = DOWNLOAD_DIR / f"hikoya_{pk[:16]}{ext}"
            if out.exists() and out.stat().st_size > 0:
                if out.name not in saved:
                    saved.append(out.name)
                continue
            tmp = out.with_name(out.name + ".part")
            req = urllib.request.Request(
                src_url, headers={"User-Agent": IG_DESKTOP_UA, "Cookie": cookie_hdr})
            with urllib.request.urlopen(req, timeout=60) as resp, tmp.open("wb") as fh:
                shutil.copyfileobj(resp, fh, 256 * 1024)
            if tmp.is_file() and tmp.stat().st_size > 0:
                tmp.replace(out)
                saved.append(out.name)
        except Exception as exc:  # noqa: BLE001
            _log(f"ig fallback item failed: {exc!r:.160}")
    return saved


def download_photos(url: str, kind: str = "photos") -> dict:
    """Download images (kind=photos) or Instagram stories (kind=stories).
    Stories are fetched with a real yt-dlp download so both the video and image
    parts survive; image posts are scraped from the extractor's image list.
    Both need cookies for Instagram - the app captures them via the in-app login."""
    import yt_dlp  # local: honours engine hot-update
    ck = _ig_cookie_path()
    cookie = {"cookiefile": str(ck)} if ck.exists() else {}
    has_session = _ig_has_session(ck)
    _log(f"photos/stories kind={kind} session={has_session} ck={ck} exists={ck.exists()}")

    if kind == "stories":
        prefix = "hikoya"
        if not has_session:
            why = "fayl yo'q" if not ck.exists() else "faylda sessiya yo'q"
            return {"ok": False, "error":
                    f"Instagram sessiyasi topilmadi ({why}) - 'Kirish' orqali qayta kiring"}

        def _run(target, items, tray=False):
            # ignoreerrors=False => the REAL reason reaches us instead of None.
            # The tray is a long playlist: one bad entry must not abort the rest.
            # ffmpeg_location explicit (merging tray video+audio needs it even
            # if PATH lookup misses the ffbin symlink on some ROMs).
            opts = {
                **ffmpeg_opts(),
                "quiet": True, "no_warnings": True, "ignoreerrors": bool(tray),
                "noplaylist": False, "playlist_items": items,
                "socket_timeout": 30,
                "outtmpl": str(DOWNLOAD_DIR /
                               (prefix + "_%(title).60B_%(id).6B.%(ext)s")),
                **cookie,
            }
            if cookie:
                opts["http_headers"] = {"User-Agent": IG_DESKTOP_UA}
            if ffmpeg_available():
                opts["format"] = "bv*+ba/b[acodec!=none][vcodec!=none]/b"
            else:
                # No runnable ffmpeg: a merge-required pick aborts every
                # VIDEO entry while image stories still download — the
                # "only images downloaded" failure. Prefer single-file
                # progressive formats so videos survive without merging.
                opts["format"] = "b[ext=mp4][acodec!=none][vcodec!=none]/b[acodec!=none][vcodec!=none]/b"
            with yt_dlp.YoutubeDL(opts) as ydl:
                return ydl.extract_info(target, download=True)

        def _classify(exc):
            low = str(exc).lower()
            if "checkpoint" in low or "challenge" in low:
                return ("Instagram xavfsizlik tekshiruvi (checkpoint) - "
                        "brauzerda kiring va tasdiqlang")
            if ("login required" in low or "cookies are no longer valid" in low
                    or "not logged in" in low or "please log in" in low):
                return ("Instagram sessiya rad etildi — 'Kirish' orqali qayta kiring "
                        "(sessiya eskirgan bo'lishi mumkin)")
            if "impersonate" in low:
                return "Instagram yuklash vositasi cheklangan — birozdan keyin qayta urinib ko'ring"
            if ("login" in low or "cookies" in low or "private" in low
                    or "account" in low):
                return ("Instagram login yoki ruxsat talab qilmoqda - sessiya "
                        "amaldan qolgan bo'lishi mumkin, qayta kiring")
            if ("page not found" in low or "not found" in low or "unavailable" in low
                    or "removed" in low or "expired" in low or "404" in low):
                return "Hikoya mavjud emas - ehtimol muddati tugagan (24 soat)"
            return f"Hikoya yuklanmadi: {str(exc)[:160]}"

        def _harvest(node, acc):
            if not isinstance(node, dict):
                return
            for d in (node.get("requested_downloads") or []):
                fp = d.get("filepath")
                if fp and Path(fp).exists():
                    acc.append(Path(fp).name)
            for e in (node.get("entries") or []):
                _harvest(e, acc)

        m = re.search(r"instagram\.com/stories/([^/?#]+)/([^/?#]+)", url)
        user = m.group(1) if m else None
        saved: list[str] = []
        last_err = None
        # original URL first; if it was a single-story link that 404s, retry the
        # user's whole story tray (a playlist yt-dlp resolves reliably with a session)
        targets = [url]
        if user and user != "highlights" and url.find(f"/stories/{user}/") >= 0:
            tray = f"https://www.instagram.com/stories/{user}/"
            if tray not in targets:
                targets.append(tray)
        expected = 0
        for target in targets:
            before = ({p.name for p in DOWNLOAD_DIR.glob(prefix + "_*")}
                      if DOWNLOAD_DIR.is_dir() else set())
            try:
                info = _run(target, "1-100", tray=(target != url))
                _harvest(info, saved)
                entries = [e for e in (((info or {}).get("entries") or []))
                           if isinstance(e, dict)]
                expected = max(expected, len(entries) if entries else 1)
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                _log(f"stories target={target} failed: {exc!r:.300}")
                # Partial progress still counts: files this run already wrote
                # must not be reported as a total failure.
                if DOWNLOAD_DIR.is_dir():
                    for p in sorted(DOWNLOAD_DIR.glob(prefix + "_*")):
                        if p.name not in before and p.is_file() and p.name not in saved:
                            saved.append(p.name)
            # Stop only when everything expected actually landed. The old
            # "break on any saved" returned success with ONLY the image
            # stories whenever video entries failed on the tray target.
            if saved and expected and len(saved) >= expected:
                break
        if not saved or not expected or len(saved) < expected:
            # yt-dlp missed items (rejected extractor, or video entries that
            # failed while images landed) — fill the gaps through the direct
            # web-API path with the same logged-in session, then merge.
            try:
                extra = _ig_story_fallback(url, ck)
                if extra:
                    _log(f"stories: fallback saved {len(extra)}")
                    for name in extra:
                        stem = Path(name).stem
                        core = stem[len(prefix) + 1:] if stem.startswith(prefix + "_") else stem
                        if name in saved:
                            continue
                        if core and any(core in s for s in saved):
                            continue  # same media id already downloaded via yt-dlp
                        saved.append(name)
            except Exception as exc:  # noqa: BLE001
                _log(f"ig fallback failed: {exc!r:.200}")
        if saved:
            return {"ok": True, "count": len(saved), "files": saved}
        if last_err is None and user:
            return {"ok": False, "error":
                    "Bu hikoya topilmadi - ehtimol o'chgan yoki ko'rishga ruxsat yo'q"}
        return {"ok": False, "error": _classify(last_err) if last_err
                else "Hikoya yuklanmadi"}

    # kind == "photos": scrape the image list (works for image posts / carousels)
    prefix = "rasm"
    opts = {
        "simulate": True, "skip_download": True, "extract_flat": False,
        "quiet": True, "no_warnings": True, "noplaylist": False,
        "playlist_items": "1-100", "ignoreerrors": True,
    }
    opts.update(cookie)
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"Extract: {str(exc)[:200]}"}
    if not info:
        return {"ok": False, "error": "Hech narsa topilmadi"}
    imgs = _collect_images(info)
    if not imgs:
        return {"ok": False, "error":
                "Bu linkda rasm topilmadi (video bo'lishi mumkin) yoki Instagram "
                "uchun oldin 'Kirish' orqali kiring"}
    title = _safe_stem(info.get("title") or "rasm")
    saved = []
    for i, u in enumerate(imgs[:100], 1):
        try:
            req = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0",
                                                      "Referer": url})
            ext = (urlsplit(u).path.rsplit(".", 1)[-1].lower()
                   if "." in urlsplit(u).path else "jpg")
            if ext not in IMAGE_EXTENSIONS:
                ext = "jpg"
            dest = DOWNLOAD_DIR / f"{prefix}_{title}_{i:02d}.{ext}"
            n = 0
            while dest.exists() and n < 50:
                n += 1
                dest = DOWNLOAD_DIR / f"{prefix}_{title}_{i:02d}_{n}.{ext}"
            with urllib.request.urlopen(req, timeout=30) as r, open(dest, "wb") as f:
                shutil.copyfileobj(r, f)
            if dest.stat().st_size > 128:
                saved.append(dest.name)
            else:
                dest.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001
            continue
    if not saved:
        return {"ok": False, "error": "Rasmlarni yuklab bo'lmadi (balki login kerak)"}
    return {"ok": True, "count": len(saved), "files": saved}


def _flat_thumb(e: dict) -> str:
    """Best small thumbnail for a flat search/playlist entry (no per-video probe)."""
    for t in (e.get("thumbnails") or []):
        if t.get("url"):
            return t["url"]
    u = e.get("url") or e.get("webpage_url") or ""
    m = re.search(r"(?:v=|youtu\.be/|/shorts/|/embed/|/live/)([\w-]{11})", u)
    if m:
        return f"https://i.ytimg.com/vi/{m.group(1)}/hqdefault.jpg"
    return ""


def search_query(q: str, n: int = 30) -> dict:
    """Site search through yt-dlp. If q is a YouTube channel/playlist/videos URL,
    list ALL its videos (flat, no per-video probe). Otherwise run a keyword search
    (up to 30) and retry newest-first on an empty hit. Every result carries a small
    thumbnail so the UI can show a proper card instead of a bare download button."""
    import yt_dlp  # local: honours engine hot-update
    q = (q or "").strip()
    if not q:
        return {"ok": False, "error": "So'rovni yozing"}
    n = max(1, min(1000, int(n or 30)))
    base = {"quiet": True, "no_warnings": True, "extract_flat": "in_playlist",
            "skip_download": True, "ignoreerrors": True, "socket_timeout": 25,
            "extractor_args": {"youtube": {"lazy_playlist": True}}}
    ck = _ig_cookie_path()
    if ck.exists():
        base["cookiefile"] = str(ck)

    def collect(info: dict, limit: int) -> list[dict]:
        rows: list[dict] = []
        for e in (info.get("entries") or []):
            if not e:
                continue
            url = e.get("url") or e.get("webpage_url") or ""
            if not url and e.get("id"):
                url = "https://www.youtube.com/watch?v=" + str(e["id"])
            rows.append({"title": e.get("title") or "", "url": url,
                         "duration": e.get("duration"),
                         "channel": e.get("channel") or e.get("uploader") or e.get("artist") or "",
                         "site": e.get("extractor_key") or e.get("ie_key") or "YouTube",
                         "thumbnail": _flat_thumb(e)})
            if len(rows) >= limit:
                break
        return rows

    out: list[dict] = []
    err = ""
    low = q.lower()
    is_url = low.startswith("http://") or low.startswith("https://")
    try:
        if is_url:
            # channel / @handle/videos / playlist: pull the whole flat list
            opts = dict(base)
            opts["playlist_items"] = f"1-{n}"
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(q, download=False) or {}
            out = collect(info, n)
            if not out and info.get("title"):
                out = collect({"entries": [info]}, n)
        else:
            prefixes = (f"ytsearchall:{q}",) if n >= 200 else (f"ytsearch{n}:{q}", f"ytsearchdate{n}:{q}")
            for prefix in prefixes:
                try:
                    with yt_dlp.YoutubeDL(base) as ydl:
                        info = ydl.extract_info(prefix, download=False) or {}
                    out = collect(info, n)
                except Exception as exc:  # noqa: BLE001
                    err = str(exc)[:200]
                    continue
                if out:
                    break
    except Exception as exc:  # noqa: BLE001
        err = str(exc)[:200]

    if not out:
        return {"ok": False, "error": err or "Natija topilmadi — YouTube javob bermadi; kanal/post havolasini to'g'ridan-to'g'ri yopishtirib ko'ring"}
    return {"ok": True, "results": out}


SEARCH_JOBS: dict[str, dict] = {}
SEARCH_LOCK = threading.Lock()

# Multi-source search. YouTube uses yt-dlp's native ytsearch; the other social
# networks (Instagram, X, TikTok, …) and general "web" search go through Serper
# (a Google SERP API) with a site: filter, then the returned page URLs are handed
# to yt-dlp for the actual download. Serper needs a user-supplied API key stored
# in DATA/serper.key (free tier at serper.dev). Without a key those sources tell
# the user to add one instead of silently returning nothing.
SERPER_KEY_FILE = DATA / "serper.key"
SERPER_URL = "https://google.serper.dev/search"
# source id -> site: filter ("" = whole web). Order here is also the picker order.
SEARCH_SOURCES = {
    "youtube":    "",
    "instagram":  "instagram.com",
    "x":          "x.com",
    "web":        "",
    "tiktok":     "tiktok.com",
    "facebook":   "facebook.com",
    "reddit":     "reddit.com",
    "pinterest":  "pinterest.com",
    "vimeo":      "vimeo.com",
    "twitch":     "twitch.tv",
    "soundcloud": "soundcloud.com",
    "telegram":   "t.me",
    "tumblr":     "tumblr.com",
}


def serper_key() -> str:
    try:
        return SERPER_KEY_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _serper_search(query: str, num: int = 30) -> list[dict]:
    """Call Serper and return organic results as search rows."""
    key = serper_key()
    if not key:
        raise RuntimeError("serper-key-missing")
    body = json.dumps({"q": query, "num": max(1, min(100, num))}).encode()
    req = urllib.request.Request(SERPER_URL, data=body, method="POST")
    req.add_header("X-API-KEY", key)
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", "Reel-Mobile")
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.loads(r.read().decode("utf-8", "replace"))
    rows: list[dict] = []
    for o in (data.get("organic") or []):
        link = (o.get("link") or "").strip()
        if not link:
            continue
        rows.append({
            "title": o.get("title") or link,
            "url": link,
            "duration": None,
            "channel": o.get("snippet") or "",
            "site": (o.get("sitelinks", {}) or {}).get("hostname")
                    or (link.split("/")[2] if "://" in link else ""),
            "thumbnail": o.get("image") or o.get("thumbnail") or "",
        })
    return rows


def _start_search(q: str, limit: int = 1700, source: str = "youtube") -> dict:
    """Start a background search that pages through results incrementally, so the
    UI can show them as they arrive (infinite scroll) instead of blocking on one
    slow request for all of them."""
    q = (q or "").strip()
    if not q:
        return {"ok": False, "error": "So'rovni yozing"}
    source = (source or "youtube").strip().lower()
    if source not in SEARCH_SOURCES:
        source = "youtube"
    limit = max(1, min(2000, int(limit or 1700)))
    sid = uuid.uuid4().hex[:12]
    job = {"q": q, "limit": limit, "source": source, "results": [], "done": False,
           "error": "", "cancelled": False, "lock": threading.Lock()}
    with SEARCH_LOCK:
        SEARCH_JOBS[sid] = job
        for k in list(SEARCH_JOBS.keys())[:-8]:  # keep only the 8 newest
            del SEARCH_JOBS[k]
    threading.Thread(target=_search_worker, args=(sid, q, limit, source), daemon=True).start()
    return {"ok": True, "id": sid, "source": source}


def _search_worker(sid: str, q: str, limit: int, source: str = "youtube") -> None:
    """Page the search in growing chunks so results stream into the UI instead of
    arriving in one slow batch. Each chunk appends only the entries not seen yet."""
    job = SEARCH_JOBS.get(sid)
    if not job:
        return
    if source and source != "youtube":
        _serper_worker(job, q, limit, source)
        return
    import yt_dlp  # local: honours engine hot-update
    base = {"quiet": True, "no_warnings": True, "extract_flat": "in_playlist",
            "skip_download": True, "ignoreerrors": True, "socket_timeout": 25}
    ck = _ig_cookie_path()
    if ck.exists():
        base["cookiefile"] = str(ck)
    low = q.lower()
    is_url = low.startswith("http://") or low.startswith("https://")
    seen: set[str] = set()
    start_ts = time.time()

    def ingest(info: dict) -> bool:
        for e in (info.get("entries") or []):
            if not e:
                continue
            url = e.get("url") or e.get("webpage_url") or ""
            if not url and e.get("id"):
                url = "https://www.youtube.com/watch?v=" + str(e["id"])
            if not url or url in seen:
                continue
            seen.add(url)
            row = {"title": e.get("title") or "", "url": url,
                   "duration": e.get("duration"),
                   "channel": e.get("channel") or e.get("uploader") or e.get("artist") or "",
                   "site": e.get("extractor_key") or e.get("ie_key") or "YouTube",
                   "thumbnail": _flat_thumb(e)}
            with job["lock"]:
                job["results"].append(row)
                if len(job["results"]) >= limit:
                    return True
        return False

    # Grow the result set in chunks. yt-dlp's ytsearch caps at 1000 per call, so for
    # large limits we follow up with ytsearchall (streams everything) to top up.
    steps = [s for s in (30, 90, 200, 400, 700) if s < limit] or [30]
    if limit > 700:
        steps.append(1000)
    if limit > 1000:
        steps.append("all")
    elif steps[-1] < limit:
        steps.append(limit)
    try:
        for step in steps:
            if job.get("cancelled") or time.time() - start_ts > 150:
                break
            opts = dict(base)
            if is_url:
                opts["playlist_items"] = f"1-{step}" if step != "all" else "1-1000"
                target = q
            elif step == "all":
                target = f"ytsearchall:{q}"
            else:
                target = f"ytsearch{step}:{q}"
            try:
                with yt_dlp.YoutubeDL(opts) as ydl:
                    info = ydl.extract_info(target, download=False) or {}
                if ingest(info):
                    break
            except Exception:  # noqa: BLE001
                continue
    except Exception as exc:  # noqa: BLE001
        with job["lock"]:
            if not job["results"]:
                job["error"] = str(exc)[:200]
    finally:
        with job["lock"]:
            job["done"] = True


def _serper_worker(job: dict, q: str, limit: int, source: str) -> None:
    """Stream Serper (Google) results for a non-YouTube source. Instagram/X/TikTok/…
    use a site: filter; "web" searches the whole index. Results are page links that
    yt-dlp then downloads, so the same row shape as the YouTube worker is used.
    One request returns up to 100 organic hits, which is plenty for a phone."""
    if not serper_key():
        with job["lock"]:
            job["error"] = "serper-key-missing"
            job["done"] = True
        return
    site = SEARCH_SOURCES.get(source, "")
    query = (f"site:{site} {q}" if site else q)
    try:
        page = _serper_search(query, num=min(100, limit))
        with job["lock"]:
            for row in page:
                if len(job["results"]) >= limit:
                    break
                row["site"] = row.get("site") or (site or "Web")
                job["results"].append(row)
    except Exception as exc:  # noqa: BLE001
        with job["lock"]:
            if not job["results"]:
                job["error"] = str(exc)[:200]
    finally:
        with job["lock"]:
            job["done"] = True


def _search_results(sid: str, after: int) -> dict:
    """Return the slice of a running search's results newer than `after`."""
    with SEARCH_LOCK:
        job = SEARCH_JOBS.get(sid)
    if not job:
        return {"ok": False, "error": "Qidiruv topilmadi (muddati o'tdi)"}
    after = max(0, int(after or 0))
    with job["lock"]:
        total = len(job["results"])
        batch = job["results"][after:after + 200]
        return {"ok": True, "results": batch, "total": total,
                "done": job["done"], "error": job["error"]}


def edit_media(file: str, p: dict) -> dict:
    """Mini montage: chain ffmpeg filters (trim, speed, scale, crop, rotate,
    drawtext) into one pass. Returns {ok,name,src} or {error}."""
    src = resolve_media(file)
    if src is None:
        return {"error": "Fayl topilmadi"}
    if not ffmpeg_available():
        return {"error": "Montaj uchun ffmpeg kerak (holat: Sozlamalar→ffmpeg)"}
    stamp = int(time.time() * 1000) % 100000000
    out = DOWNLOAD_DIR / f"edit_{_edit_base(src.stem)}_mini{stamp}.mp4"
    vf: list[str] = []
    pre: list[str] = []
    try:
        if p.get("start") is not None or p.get("end") is not None:
            s = max(0.0, float(p.get("start", 0) or 0))
            pre += ["-ss", str(s)]
            if p.get("end") is not None:
                e = max(s + 0.5, float(p.get("end") or 0))
                pre += ["-t", str(e - s)]
        f = p.get("speed")
        if f not in (None, "", 0):
            fv = min(2.0, max(0.5, float(f)))
            vf.append(f"setpts=PTS/{fv}")
        if p.get("rotate") in (90, 180, 270, "90", "180", "270"):
            rot = int(p["rotate"])
            vf.append({90: "transpose=1", 180: "transpose=2,transpose=2",
                       270: "transpose=2"}[rot])
        if p.get("crop"):
            cw, ch = int(p["crop"].get("w", 0) or 0), int(p["crop"].get("h", 0) or 0)
            if cw > 0 and ch > 0:
                vf.append(f"crop={cw}:{ch}:{p['crop'].get('x', 0) or 0}:{p['crop'].get('y', 0) or 0}")
        if p.get("width"):
            w = max(2, int(p["width"]))
            vf.append(f"scale={w}:-2")
        if p.get("text"):
            safe = re.sub(r"[\\':\[\],;]", "", str(p["text"]))[:60]
            vf.append(f"drawtext=text='{safe}':fontcolor=white:fontsize=24:"
                      f"box=1:boxcolor=black@0.5:boxborderw=8:x=(w-text_w)/2:y=h-th-20")
    except (TypeError, ValueError):
        return {"error": "Parametr xato"}
    if not vf:
        return {"error": "Hech qanday o'zgartirish tanlanmadi"}
    chain = ",".join(vf)
    has_speed = p.get("speed") not in (None, "", 0)
    if has_speed:
        fv = min(2.0, max(0.5, float(p["speed"])))
        fc = f"[0:v]{chain}[v];[0:a]atempo={fv}[a]"
        maps = ["-map", "[v]", "-map", "[a]"]
    else:
        fc = f"[0:v]{chain}[v]"
        maps = ["-map", "[v]", "-map", "0:a?"]
    args = ["-y", *pre, "-i", str(src), "-filter_complex", fc, *maps,
            "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", str(out)]
    rc, err = run_ffmpeg(args, timeout=600)
    if rc != 0 or not out.is_file() or out.stat().st_size < 128:
        try:
            out.unlink()
        except OSError:
            pass
        return {"error": (err or "ffmpeg xato")[:300]}
    return {"ok": True, "name": out.name, "src": "/media/" + quote(out.name)}


def _translate_srt(text: str, target: str) -> str:
    """Best-effort: translate each subtitle line via Google's free endpoint."""
    def tr(line: str) -> str:
        if not line.strip():
            return line
        try:
            q = quote(line)
            u = f"https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl={target}&dt=t&q={q}"
            req = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=12) as r:
                data = json.loads(r.read().decode("utf-8", "replace"))
            return "".join(seg[0] for seg in (data[0] or []) if seg and seg[0]) or line
        except Exception:  # noqa: BLE001
            return line
    out_lines = []
    budget = 400  # cap sequential network requests so a long SRT can't hammer the phone
    for ln in text.splitlines():
        s = ln.strip()
        if not s or s.isdigit() or "-->" in s:
            out_lines.append(ln)
        elif budget > 0:
            budget -= 1
            out_lines.append(tr(ln))
        else:
            out_lines.append(ln)
    return "\n".join(out_lines)


def subtitle_for(url: str, lang: str = "en", translate_to: str = "") -> dict:
    """Fetch (auto) subtitles for a URL as .srt; optionally machine-translate them."""
    import yt_dlp  # local: honours engine hot-update
    lang = (lang or "en")[:8]
    opts = {
        "quiet": True, "no_warnings": True, "skip_download": True,
        "writesubtitles": True, "writeautomaticsub": True,
        "sub_langs": f"{lang},en.*,auto", "sub_format": "srt/best",
        "outtmpl": str(DOWNLOAD_DIR / "sub_%(id).10B.%(ext)s"),
    }
    ck = _ig_cookie_path()
    if ck.exists():
        opts["cookiefile"] = str(ck)
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)[:200]}
    vid = str(info.get("id", ""))[:10] if info else ""
    cands = sorted(DOWNLOAD_DIR.glob(f"sub_{vid}*"))
    cands = [c for c in cands if c.suffix.lower() in (".srt", ".vtt")]
    if not cands:
        return {"ok": False, "error": "Subtitr topilmadi (saytda yo'q yoki tarjima kerak)"}
    srt = cands[0]
    name = srt.name
    if translate_to:
        try:
            txt = srt.read_text(encoding="utf-8", errors="replace")
            tr = _translate_srt(txt, translate_to[:8])
            out = DOWNLOAD_DIR / f"{srt.stem}_{translate_to[:8]}.srt"
            out.write_text(tr, encoding="utf-8")
            name = out.name
        except OSError:
            pass
    return {"ok": True, "name": name, "src": "/media/" + quote(name)}


UPLOAD_CFG = DATA / "upload.json"


def upload_config() -> dict:
    try:
        return json.loads(UPLOAD_CFG.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_upload_config(cfg: dict) -> dict:
    try:
        UPLOAD_CFG.parent.mkdir(parents=True, exist_ok=True)
        UPLOAD_CFG.write_text(json.dumps(cfg), encoding="utf-8")
        return {"ok": True}
    except OSError as exc:
        return {"ok": False, "error": str(exc)[:120]}


def upload_file(file: str, dest: str) -> dict:
    """Send a saved file to Telegram bot or WebDAV (config in upload.json)."""
    src = resolve_media(file)
    if src is None:
        return {"error": "Fayl topilmadi"}
    cfg = upload_config()
    # Bound peak RAM: a phone's Python heap is small, so refuse files that would
    # OOM the app before we read them. (urllib buffers the whole body, so we must
    # cap the size rather than stream.)
    try:
        size = src.stat().st_size
    except OSError as exc:
        return {"error": str(exc)[:120]}
    if size > 200 * 1024 * 1024:
        return {"error": "Fayl juda katta (>200 MB) — telefon xotirasiga sig'maydi"}
    if dest == "telegram" and size > 49 * 1024 * 1024:
        return {"error": "Telegram boti 50 MB dan katta faylni qabul qilmaydi"}
    try:
        data = src.read_bytes()
    except OSError as exc:
        return {"error": str(exc)[:120]}
    if dest == "telegram":
        tg = cfg.get("telegram") or {}
        token, chat = str(tg.get("token", "")).strip(), str(tg.get("chat", "")).strip()
        if not token or not chat:
            return {"error": "Telegram sozlanmagan (Sozlamalar: token + chat)"}
        boundary = "----reel" + uuid.uuid4().hex
        fields = {"chat_id": chat}
        parts = []
        for k, v in fields.items():
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
        disp = f'--{boundary}\r\nContent-Disposition: form-data; name="document"; filename="{src.name}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode()
        parts += [disp, data, f'\r\n--{boundary}--\r\n'.encode()]
        body = b"".join(parts)
        req = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendDocument",
                                     data=body, method="POST")
        req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                resp = json.loads(r.read().decode("utf-8", "replace"))
            if resp.get("ok"):
                return {"ok": True, "sent": src.name, "to": "Telegram"}
            return {"error": resp.get("description", "Telegram xatosi")[:200]}
        except Exception as exc:  # noqa: BLE001
            return {"error": "Telegram: " + str(exc)[:160]}
    if dest == "webdav":
        wd = cfg.get("webdav") or {}
        url, user, pw = str(wd.get("url", "")).strip(), str(wd.get("user", "")), str(wd.get("pass", ""))
        if not url:
            return {"error": "WebDAV sozlanmagan (Sozlamalar: URL/user/parol)"}
        base = url.rstrip("/")
        target = f"{base}/{quote(src.name)}"
        import base64
        req = urllib.request.Request(target, data=data, method="PUT")
        if user:
            tok = base64.b64encode(f"{user}:{pw}".encode()).decode()
            req.add_header("Authorization", "Basic " + tok)
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                return {"ok": True, "sent": src.name, "to": "WebDAV", "status": r.status}
        except Exception as exc:  # noqa: BLE001
            return {"error": "WebDAV: " + str(exc)[:160]}
    return {"error": "Noma'lum manzil"}


_WHISPER_MODEL = None
_WHISPER_NAME = ""


def whisper_transcribe(file: str, lang: str = "", model_size: str = "base") -> dict:
    """Transcribe a saved audio/video to .srt with faster-whisper. Runs where the
    model can (the PC server); on the phone APK faster-whisper is absent and we
    say so honestly. Audio is decoded with ffmpeg to 16k mono to avoid PyAV issues."""
    src = resolve_media(file)
    if src is None:
        return {"error": "Fayl topilmadi"}
    try:
        import numpy as np
        from faster_whisper import WhisperModel
    except Exception:  # noqa: BLE001
        return {"ok": False, "error":
                "Whisper telefonning o'zida ishlamaydi (NDK/model yo'q) — "
                "kompyuterdagi serverga ulang va qayta urinib ko'ring"}
    global _WHISPER_MODEL, _WHISPER_NAME
    if _WHISPER_MODEL is None or _WHISPER_NAME != model_size:
        try:
            _WHISPER_MODEL = WhisperModel(model_size, device="cpu", compute_type="int8")
            _WHISPER_NAME = model_size
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": "model: " + str(exc)[:160]}
    wav = DATA / ("whisper_%d.wav" % (int(time.time() * 1000) % 1000000))
    rc, err = run_ffmpeg(["-y", "-i", str(src), "-ac", "1", "-ar", "16000", str(wav)], timeout=180)
    if rc != 0 or not wav.is_file():
        return {"ok": False, "error": "audio decode: " + (err or "xato")[:160]}
    try:
        import wave
        w = wave.open(str(wav), "rb")
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
        w.close()
        segs, info = _WHISPER_MODEL.transcribe(pcm, language=(lang or None), beam_size=1)
    except Exception as exc:  # noqa: BLE001
        wav.unlink(missing_ok=True)
        return {"ok": False, "error": str(exc)[:200]}
    wav.unlink(missing_ok=True)

    def ts(sec):
        h = int(sec // 3600); m = int((sec % 3600) // 60); s = sec % 60
        return f"{h:02}:{m:02}:{s:06.3f}".replace(".", ",")
    stamp = int(time.time() * 1000) % 100000000
    out = DOWNLOAD_DIR / f"{src.stem[:50]}_whisper{stamp}.srt"
    lines = []
    idx = 1
    for seg in segs:
        lines.append(f"{idx}\n{ts(seg.start)} --> {ts(seg.end)}\n{seg.text.strip()}\n")
        idx += 1
    out.write_text("\n".join(lines), encoding="utf-8")
    return {"ok": True, "name": out.name, "src": "/media/" + quote(out.name),
            "language": getattr(info, "language", "")}


def formats_for(url: str) -> dict:
    """List every downloadable format for a URL (advanced quality control)."""
    import yt_dlp  # local: honours engine hot-update
    opts = {"quiet": True, "no_warnings": True, "simulate": True, "noplaylist": True}
    ck = _ig_cookie_path()
    if ck.exists():
        opts["cookiefile"] = str(ck)
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)[:200]}
    out = []
    for f in (info.get("formats") or []):
        out.append({
            "id": f.get("format_id"), "ext": f.get("ext"),
            "res": f.get("resolution") or (str(f.get("height")) + "p" if f.get("height") else ""),
            "fps": f.get("fps"), "vcodec": f.get("vcodec"), "acodec": f.get("acodec"),
            "size": f.get("filesize") or f.get("filesize_approx"),
            "note": f.get("format_note") or "", "label": f.get("format") or "",
        })
    return {"ok": True, "title": info.get("title"), "formats": out}


AUDIO_OUT = {"mp3": "mp3", "m4a": "m4a", "flac": "flac", "ogg": "ogg", "wav": "wav"}


def convert_media(file: str, op: str, p: dict) -> dict:
    """ffmpeg transformations on a saved file. Returns {ok,name,src} or {error}."""
    src = resolve_media(file)
    if src is None:
        return {"error": "Fayl topilmadi"}
    stamp = int(time.time() * 1000) % 100000000
    out = None
    args = None
    try:
        if op == "trim":
            start = max(0.0, float(p.get("start", 0) or 0))
            end = max(start + 0.5, float(p.get("end", 0) or 0))
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_trim{stamp}{src.suffix}"
            args = ["-y", "-ss", str(start), "-to", str(end), "-i", str(src), "-c", "copy", str(out)]
        elif op == "speed":
            f = min(2.0, max(0.5, float(p.get("factor", 1) or 1)))
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_x{int(f*100)}{stamp}.mp4"
            args = ["-y", "-i", str(src), "-filter_complex",
                    f"[0:v]setpts=PTS/{f}[v];[0:a]atempo={f}[a]",
                    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast",
                    "-c:a", "aac", str(out)]
        elif op == "reverse":
            rdur = media_duration(src)
            if rdur <= 0 or rdur > FF_REVERSE_MAX_SECONDS:
                return {"error": f"Teskari aylantirish uchun video ≤{FF_REVERSE_MAX_SECONDS}s "
                                 "bo'lishi kerak (avval Kesish bilan qisqartiring)"}
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_rev{stamp}.mp4"
            args = ["-y", "-i", str(src), "-vf", "reverse", "-af", "areverse",
                    "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", str(out)]
        elif op == "audio":
            fmt = str(p.get("format", "mp3")).lower()
            if fmt not in AUDIO_OUT:
                return {"error": "Noma'lum audio format"}
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_{fmt}{stamp}.{fmt}"
            codec = {"mp3": "libmp3lame", "m4a": "aac", "flac": "flac",
                     "ogg": "libvorbis", "wav": "pcm_s16le"}[fmt]
            args = ["-y", "-i", str(src), "-vn", "-acodec", codec, "-q:a", "2", str(out)]
        elif op == "webp":
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_webp{stamp}.webp"
            args = ["-y", "-i", str(src), "-vf", "scale=480:-1:flags=lanczos",
                    "-loop", "0", "-c:v", "libwebp", "-quality", "80", str(out)]
        elif op == "scale":
            w = max(1, int(p.get("width", 720) or 720))
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_{w}p{stamp}.mp4"
            args = ["-y", "-i", str(src), "-vf", f"scale={w}:-2",
                    "-c:v", "libx264", "-preset", "veryfast", "-c:a", "copy", str(out)]
        elif op == "merge":
            files = p.get("files") or []
            if len(files) < 2:
                return {"error": "Birlashtirish uchun kamida 2 fayl kerak"}
            paths = []
            for fn in files[:10]:
                r = resolve_media(fn)
                if r is None:
                    return {"error": f"Topilmadi: {fn}"}
                paths.append(r)
            out = DOWNLOAD_DIR / f"merged_{stamp}.mp4"
            inp = []
            for r in paths:
                inp += ["-i", str(r)]
            n = len(paths)
            fc = "".join(f"[{i}:v:0][{i}:a:0]" for i in range(n)) + f"concat=n={n}:v=1:a=1[v][a]"
            args = ["-y", *inp, "-filter_complex", fc, "-map", "[v]", "-map", "[a]",
                    "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", str(out)]
        elif op == "mixbgm":
            bgm = resolve_media(str(p.get("bgm") or ""))
            if bgm is None:
                return {"error": "Musiqa fayli topilmadi"}
            try:
                vol = min(1.0, max(0.05, float(p.get("vol", 0.18) or 0.18)))
            except (TypeError, ValueError):
                vol = 0.18
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_bgm{stamp}.mp4"
            args = ["-y", "-i", str(src), "-stream_loop", "-1", "-i", str(bgm),
                    "-filter_complex",
                    f"[0:a]volume=1.0[a0];[1:a]volume={vol}[a1];"
                    "[a0][a1]amix=inputs=2:duration=first:dropout_transition=2[a]",
                    "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac",
                    "-shortest", str(out)]
        elif op == "mp3cover":
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_cover{stamp}.mp3"
            args = ["-y", "-i", str(src), "-i", str(src),
                    "-map", "0:a", "-map", "1:v:0", "-frames:v", "1",
                    "-c:a", "libmp3lame", "-q:a", "2", "-c:v", "mjpeg",
                    "-id3v2_version", "3",
                    "-metadata:s:v", "title=Album cover",
                    "-metadata:s:v", "comment=Cover (front)", str(out)]
        elif op == "burnsub":
            lang = str(p.get("lang", "en") or "en").lower()
            side = None
            for cand in sorted(DOWNLOAD_DIR.glob(src.stem + "." + lang + ".*")):
                if cand.suffix.lower() in (".srt", ".vtt", ".ass"):
                    side = cand
                    break
            if side is None:
                for cand in sorted(DOWNLOAD_DIR.glob(src.stem + ".*")):
                    if cand.suffix.lower() in (".srt", ".vtt", ".ass"):
                        side = cand
                        break
            if side is None:
                return {"error": "Avval videoga subtitr yuklang (Qo'shimcha → Subtitr)"}
            try:
                fsize = min(72, max(12, int(p.get("size", 24) or 24)))
            except (TypeError, ValueError):
                fsize = 24
            color = {"white": "&HFFFFFF", "yellow": "&H00FFFF",
                     "cyan": "&H00FFFF00"}.get(str(p.get("color", "white")).lower(), "&HFFFFFF")
            align = "10" if str(p.get("pos", "bottom")).lower().startswith("top") else "2"
            esc = str(side).replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
            vf = (f"subtitles='{esc}':force_style='FontSize={fsize},"
                  f"PrimaryColour={color},Alignment={align}'")
            out = DOWNLOAD_DIR / f"{src.stem[:60]}_sub{stamp}.mp4"
            args = ["-y", "-i", str(src), "-vf", vf, "-c:v", "libx264",
                    "-preset", "veryfast", "-c:a", "copy", str(out)]
        else:
            return {"error": "Noma'lum amaliyot"}
    except (TypeError, ValueError):
        return {"error": "Parametr xato"}
    if args is None or out is None:
        return {"error": "Rejalashtirilmadi"}
    rc, err = run_ffmpeg(args, timeout=600)
    if rc != 0 or not out.is_file() or out.stat().st_size < 128:
        try:
            out.unlink()
        except OSError:
            pass
        return {"error": (err or "ffmpeg xato")[:300]}
    return {"ok": True, "name": out.name, "src": "/media/" + quote(out.name)}


THUMB_DIR = DATA / "thumbs"

# --- thumbnail pipeline: one background worker, never blocks a request thread ---
# On a 4 GB phone (A05s) a synchronous ffmpeg poster grab during library open froze
# the UI: dozens of /api/thumb requests queued on FF_LOCK. Instead /api/thumb returns
# a light placeholder instantly and this worker fills the cache when the engine is idle.
_THUMB_Q: "queue.Queue[str]" = queue.Queue(maxsize=256)
_THUMB_LOCK = threading.Lock()
_THUMB_QUEUED: set[str] = set()          # dedupe pending work by cache key
_THUMB_NEG: dict[str, float] = {}        # cache key -> retry-after epoch (failed gen)
_THUMB_NEG_TTL = 300                     # 5 min: don't re-fail on every scroll
_active_jobs = 0                         # downloads currently holding an ACTIVE slot
_ACTIVE_JOBS_LOCK = threading.Lock()
_THUMB_PLACEHOLDER = (
    b'<svg xmlns="http://www.w3.org/2000/svg" width="240" height="135">'
    b'<rect width="100%" height="100%" fill="#1c1c1e"/></svg>'
)


def _thumb_key(src: Path) -> str:
    try:
        return hashlib.md5(f"{src.name}|{int(src.stat().st_mtime)}|{src.stat().st_size}".encode()).hexdigest()
    except OSError:
        return hashlib.md5(src.name.encode()).hexdigest()


def _thumb_cached(key: str) -> bool:
    c = THUMB_DIR / (key + ".jpg")
    try:
        return c.is_file() and c.stat().st_size > 0
    except OSError:
        return False


def _thumb_neg_active(key: str) -> bool:
    exp = _THUMB_NEG.get(key)
    if exp is None:
        return False
    if time.time() > exp:
        _THUMB_NEG.pop(key, None)
        return False
    return True


def queue_thumb(name: str) -> None:
    """Best-effort: enqueue poster generation for a DOWNLOAD_DIR-relative file.
    No-op if it is an image (served directly), audio (no poster), already cached,
    freshly failed, or already queued. Cheap and non-blocking."""
    src = resolve_media(name)
    if src is None:
        return
    ext = src.suffix[1:].lower()
    if ext in IMAGE_EXTENSIONS and ext != "gif":
        return
    if ext not in MEDIA_EXTENSIONS and ext != "gif":
        return
    key = _thumb_key(src)
    if _thumb_cached(key) or _thumb_neg_active(key):
        return
    with _THUMB_LOCK:
        if key in _THUMB_QUEUED:
            return
        _THUMB_QUEUED.add(key)
    try:
        _THUMB_Q.put_nowait(name)
    except queue.Full:
        with _THUMB_LOCK:
            _THUMB_QUEUED.discard(key)


def _thumb_worker_loop() -> None:
    while True:
        name = _THUMB_Q.get()
        try:
            src = resolve_media(name)
            if src is None:
                continue
            key = _thumb_key(src)
            with _THUMB_LOCK:
                _THUMB_QUEUED.discard(key)
            if _thumb_cached(key) or _thumb_neg_active(key):
                continue
            # Posters are optional: never compete with an active download or a
            # busy ffmpeg. The next /api/thumb view re-enqueues it.
            with _ACTIVE_JOBS_LOCK:
                busy = _active_jobs > 0
            if busy:
                continue
            if not FF_LOCK.acquire(blocking=False):
                continue
            FF_LOCK.release()
            if thumb_bytes(name, timeout=12) is None:
                _THUMB_NEG[key] = time.time() + _THUMB_NEG_TTL
        except Exception:  # noqa: BLE001 - worker must never die
            pass
        finally:
            _THUMB_Q.task_done()


threading.Thread(target=_thumb_worker_loop, name="reel-thumb-worker", daemon=True).start()


def thumb_bytes(name: str, timeout: int = 30) -> tuple[bytes, str] | None:
    """A small poster image for a library file (video -> first frame via ffmpeg,
    image -> itself), cached on disk. Returns (bytes, content_type) or None."""
    src = resolve_media(name)
    if src is None:
        return None
    ext = src.suffix[1:].lower()
    # a GIF is animated and can be many MB; don't serve the whole file as a tiny
    # poster. Fall through to the first-frame extractor below (like a video) so the
    # GIF tab shows a light static thumbnail, matching the Video tab.
    if ext in IMAGE_EXTENSIONS and ext != "gif":
        try:
            return src.read_bytes(), (mimetypes.guess_type(src.name)[0] or "image/jpeg")
        except OSError:
            return None
    if ext not in MEDIA_EXTENSIONS and ext != "gif":
        return None  # audio: no poster
    try:
        mtime = int(src.stat().st_mtime)
        size = src.stat().st_size
    except OSError:
        return None
    THUMB_DIR.mkdir(parents=True, exist_ok=True)
    key = _thumb_key(src)
    cache = THUMB_DIR / (key + ".jpg")
    if cache.is_file() and cache.stat().st_size > 0:
        try:
            return cache.read_bytes(), "image/jpeg"
        except OSError:
            pass
    if _thumb_neg_active(key):
        return None  # recently failed; don't retry every scroll
    if not ffmpeg_available():
        return None  # cannot extract a frame without ffmpeg
    # Unique temp name so the background pregen and an on-demand /api/thumb never
    # write the same ".part.jpg" and corrupt each other's output.
    tmp = THUMB_DIR / (key + "." + uuid.uuid4().hex + ".part.jpg")
    # GIFs are often only a few frames; seeking to 1s can land past the end and
    # yield nothing. Take the first frame for gifs, a 1s-in frame for videos.
    seek = [] if ext == "gif" else ["-ss", "1"]
    rc, _err = run_ffmpeg(["-y", *seek, "-i", str(src), "-frames:v", "1",
                           "-vf", "scale=240:-2", "-q:v", "4", str(tmp)], timeout=timeout)
    if rc != 0 or not tmp.is_file() or tmp.stat().st_size < 64:
        try:
            tmp.unlink()
        except OSError:
            pass
        _THUMB_NEG[key] = time.time() + _THUMB_NEG_TTL
        return None
    try:
        tmp.replace(cache)
        return cache.read_bytes(), "image/jpeg"
    except OSError:
        return None


def _pregen_poster(filepath: str) -> None:
    """Queue a poster for a freshly finished download. Non-blocking: it just adds
    the file to the single thumbnail worker's queue (skipped if cached/failed/busy).
    The engine is deferred on cold start, so warming now means the library shows a
    thumbnail without ever making a request thread wait on ffmpeg."""
    try:
        if not filepath:
            return
        p = Path(filepath)
        if not p.is_file():
            return
        if p.suffix[1:].lower() not in (MEDIA_EXTENSIONS | {"gif"}):
            return  # audio has no poster
        rel = str(p.resolve().relative_to(DOWNLOAD_DIR.resolve())).replace("\\", "/")
        queue_thumb(rel)
    except Exception:  # noqa: BLE001 - pre-warm is strictly optional
        pass


# yt-dlp names its per-format fragments "<title> [id].f398.mp4" and the merge
# scratch file "<title> [id].temp.mp4". Both end in a real media extension, so a
# suffix test alone lets them into the library as unplayable "duplicates" of a
# video that is already there. The stem is "<name>[id]" for a finished file, so
# these endings only ever appear on leftovers.
INTERMEDIATE_RE = re.compile(r"\.(?:f\d+|temp|part\d*|ytdl|unwanted)$", re.IGNORECASE)


def list_files(ext_set: set[str], kind: str = "video") -> list[dict]:
    files = []
    if not DOWNLOAD_DIR.is_dir():
        return files
    # One subfolder level deep (filename-template folders like "YouTube/…"):
    # files there are library files too, addressed by their relative path.
    entries: list[Path] = []
    for entry in DOWNLOAD_DIR.iterdir():
        if entry.is_dir() and not entry.name.startswith("."):
            entries.extend(sorted(entry.iterdir()))
        elif entry.is_file():
            entries.append(entry)
    for entry in entries:
        if not entry.is_file() or entry.name.startswith("."):
            continue
        is_edit = entry.name.startswith("edit_")
        is_story = entry.name.startswith("hikoya_")
        is_vault = entry.name.startswith("vault_")
        if kind == "vault":
            if not is_vault:
                continue
        elif is_vault:
            continue  # hidden vault files only show in the Yashirin tab
        ext = entry.suffix[1:].lower()
        if kind == "edited":
            if not is_edit or ext not in (MEDIA_EXTENSIONS | AUDIO_EXTENSIONS | IMAGE_EXTENSIONS):
                continue
        elif is_edit:
            continue  # edit-studio outputs live only in the "Tahrirlangan" tab
        elif kind == "stories":
            if not is_story:
                continue
        elif kind == "gif":
            if ext != "gif":
                continue
        else:
            if ext not in ext_set:
                continue
            if kind == "photos" and (is_story or ext == "gif"):
                continue  # stories and GIFs live in their own tabs
        if INTERMEDIATE_RE.search(entry.stem):
            continue
        try:
            info = entry.stat()
        except OSError:
            continue  # vanished mid-scan
        if info.st_size <= 0:
            continue  # a 0-byte leftover (crashed/killed job) is not a real file
        files.append({"name": entry.relative_to(DOWNLOAD_DIR).as_posix(),
                      "extension": entry.suffix[1:].lower(),
                      "size": info.st_size, "modifiedAt": info.st_mtime})
    files.sort(key=lambda f: f["modifiedAt"], reverse=True)
    # Flag same-size+ext files as likely duplicates (cheap, no hashing of
    # whole files on the phone) so the UI can offer a cleanup.
    seen: dict[tuple, int] = {}
    for f in files:
        key = (f["size"], f["extension"])
        seen[key] = seen.get(key, 0) + 1
    for f in files:
        f["dup"] = seen[(f["size"], f["extension"])] > 1
    return files[:LIST_LIMIT]


def dedupe_files() -> dict:
    """Move all-but-the-newest of identical (size, extension) files to .trash.
    Keeps the newest per group, so nothing the user most recently saved is lost."""
    if not DOWNLOAD_DIR.is_dir():
        return {"ok": True, "removed": [], "freed": 0}
    groups: dict[tuple, list] = {}
    for entry in DOWNLOAD_DIR.iterdir():
        if not entry.is_file() or entry.name.startswith("."):
            continue
        if INTERMEDIATE_RE.search(entry.stem):
            continue
        try:
            st = entry.stat()
        except OSError:
            continue
        groups.setdefault((st.st_size, entry.suffix.lower()), []).append((st.st_mtime, entry))
    trash = DOWNLOAD_DIR / ".trash"
    removed, freed = [], 0
    for (_size, _ext), items in groups.items():
        if len(items) < 2:
            continue
        items.sort(key=lambda t: t[0], reverse=True)  # newest first
        for _mtime, entry in items[1:]:
            try:
                freed += entry.stat().st_size
            except OSError:
                pass
            try:
                trash.mkdir(parents=True, exist_ok=True)
                dest = trash / entry.name
                n = 0
                while dest.exists():
                    n += 1
                    dest = trash / f"{entry.stem}_{n}{entry.suffix}"
                entry.replace(dest)
                removed.append(entry.name)
            except OSError:
                pass
    return {"ok": True, "removed": removed, "freed": freed}


def _dir_size(p: Path) -> int:
    total = 0
    if not p.is_dir():
        return 0
    for root, _dirs, names in os.walk(p):
        for n in names:
            try:
                total += (Path(root) / n).stat().st_size
            except OSError:
                pass
    return total


def storage_info() -> dict:
    downloads = 0
    if DOWNLOAD_DIR.is_dir():
        for entry in DOWNLOAD_DIR.iterdir():
            if entry.is_file():
                try:
                    downloads += entry.stat().st_size
                except OSError:
                    pass
            elif entry.is_dir() and not entry.name.startswith("."):
                downloads += _dir_size(entry)
    trash = _dir_size(DATA / ".trash") + _dir_size(DOWNLOAD_DIR / ".trash")
    partials = _dir_size(DOWNLOAD_DIR / ".partials")
    return {"downloads": downloads, "trash": trash, "partials": partials}


def trash_clear(days: int = 0) -> dict:
    """Hard-delete trash files (all, or older than `days`). Trash is the
    recoverable bin — clearing it is the user's explicit action here."""
    cutoff = time.time() - days * 86400 if days and days > 0 else None
    freed = removed = 0
    for base in (DATA / ".trash", DOWNLOAD_DIR / ".trash"):
        if not base.is_dir():
            continue
        for entry in list(base.iterdir()):
            if not entry.is_file():
                continue
            try:
                st = entry.stat()
                if cutoff is not None and st.st_mtime >= cutoff:
                    continue
                entry.unlink()
                freed += st.st_size
                removed += 1
            except OSError:
                pass
    return {"ok": True, "removed": removed, "freed": freed}


def _hash_key(p: Path) -> str:
    import hashlib
    h = hashlib.md5()
    size = p.stat().st_size
    with p.open("rb") as fh:
        if size <= 2 * 1024 * 1024:
            while True:
                chunk = fh.read(1 << 20)
                if not chunk:
                    break
                h.update(chunk)
        else:  # head+tail sampling is enough to separate distinct files
            h.update(fh.read(1 << 20))
            fh.seek(size - (1 << 20))
            h.update(fh.read(1 << 20))
    return h.hexdigest()


def dedup_hash_scan(apply: bool = False) -> dict:
    """Hash-verified duplicates (same size AND same content key). With
    apply=True every copy but the newest moves to .trash."""
    groups: dict[tuple, list[Path]] = {}
    if not DOWNLOAD_DIR.is_dir():
        return {"ok": True, "groups": [], "removed": 0, "freed": 0}
    for entry in DOWNLOAD_DIR.iterdir():
        if not entry.is_file() or entry.name.startswith("."):
            continue
        if INTERMEDIATE_RE.search(entry.stem):
            continue
        try:
            st = entry.stat()
        except OSError:
            continue
        if st.st_size <= 0:
            continue
        groups.setdefault((st.st_size, entry.suffix.lower()), []).append(entry)
    out, removed, freed = [], 0, 0
    trash = DOWNLOAD_DIR / ".trash"
    for (size, _ext), items in groups.items():
        if len(items) < 2:
            continue
        by_hash: dict[str, list[Path]] = {}
        for p in items:
            try:
                by_hash.setdefault(_hash_key(p), []).append(p)
            except OSError:
                pass
        for dupes in by_hash.values():
            if len(dupes) < 2:
                continue
            dupes.sort(key=lambda p: p.stat().st_mtime, reverse=True)
            out.append({"size": size, "files": [p.name for p in dupes]})
            if apply:
                for p in dupes[1:]:
                    try:
                        freed += p.stat().st_size
                        trash.mkdir(parents=True, exist_ok=True)
                        dest = trash / p.name
                        n = 0
                        while dest.exists():
                            n += 1
                            dest = trash / f"{p.stem}_{n}{p.suffix}"
                        p.replace(dest)
                        removed += 1
                    except OSError:
                        pass
    return {"ok": True, "groups": out, "removed": removed, "freed": freed}


def _playlist_entries(url: str) -> dict:
    import yt_dlp
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "extract_flat": True, "playlistend": 100, "socket_timeout": 30}
    ck = _ig_cookie_path()
    if ck.is_file():
        opts["cookiefile"] = str(ck)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False) or {}
    entries = []
    for i, e in enumerate(info.get("entries") or []):
        if not isinstance(e, dict):
            continue
        entries.append({"i": i + 1,
                        "title": e.get("title") or e.get("id") or "?",
                        "duration": e.get("duration")})
    return {"title": info.get("title") or "", "entries": entries[:100]}


_SIZE_CACHE: dict = {}


def _approx_size(url: str, preset: str) -> dict:
    key = (url, preset)
    hit = _SIZE_CACHE.get(key)
    if hit and time.time() - hit[0] < 300:
        return hit[1]
    import yt_dlp
    if preset in AUDIO_PRESETS:
        fmt = "bestaudio/best"
    elif str(preset).isdigit():
        fmt = f"b[height<={preset}]+b[acodec!=none]/b[height<={preset}]/b/best"
    else:
        fmt = "best[height<=720]/best"
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "format": fmt, "socket_timeout": 30, "noplaylist": True}
    ck = _ig_cookie_path()
    if ck.is_file():
        opts["cookiefile"] = str(ck)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False) or {}
    if info.get("_type") == "playlist" and info.get("entries"):
        info = next((e for e in info["entries"] if e), {}) or {}
    out = {"bytes": info.get("filesize_approx") or info.get("filesize"),
           "ext": info.get("ext") or ""}
    if len(_SIZE_CACHE) > 32:
        _SIZE_CACHE.clear()
    _SIZE_CACHE[key] = (time.time(), out)
    return out


def probe_payload_alt(url: str, client: str) -> dict:
    """Probe through an alternate YouTube client (bot-check retry path)."""
    import yt_dlp
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "socket_timeout": 60,
            "extractor_args": {"youtube": {"player_client": [client]}}}
    ck = _ig_cookie_path()
    if ck.is_file():
        opts["cookiefile"] = str(ck)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False) or {}
    entries = info.get("entries") or []
    if info.get("_type") == "playlist" and entries:
        first = next((e for e in entries if e), {}) or {}
        return {"title": info.get("title") or first.get("title") or "",
                "extractor": info.get("extractor") or "youtube",
                "uploader": info.get("uploader") or "",
                "duration": first.get("duration"), "resolution": "",
                "heights": [], "thumbnail": first.get("thumbnail") or "",
                "isPlaylist": True, "nEntries": len(entries),
                "resolvedUrl": url}
    heights = sorted({f.get("height") for f in (info.get("formats") or [])
                      if f.get("height")}, reverse=True)
    heights = [h for h in heights if presets.has_preset(str(h))]
    return {"title": info.get("title") or "",
            "extractor": info.get("extractor") or "",
            "uploader": info.get("uploader") or "",
            "duration": info.get("duration"),
            "resolution": info.get("resolution") or "",
            "heights": heights, "thumbnail": info.get("thumbnail") or "",
            "isPlaylist": False, "nEntries": None, "resolvedUrl": url}


def _all_library_rels() -> list[str]:
    out: list[str] = []
    if not DOWNLOAD_DIR.is_dir():
        return out
    entries: list[Path] = []
    for e in DOWNLOAD_DIR.iterdir():
        if e.is_file():
            entries.append(e)
        elif e.is_dir() and not e.name.startswith("."):
            entries.extend([x for x in e.iterdir() if x.is_file()])
    for e in entries:
        if e.name.startswith(".") or e.name.startswith("vault_"):
            continue
        if e.suffix[1:].lower() not in (MEDIA_EXTENSIONS | AUDIO_EXTENSIONS | IMAGE_EXTENSIONS):
            continue
        if INTERMEDIATE_RE.search(e.stem):
            continue
        out.append(e.relative_to(DOWNLOAD_DIR).as_posix())
    return sorted(out)


def organize_by_month() -> dict:
    """Move top-level media files into YYYY-MM subfolders by mtime."""
    moved = 0
    if not DOWNLOAD_DIR.is_dir():
        return {"ok": True, "moved": 0}
    for entry in list(DOWNLOAD_DIR.iterdir()):
        if not entry.is_file() or entry.name.startswith(".") or entry.name.startswith("vault_"):
            continue
        if INTERMEDIATE_RE.search(entry.stem):
            continue
        if entry.suffix[1:].lower() not in (MEDIA_EXTENSIONS | AUDIO_EXTENSIONS | IMAGE_EXTENSIONS):
            continue
        try:
            mt = entry.stat().st_mtime
        except OSError:
            continue
        folder = DOWNLOAD_DIR / time.strftime("%Y-%m", time.localtime(mt))
        try:
            folder.mkdir(parents=True, exist_ok=True)
            dest = folder / entry.name
            n = 0
            while dest.exists():
                n += 1
                dest = folder / f"{entry.stem}_{n}{entry.suffix}"
            entry.replace(dest)
            moved += 1
        except OSError:
            pass
    return {"ok": True, "moved": moved}


def vault_move(name: str, to_vault: bool) -> dict:
    """Hide (vault_ prefix) or unhide a library file. Same-folder rename."""
    src = resolve_media(name)
    if src is None:
        return {"error": "Fayl topilmadi"}
    if to_vault:
        if src.name.startswith("vault_"):
            return {"error": "Allaqachon yashirin"}
        dest = src.with_name("vault_" + src.name)
    else:
        if not src.name.startswith("vault_"):
            return {"error": "Yashirin fayl emas"}
        dest = src.with_name(src.name[len("vault_"):])
    if dest.exists():
        dest = src.with_name(f"{dest.stem}_{int(time.time())}{dest.suffix}")
    try:
        src.replace(dest)
    except OSError as exc:
        return {"error": str(exc)[:200]}
    return {"ok": True, "name": dest.relative_to(DOWNLOAD_DIR).as_posix()}


def _apply_loudnorm(job: "Job") -> None:
    """EBU R128 loudness pass on the finished file. Container-aware and best-effort:
    unsupported containers are left untouched (never fail an otherwise-good download)."""
    src = Path(job.filepath)
    if not src.is_file():
        return
    ext = src.suffix.lower()
    audio_codec = {".mp3": "libmp3lame", ".m4a": "aac", ".aac": "aac",
                   ".mp4": "aac", ".mov": "aac"}.get(ext)
    if not audio_codec:
        return  # mkv/webm/flac... skip rather than risk a bad re-mux
    tmp = src.with_name(src.stem + ".ln" + src.suffix)
    args = ["-y", "-i", str(src), "-af", "loudnorm=I=-16:TP=-1.5:LRA=11"]
    if ext in {".mp4", ".m4a", ".mov"}:
        args += ["-c:v", "copy"]
    args += ["-c:a", audio_codec, "-b:a", "192k", str(tmp)]
    rc, _err = run_ffmpeg(args, timeout=300)
    if rc == 0 and tmp.is_file():
        try:
            tmp.replace(src)
        except OSError:
            shutil.move(str(tmp), str(src))
    else:
        try:
            tmp.unlink()
        except OSError:
            pass


def resolve_media(name: str) -> Path | None:
    """Resolve a served file inside DOWNLOAD_DIR only (no traversal, like main.cjs)."""
    if "\x00" in name:
        return None
    root = DOWNLOAD_DIR.resolve()
    target = (root / unquote(name)).resolve()
    try:
        rel = target.relative_to(root)
    except ValueError:
        return None
    if len(rel.parts) > 2:  # root file or one subfolder level, nothing deeper
        return None
    if target.suffix[1:].lower() not in MEDIA_EXTENSIONS | AUDIO_EXTENSIONS | IMAGE_EXTENSIONS:
        return None
    if not target.is_file():
        return None
    return target


AUDIO_PRESETS = {"mp3", "m4a"}


def existing_same_type(url: str, preset: str) -> str | None:
    """Same URL + same media TYPE already downloaded and still on disk?

    History rows whose file was deleted from the library do not count, so a
    removed video can be re-downloaded. The other type (e.g. audio of a video
    that exists) is always allowed.
    """
    want_audio = preset in AUDIO_PRESETS
    db = Path(videodl_config.DATA_DIR) / "history.db"
    if not db.is_file():
        return None
    try:
        import sqlite3
        con = sqlite3.connect(str(db))
        con.row_factory = sqlite3.Row
        try:
            rows = con.execute(
                "SELECT filepath, preset FROM downloads"
                " WHERE url = ? AND status = 'ok' ORDER BY id DESC LIMIT 50",
                (url,),
            ).fetchall()
        finally:
            con.close()
    except Exception:  # noqa: BLE001
        return None
    for r in rows:
        same_type = ((r["preset"] or "").lower() in AUDIO_PRESETS) == want_audio
        fp = r["filepath"] or ""
        if not fp:
            continue
        # A leftover fragment recorded as "ok" must not block a real re-download.
        if INTERMEDIATE_RE.search(Path(fp).stem):
            continue
        if same_type and Path(fp).is_file():
            return Path(fp).name
    return None


def web_build() -> str:
    """Fingerprint of everything the phone renders.

    It changes the moment any web file is edited, so "is there a newer build?"
    needs no manual version bump anywhere — the files themselves are the source
    of truth. Twelve hex chars is enough to compare and cheap to stat.
    """
    parts = []
    try:
        for p in sorted(WEB.glob("*")):
            if p.is_file():
                st = p.stat()
                parts.append(f"{p.name}:{st.st_size:x}:{int(st.st_mtime):x}")
    except OSError:
        return "unknown"
    return hashlib.sha1("|".join(parts).encode()).hexdigest()[:12]


def app_manifest() -> dict:
    """Which Android shell version the phone should be running, if any.

    build.ps1 writes apk/app.json next to the signed APK. A hand-edited or
    path-shaped file name is rejected instead of being resolved.
    """
    f = APK_DIR / "app.json"
    if not f.is_file():
        return {"available": False, "reason": "no-manifest"}
    try:
        d = json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"available": False, "reason": "bad-manifest"}
    name = str(d.get("file", ""))
    if (not name.endswith(".apk") or "/" in name or "\\" in name
            or ".." in name or not (APK_DIR / name).is_file()):
        return {"available": False, "reason": "no-file"}
    out = {k: v for k, v in d.items() if k in ("versionCode", "versionName", "notes")}
    out.update({"available": True, "file": name, "url": "/apk/" + name,
                "size": (APK_DIR / name).stat().st_size})
    return out


# ---- v3.5 yt-dlp hot-update -------------------------------------------------
# Sites (YouTube/Instagram...) break their extractors constantly. yt-dlp is pure
# Python, so instead of shipping a new 60 MB APK every week we can pull the newest
# wheel from PyPI into a writable dir and shadow the bundled copy on sys.path.
YTDLP_EXT = DATA / "ytdlp_ext"
PYPI_JSON = "https://pypi.org/pypi/yt-dlp/json"

# Make a previously-installed newer yt-dlp shadow the bundled copy on EVERY
# launch, not only in the process where the update happened. update_engine()
# inserts this at runtime, but that is lost on restart — so without this line the
# app re-detected the old bundled version after relaunching and offered the same
# "update" forever (and kept showing the stale version name).
if (YTDLP_EXT / "yt_dlp").is_dir() and str(YTDLP_EXT) not in sys.path:
    sys.path.insert(0, str(YTDLP_EXT))


def engine_version() -> str:
    try:
        import yt_dlp
        return getattr(getattr(yt_dlp, "version", None), "__version__", "?")
    except Exception:  # noqa: BLE001
        return "?"


def _ver_key(v: str) -> tuple:
    """Normalise a yt-dlp date-version for comparison. PyPI reports '2026.12.6'
    while the package itself uses '2026.12.06' — a naive string compare made the
    app think an update was ALWAYS available, so the engine re-downloaded the same
    wheel forever and kept showing the stale version name. Compare numerically."""
    nums = re.findall(r"\d+", v or "")
    return tuple(int(n) for n in nums) if nums else (-1,)


def _pypi_latest() -> tuple[str, str]:
    req = urllib.request.Request(PYPI_JSON, headers={"User-Agent": "Reel-Mobile"})
    with urllib.request.urlopen(req, timeout=30) as r:
        info = json.loads(r.read().decode("utf-8", "replace"))
    version = info["info"]["version"]
    url = ""
    for f in info.get("urls", []):
        if f.get("packagetype") == "bdist_wheel" and "py3" in f.get("filename", ""):
            url = f["url"]; break
    if not url:  # fall back to source dist is useless here; require a wheel
        raise RuntimeError("wheel topilmadi")
    return version, url


def update_engine() -> dict:
    """Download the latest yt-dlp wheel, extract it, and make it shadow the
    bundled copy. Returns {ok, from, to, error?}."""
    import sys as _sys
    import shutil as _sh
    import importlib as _il
    cur = engine_version()
    try:
        latest, url = _pypi_latest()
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "from": cur, "error": "pypi: " + str(e)[:160]}
    if cur and _ver_key(cur) == _ver_key(latest):
        # Already on the newest engine — don't re-download the wheel every tap.
        return {"ok": True, "from": cur, "to": cur, "latest": latest, "alreadyLatest": True}
    tmp = DATA / "ytdlp_new.whl"
    try:
        tmp.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Reel-Mobile"}), timeout=120) as r:
            with open(tmp, "wb") as fh:
                shutil.copyfileobj(r, fh)
        staging = DATA / "ytdlp_staging"
        if staging.exists():
            _sh.rmtree(staging, ignore_errors=True)
        staging.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(tmp) as z:
            names = [n for n in z.namelist() if n.startswith("yt_dlp/")]
            if not names:
                return {"ok": False, "from": cur, "error": "wheel ichida yt_dlp yo'q"}
            z.extractall(staging)
        if YTDLP_EXT.exists():
            _sh.rmtree(YTDLP_EXT, ignore_errors=True)
        YTDLP_EXT.mkdir(parents=True, exist_ok=True)
        _sh.move(str(staging / "yt_dlp"), str(YTDLP_EXT / "yt_dlp"))
        _sh.rmtree(staging, ignore_errors=True)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "from": cur, "error": str(e)[:160]}
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass
    # Shadow the bundled copy and drop cached modules so the next import is fresh.
    if str(YTDLP_EXT) not in _sys.path:
        _sys.path.insert(0, str(YTDLP_EXT))
    for mod in [m for m in list(_sys.modules) if m == "yt_dlp" or m.startswith("yt_dlp.")
                or m == "videodl" or m.startswith("videodl.")]:
        _sys.modules.pop(mod, None)
    try:
        new = engine_version()
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "from": cur, "error": "import: " + str(e)[:160]}
    return {"ok": True, "from": cur, "to": new, "latest": latest}


def engine_status() -> dict:
    cur = engine_version()
    latest = ""
    try:
        latest, _ = _pypi_latest()
    except Exception:  # noqa: BLE001
        latest = ""
    return {"current": cur, "latest": latest,
            "updateAvailable": bool(latest) and _ver_key(latest) != _ver_key(cur),
            "override": YTDLP_EXT.is_dir() and (YTDLP_EXT / "yt_dlp").is_dir()}


# ---------------------------------------------------------------------------
# Edit studio: a data-driven registry of ~30 ffmpeg tools, each run as a
# cancellable background job so the phone UI never blocks.
# ---------------------------------------------------------------------------
VENC = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-movflags", "+faststart"]


def _num(p, k, d=0.0):
    try:
        v = p.get(k)
        return d if v in (None, "") else float(v)
    except (TypeError, ValueError):
        return d


def _safe_text(t: str) -> str:
    return re.sub(r"[\\':\[\],;=]", "", str(t or ""))[:40]


def _tool_trim(src, p):
    s = _num(p, "start", 0.0); e = p.get("end")
    ino = ["-ss", str(max(0.0, s))] if s > 0 else []
    if e not in (None, ""):
        d = max(0.3, _num(p, "end", 0.0) - s)
        ino += ["-t", str(d)]
    return ino, list(VENC), "mp4"


def _tool_speed(src, p):
    f = min(2.0, max(0.5, _num(p, "speed", 1.0)))
    return [], ["-vf", f"setpts=PTS/{f}", "-af", f"atempo={f}",
                "-map", "0:v", "-map", "0:a?"] + VENC, "mp4"


def _tool_reverse(src, p):
    return [], ["-vf", "reverse", "-af", "areverse",
                "-map", "0:v", "-map", "0:a?"] + VENC, "mp4"


def _tool_boomerang(src, p):
    fc = ("[0:v]split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1:a=0,format=yuv420p[v]")
    return [], ["-filter_complex", fc, "-map", "[v]", "-an"] + \
        ["-c:v", "libx264", "-preset", "veryfast", "-movflags", "+faststart"], "mp4"


def _mk_rot(n):
    def b(src, p):
        vf = {1: "transpose=1", 2: "transpose=2,transpose=2", 3: "transpose=2"}[n]
        return [], ["-vf", vf] + VENC, "mp4"
    return b


def _mk_vf(vf):
    def b(src, p):
        return [], ["-vf", vf] + VENC, "mp4"
    return b


def _tool_fade(src, p):
    dur = media_duration(src) or 0.0
    st = max(0.3, dur - 0.5) if dur > 1 else 0.3
    vf = f"fade=t=in:st=0:d=0.5,fade=t=out:st={st}:d=0.5"
    af = f"afade=t=in:st=0:d=0.5,afade=t=out:st={st}:d=0.5"
    return [], ["-vf", vf, "-af", af, "-map", "0:v", "-map", "0:a?"] + VENC, "mp4"


def _tool_text(src, p):
    t = _safe_text(p.get("text", "")) or "Reel"
    vf = (f"drawtext=text='{t}':fontcolor=white:fontsize=28:"
          f"box=1:boxcolor=black@0.5:boxborderw=10:x=(w-text_w)/2:y=h-th-24")
    return [], ["-vf", vf] + VENC, "mp4"


def _tool_gif(src, p):
    start = smart_gif_start(src, 5.0)
    fc = ("fps=15,scale=560:-1:flags=lanczos,split[s0][s1];"
          "[s0]palettegen[p];[s1][p]paletteuse")
    return ["-ss", str(start), "-t", "5"], \
        ["-filter_complex", fc, "-loop", "0", "-an"], "gif"


def _tool_frame(src, p):
    s = _num(p, "start", 0.0)
    return (["-ss", str(max(0.0, s))]), ["-frames:v", "1", "-q:v", "2"], "jpg"


def _tool_volume(src, p):
    g = min(4.0, max(0.1, _num(p, "gain", 1.5)))
    return [], ["-vn", "-af", f"volume={g}", "-c:a", "libmp3lame", "-q:a", "2"], "mp3"


def _tool_compress(src, p):
    return [], ["-c:v", "libx264", "-preset", "veryfast", "-crf", "30",
                "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart"], "mp4"


# id, label, cat, kind, builder, params[]
TOOLS = [
    ("trim", "Kesish", "Video", "video", _tool_trim,
     [{"key": "start", "label": "Boshi (s)", "type": "number", "def": 0},
      {"key": "end", "label": "Oxiri (s)", "type": "number", "def": ""}]),
    ("speed", "Tezlik", "Video", "video", _tool_speed,
     [{"key": "speed", "label": "Koeffitsient", "type": "choice", "def": "1.5",
       "opts": ["0.5", "0.75", "1", "1.25", "1.5", "2"]}]),
    ("reverse", "Teskari", "Video", "video", _tool_reverse, []),
    ("boomerang", "Bumerang", "Video", "video", _tool_boomerang, []),
    ("rotate90", "90° aylantirish", "Video", "video", _mk_rot(1), []),
    ("rotate180", "180° aylantirish", "Video", "video", _mk_rot(2), []),
    ("rotate270", "270° aylantirish", "Video", "video", _mk_rot(3), []),
    ("mirror", "O'ng-chap", "Video", "video", _mk_vf("hflip"), []),
    ("vflip", "Tepa-past", "Video", "video", _mk_vf("vflip"), []),
    ("scale480", "480p qilib kichraytirish", "Video", "video", _mk_vf("scale=-2:480"), []),
    ("scale720", "720p", "Video", "video", _mk_vf("scale=-2:720"), []),
    ("crop_square", "Kvadrat (1:1)", "Video", "video", _mk_vf("crop='min(iw,ih)':'min(iw,ih)'"), []),
    ("crop_916", "Vertikal (9:16)", "Video", "video", _mk_vf("crop='ih*9/16':'ih':'(iw-ih*9/16)/2':'0'"), []),
    ("fps30", "30 fps", "Video", "video", _mk_vf("fps=30"), []),
    ("fade", "Bosh/oxir fade", "Video", "video", _tool_fade, []),
    ("grayscale", "Oq-qora", "Video", "video", _mk_vf("hue=s=0"), []),
    ("sepia", "Sepia", "Video", "video",
     _mk_vf("colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131"), []),
    ("negative", "Negativ", "Video", "video", _mk_vf("negate"), []),
    ("brighten", "Yorqinroq", "Video", "video", _mk_vf("eq=brightness=0.12"), []),
    ("contrast", "Kontrast+", "Video", "video", _mk_vf("eq=contrast=1.35"), []),
    ("saturate", "To'yingan rang", "Video", "video", _mk_vf("eq=saturation=1.6"), []),
    ("sharpen", "O'tkirlik", "Video", "video", _mk_vf("unsharp=5:5:1.0:5:5:0.0"), []),
    ("vignette", "Vinyetka", "Video", "video", _mk_vf("vignette"), []),
    ("text", "Matn qo'shish", "Video", "video", _tool_text,
     [{"key": "text", "label": "Yozuv", "type": "text", "def": ""}]),
    ("gif", "GIF yasash", "Video", "video", _tool_gif, []),
    ("frame", "Kadr (rasm)", "Video", "video", _tool_frame,
     [{"key": "start", "label": "Soniyasi", "type": "number", "def": 0}]),
    ("compress", "Siqish (kichraytirish)", "Video", "video", _tool_compress, []),
    ("mp3", "MP3 audio", "Audio", "any",
     lambda s, p: ([], ["-vn", "-c:a", "libmp3lame", "-q:a", "2"], "mp3"), []),
    ("m4a", "M4A audio", "Audio", "any",
     lambda s, p: ([], ["-vn", "-c:a", "aac", "-b:a", "192k"], "m4a"), []),
    ("volume", "Ovozni kuchaytirish", "Audio", "any", _tool_volume,
     [{"key": "gain", "label": "Kuch (×)", "type": "choice", "def": "2",
       "opts": ["1.5", "2", "3"]}]),
]
TOOL_MAP = {t[0]: t for t in TOOLS}


def tools_catalog() -> list:
    out = []
    for tid, label, cat, kind, _b, params in TOOLS:
        out.append({"id": tid, "label": label, "cat": cat, "kind": kind, "params": params})
    return out


def _edit_base(stem: str) -> str:
    """Short, stable base for edit outputs so chained names never grow too long.

    Strips any previous edit_ prefix and edit suffixes (everything after the
    first underscore) and keeps <=18 safe chars. This fixes the 'Error opening
    output file' bug caused by demo_trim..._speed..._boomerang..._volume... chains.
    """
    s = stem[5:] if stem.startswith("edit_") else stem
    s = s.split("_", 1)[0]
    s = re.sub(r"[^\w\-]", "", s)[:18]
    return s or "clip"


def _run_tool(job: Job) -> None:
    tid = job.preset
    tool = TOOL_MAP.get(tid)
    if tool is None:
        job.status = "error"; job.error = "Noma'lum asbob"; return
    src = resolve_media(job.url)
    if src is None:
        job.status = "error"; job.error = "Fayl topilmadi"; return
    if not ffmpeg_available():
        job.status = "error"; job.error = "Montaj uchun ffmpeg kerak"; return
    builder = tool[4]
    dur = media_duration(src)
    if tid in ("reverse", "boomerang") and (dur <= 0 or dur > FF_REVERSE_MAX_SECONDS):
        job.status = "error"
        job.error = f"Teskari/bumerang uchun video ≤{FF_REVERSE_MAX_SECONDS}s bo'lsin (avval Kesish bilan qisqartiring)"
        return
    try:
        in_opts, out_opts, ext = builder(src, job.opts)
    except Exception as exc:  # noqa: BLE001
        job.status = "error"; job.error = str(exc)[:180]; return
    stamp = int(time.time() * 1000) % 100000000
    base = _edit_base(src.stem)
    out = DOWNLOAD_DIR / f"edit_{base}_{tid}{stamp}.{ext}"
    tmp = DOWNLOAD_DIR / f".edit_{base}_{tid}{stamp}.part.{ext}"  # hidden until done
    job.title = src.name
    job.status = "processing"; job.percent = 0.0
    cmd = [ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-y", "-threads", FF_THREADS,
           *in_opts, "-i", str(src), *out_opts, "-progress", "pipe:1", "-nostats", str(tmp)]
    with FF_LOCK:
        try:
            proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, bufsize=1, **_ff_popen_kwargs())
        except OSError as exc:
            job.status = "error"; job.error = str(exc)[:200]; return
        start = time.time()
        errbuf: list[str] = []
        try:
            for line in proc.stdout:  # type: ignore[union-attr]
                if job.cancel_event.is_set():
                    job.status = "cancelled"; job.error = "Bekor qilindi"; break
                line = line.strip()
                if line.startswith("out_time_us="):
                    try:
                        us = int(line.split("=", 1)[1])
                        if dur > 0:
                            job.percent = round(min(99.0, us / 1e6 / dur * 100), 1)
                    except ValueError:
                        pass
                elif "=" not in line and line:
                    errbuf.append(line)
                if time.time() - start > FF_TIMEOUT:
                    job.status = "error"
                    job.error = "Vaqt tugadi (telefonni asrash uchun to'xtatildi)"; break
            else:
                proc.wait(timeout=30)
                if proc.returncode != 0:
                    job.status = "error"
                    job.error = (" | ".join(errbuf[-2:]) or "ffmpeg xatosi")[:200]
        except (subprocess.TimeoutExpired, OSError) as exc:
            job.status = "error"; job.error = str(exc)[:180]
        finally:
            # Always reap the child: a cancel/timeout must NOT leave a zombie ffmpeg
            # holding the CPU on a low-spec phone, and the pipe must be closed.
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.stdout.close()  # type: ignore[union-attr]
            except OSError:
                pass
            try:
                proc.wait(timeout=10)
            except Exception:  # noqa: BLE001
                pass
            tmp.unlink(missing_ok=True)
    if job.status in {"cancelled", "error"}:
        return
    if not tmp.is_file() or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        job.status = "error"; job.error = "Bo'sh natija"; return
    try:
        tmp.replace(out)  # atomic rename -> appears complete at once, never a 0-byte entry
    except OSError as exc:
        tmp.unlink(missing_ok=True)
        job.status = "error"; job.error = str(exc)[:180]; return
    job.percent = 100.0; job.filepath = str(out); job.status = "done"


def _start_tool_job(file: str, tool: str, params: dict) -> dict:
    if tool not in TOOL_MAP:
        return {"error": f"Noma'lum asbob: {tool}"}
    if resolve_media(file) is None:
        return {"error": "Fayl topilmadi"}
    job = Job(uuid.uuid4().hex[:12], file, tool, params or {})
    with JOBS_LOCK:
        _prune_jobs_locked()
        JOBS[job.id] = job
    threading.Thread(target=_run_tool, args=(job,), daemon=True).start()
    return {"jobId": job.id}


class Handler(BaseHTTPRequestHandler):
    server_version = "ReelMobile/1.0"
    protocol_version = "HTTP/1.1"  # keep-alive: every poll/seek reuses the socket
    timeout = 30                   # a stalled client must not pin its thread

    # ---- plumbing ----------------------------------------------------------
    def _json(self, payload, code: int = 200, *, head_only: bool = False) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if not head_only:
                self.wfile.write(body)
        except Exception as exc:  # noqa: BLE001
            if not _is_client_abort(exc):
                raise


    def _body(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return {}
        if not 0 <= length <= MAX_BODY_BYTES:
            return {}
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return {}

    def _authorized(self) -> bool:
        # DNS-rebinding guard: Host must name this machine by IP/localhost, so a
        # hostile page whose domain resolves into the LAN cannot call the API.
        host = (self.headers.get("Host") or "").split(":")[0].strip("[]").lower()
        try:
            ip = ipaddress.ip_address(host)
            if not (ip.is_loopback or ip == ipaddress.ip_address(lan_ip())):
                return False
        except ValueError:
            if host not in {"localhost", ""}:
                return False
        # Remote (non-loopback) callers: only in LAN mode, read-only scope
        # (static UI, library/thumb/media reads, status) + the PUT upload
        # endpoint. Everything else stays loopback-only.
        try:
            remote = ipaddress.ip_address(self.client_address[0])
            is_loop = remote.is_loopback
        except ValueError:
            is_loop = False
        if not is_loop:
            if not _lan_mode():
                return False
            path = urlsplit(self.path).path
            if path == "/api/lan-put" and self.command == "PUT":
                pass
            elif self.command not in ("GET", "HEAD"):
                return False
            elif path.startswith("/api/") and path not in (
                    "/api/init", "/api/library", "/api/thumb",
                    "/api/progress", "/api/jobs", "/api/export.m3u"):
                return False
        if TOKEN:
            return (self.headers.get("X-Reel-Token") or "") == TOKEN
        return True

    def log_message(self, fmt, *args):  # quieter console
        pass

    def _guarded(self, fn) -> None:
        try:
            fn()
        except Exception as exc:  # noqa: BLE001
            if not _is_client_abort(exc):
                raise  # client vanished mid-stream — routine for range seeks on mobile

    # ---- routing -----------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802
        if not self._authorized():
            return self._json({"error": "not authorized"}, 403)
        path = urlsplit(self.path).path
        if path.startswith("/api/"):
            self._guarded(lambda: self._get_api(path))
        elif path.startswith("/media/"):
            self._guarded(lambda: self._get_media(path))
        elif path.startswith("/apk/"):
            self._guarded(lambda: self._get_apk(path))
        elif path == "/lan-upload.html":
            self._guarded(lambda: self._get_lan_upload())
        else:
            self._guarded(lambda: self._get_static(path))

    def do_HEAD(self) -> None:  # noqa: N802
        if not self._authorized():
            return self._json({"error": "not authorized"}, 403, head_only=True)
        path = urlsplit(self.path).path
        if path.startswith("/api/"):
            return self._json({"error": "use GET"}, 405, head_only=True)
        if path.startswith("/media/"):
            self._guarded(lambda: self._get_media(path, head_only=True))
        elif path.startswith("/apk/"):
            self._guarded(lambda: self._get_apk(path, head_only=True))
        else:
            self._guarded(lambda: self._get_static(path, head_only=True))


    def do_PUT(self) -> None:  # noqa: N802
        # LAN-mode file upload (phone library receives PC/browser files).
        if not self._authorized():
            return self._json({"error": "not authorized"}, 403)
        path = urlsplit(self.path).path
        if path != "/api/lan-put":
            return self._json({"error": "not found"}, 404)
        qs = parse_qs(urlsplit(self.path).query)
        raw_name = qs.get("name", ["upload"])[0]
        name = Path(raw_name).name.replace("\\", "_").replace("/", "_").strip("._ ") or "upload"
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 500 * 1024 * 1024:
            return self._json({"error": "O'lcham noto'g'ri"}, 400)
        DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
        dest = DOWNLOAD_DIR / name
        n = 0
        while dest.exists():
            n += 1
            dest = DOWNLOAD_DIR / f"{Path(name).stem}_{n}{Path(name).suffix}"
        try:
            remaining = length
            with dest.open("wb") as fh:
                while remaining > 0:
                    chunk = self.rfile.read(min(256 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            return self._json({"ok": True, "name": dest.name, "size": length - remaining})
        except OSError as exc:
            return self._json({"error": str(exc)[:200]}, 500)

    def do_POST(self) -> None:  # noqa: N802
        if not self._authorized():
            return self._json({"error": "not authorized"}, 403)
        path = urlsplit(self.path).path
        body = self._body()
        try:
            if path == "/api/probe":
                url = str(body.get("url", "")).strip()
                if not is_public_http_url(url):
                    return self._json({"error": "Yaroqli public http/https havola kerak"}, 400)
                opts_in = body.get("opts") if isinstance(body.get("opts"), dict) else {}
                ac = str((opts_in or {}).get("altClient", "")).strip().lower()
                if ac in {"ios", "web", "android", "mweb"}:
                    try:
                        return self._json(probe_payload_alt(url, ac))
                    except Exception as exc:  # noqa: BLE001
                        return self._json({"error": str(exc)[:250]}, 500)
                return self._json(probe_payload(url))
            if path == "/api/photos":
                url = str(body.get("url", "")).strip()
                kind = str(body.get("kind", "photos")).strip().lower()
                if kind not in ("photos", "stories"):
                    kind = "photos"
                if not is_public_http_url(url):
                    return self._json({"error": "Yaroqli public http/https havola kerak"}, 400)
                return self._json(download_photos(url, kind))
            if path == "/api/igimport":
                urls = body.get("urls")
                if not isinstance(urls, list) or not urls:
                    return self._json({"error": "urls kerak"}, 400)
                return self._json(_ig_import_urls(urls))
            if path == "/api/search":
                q = str(body.get("q", "")).strip()
                if not q:
                    return self._json({"error": "So'ro'v bo'sh"}, 400)
                source = str(body.get("source", "youtube")).strip().lower()
                if source not in SEARCH_SOURCES:
                    source = "youtube"
                if source != "youtube" and not serper_key():
                    return self._json({"ok": False, "error": "serper-key-missing",
                                       "source": source}, 200)
                return self._json(_start_search(q, body.get("limit", 1700), source))
            if path == "/api/serper":
                key = str(body.get("key", "")).strip()
                try:
                    DATA.mkdir(parents=True, exist_ok=True)
                    if key:
                        SERPER_KEY_FILE.write_text(key, encoding="utf-8")
                    else:
                        try:
                            SERPER_KEY_FILE.unlink()
                        except OSError:
                            pass
                    return self._json({"ok": True, "set": bool(key)})
                except OSError as e:
                    return self._json({"ok": False, "error": str(e)[:120]}, 500)
            if path == "/api/formats":
                url = str(body.get("url", "")).strip()
                if not is_public_http_url(url):
                    return self._json({"error": "Yaroqli havola kerak"}, 400)
                return self._json(formats_for(url))
            if path == "/api/subtitle":
                url = str(body.get("url", "")).strip()
                if not is_public_http_url(url):
                    return self._json({"error": "Yaroqli havola kerak"}, 400)
                return self._json(subtitle_for(url, str(body.get("lang", "en")),
                                                str(body.get("translate_to", "") or "")))
            if path == "/api/whisper":
                file = str(body.get("file", "")).strip()
                if not file:
                    return self._json({"error": "file kerak"}, 400)
                return self._json(whisper_transcribe(file, str(body.get("lang", "") or ""),
                                                     str(body.get("model", "base"))))
            if path == "/api/tool":
                file = str(body.get("file", "")).strip()
                tool = str(body.get("tool", "")).strip().lower()
                if not file or not tool:
                    return self._json({"error": "file/tool kerak"}, 400)
                params = body.get("params") if isinstance(body.get("params"), dict) else {}
                return self._json(_start_tool_job(file, tool, params))
            if path == "/api/edit":
                file = str(body.get("file", "")).strip()
                if not file:
                    return self._json({"error": "file kerak"}, 400)
                params = body.get("params") if isinstance(body.get("params"), dict) else {}
                return self._json(edit_media(file, params))
            if path == "/api/convert":
                file = str(body.get("file", "")).strip()
                op = str(body.get("op", "")).strip().lower()
                if not file or not op:
                    return self._json({"error": "file/op kerak"}, 400)
                return self._json(convert_media(file, op, body.get("params") or {}))
            if path == "/api/upload":
                file = str(body.get("file", "")).strip()
                dest = str(body.get("dest", "telegram")).strip().lower()
                if not file:
                    return self._json({"error": "file kerak"}, 400)
                return self._json(upload_file(file, dest))
            if path == "/api/upload/config":
                return self._json(save_upload_config(body))
            if path == "/api/log":
                try:
                    if LOG_FILE.is_file():
                        LOG_FILE.write_text("", encoding="utf-8")
                    return self._json({"ok": True})
                except OSError as exc:
                    return self._json({"ok": False, "error": str(exc)[:120]})
            if path == "/api/dedupe":
                return self._json(dedupe_files())
            if path == "/api/trash/clear":
                try:
                    days = int(body.get("days", 0) or 0)
                except (TypeError, ValueError):
                    days = 0
                return self._json(trash_clear(max(0, days)))
            if path == "/api/dedupscan":
                return self._json(dedup_hash_scan(bool(body.get("apply"))))
            if path == "/api/playlist":
                url = str(body.get("url", "")).strip()
                if not is_public_http_url(url):
                    return self._json({"error": "Yaroqli havola kerak"}, 400)
                try:
                    return self._json(_playlist_entries(url))
                except Exception as exc:  # noqa: BLE001
                    return self._json({"error": str(exc)[:200]}, 500)
            if path == "/api/size":
                url = str(body.get("url", "")).strip()
                preset = str(body.get("preset", "best")).strip().lower()
                if not is_public_http_url(url):
                    return self._json({"error": "Yaroqli havola kerak"}, 400)
                try:
                    return self._json(_approx_size(url, preset))
                except Exception:  # noqa: BLE001 — size is best-effort
                    return self._json({"bytes": None})
            if path == "/api/organize":
                return self._json(organize_by_month())
            if path == "/api/vault":
                return self._json(vault_move(str(body.get("file", "")), bool(body.get("to"))))
            if path == "/api/auth/profile":
                prof = str(body.get("profile", "1")).strip()
                IG_PROFILE["file"] = "cookies2.txt" if prof == "2" else "cookies.txt"
                ck = _ig_cookie_path()
                _log(f"ig profile={prof} file={ck} session={_ig_has_session(ck)}")
                return self._json({"ok": True, "profile": prof,
                                   "file": IG_PROFILE["file"],
                                   "session": _ig_has_session(ck)})
            if path == "/api/download":
                url = str(body.get("url", "")).strip()
                preset = str(body.get("preset", "best")).strip().lower()
                if not is_public_http_url(url):
                    return self._json({"error": "Yaroqli public http/https havola kerak"}, 400)
                if not presets.has_preset(preset):
                    return self._json({"error": f"Noma'lum preset: {preset}"}, 400)
                dup = existing_same_type(url, preset)
                if dup:
                    # name the format that is already there: "duplicate" without
                    # a reason reads like a bug to the user
                    if preset in AUDIO_PRESETS:
                        msg = f"Bu videoning audio nusxasi allaqachon kutubxonada ({Path(dup).suffix.lstrip('.').upper()})"
                    else:
                        msg = f"Bu video allaqachon kutubxonada ({Path(dup).suffix.lstrip('.').upper()})"
                    return self._json({"error": msg, "duplicate": True, "file": dup}, 409)
                job = Job(uuid.uuid4().hex[:12], url, preset, sanitize_opts(body))
                with JOBS_LOCK:
                    _prune_jobs_locked()
                    JOBS[job.id] = job
                threading.Thread(target=_run_download, args=(job,), daemon=True).start()
                return self._json({"jobId": job.id})
            if path == "/api/delete":
                target = resolve_media(str(body.get("file", "")))
                if target is None:
                    return self._json({"error": "Fayl topilmadi"}, 404)
                trash = DOWNLOAD_DIR / ".trash"  # same filesystem as downloads -> atomic rename
                trash.mkdir(parents=True, exist_ok=True)
                dest = trash / f"{int(time.time())}__{target.name}"
                try:
                    target.replace(dest)  # moved to trash, recoverable — never hard-deleted
                except OSError:
                    shutil.move(str(target), str(dest))  # cross-device fallback
                return self._json({"ok": True, "trashed": dest.name})
            if path == "/api/trash/restore":
                # Undo a delete: move a file back out of a .trash folder. Only the
                # two known trash roots are searched; the name is a bare basename so
                # there is no traversal. Name collision -> "_restored" suffix.
                trashed = str(body.get("trashed", "")).strip()
                if not trashed:
                    return self._json({"ok": False, "error": "nom yo'q"})
                safe = trashed.replace("/", "").replace("\\", "").replace("\x00", "")
                src = None
                for base in (DOWNLOAD_DIR / ".trash", DATA / ".trash"):
                    cand = base / safe
                    if cand.is_file():
                        src = cand
                        break
                if src is None:
                    return self._json({"ok": False, "error": "korzinkada topilmadi"}, 404)
                orig = str(body.get("name", "")).strip()
                nm = safe.split("__", 1)[1] if "__" in safe else (orig or safe)
                nm = nm.replace("/", "").replace("\\", "").replace("\x00", "").strip() or safe
                dest = DOWNLOAD_DIR / nm
                if dest.exists():
                    stem, suf = Path(nm).stem, Path(nm).suffix
                    i = 1
                    while dest.exists():
                        dest = DOWNLOAD_DIR / f"{stem}_restored{i}{suf}"
                        i += 1
                try:
                    src.replace(dest)
                except OSError:
                    shutil.move(str(src), str(dest))
                return self._json({"ok": True, "file": dest.name})
            if path == "/api/cancel":
                with JOBS_LOCK:
                    job = JOBS.get(str(body.get("jobId", "")))
                if job is None:
                    return self._json({"error": "Job topilmadi"}, 404)
                job.cancel_event.set()
                return self._json({"ok": True})
            if path == "/api/rename":
                src = resolve_media(str(body.get("file", "")))
                if src is None:
                    return self._json({"error": "Fayl topilmadi"}, 404)
                raw = str(body.get("name", "")).strip()
                # basename only, no separators/traversal; keep the original extension
                base = raw.replace("/", "").replace("\\", "").replace("\x00", "")
                base = re.sub(r'[<>:"|?*\x00-\x1f]', "", base).strip().strip(".")
                base = base[:120] or src.stem
                ext = src.suffix  # keep real extension, ignore user-typed one
                if not base.lower().endswith(ext.lower()):
                    base += ext
                dest = DOWNLOAD_DIR / base
                if dest.exists() and dest.name != src.name:
                    dest = DOWNLOAD_DIR / (f"{src.stem[:80]}_{int(time.time())}{ext}")
                try:
                    src.replace(dest)
                except OSError as exc:
                    return self._json({"error": str(exc)[:200]}, 500)
                return self._json({"ok": True, "name": dest.name})
            if path == "/api/engine/update":
                return self._json(update_engine())
            if path in ("/api/gif", "/api/frame"):
                src = resolve_media(str(body.get("file", "")))
                if src is None:
                    return self._json({"error": "Fayl topilmadi"}, 404)
                stamp = int(time.time() * 1000) % 100000000
                if path == "/api/gif":
                    try:
                        dur = min(15.0, max(1.0, float(body.get("dur", 5) or 5)))
                    except (TypeError, ValueError):
                        return self._json({"error": "dur son bo'lishi kerak"}, 400)
                    mode = str(body.get("mode", "smart") or "smart")
                    if mode == "smart":
                        start = smart_gif_start(src, win=dur)
                    else:
                        try:
                            start = max(0.0, float(body.get("start", 0) or 0))
                        except (TypeError, ValueError):
                            start = 0.0
                    out = DOWNLOAD_DIR / f"{src.stem[:60]}_gif{stamp}.gif"
                    tmp = DOWNLOAD_DIR / f".{src.stem[:60]}_gif{stamp}.part.gif"  # hidden until done
                    vf = ("fps=15,scale=560:-1:flags=lanczos,split[s0][s1];"
                          "[s0]palettegen[p];[s1][p]paletteuse")
                    rc, err = run_ffmpeg(["-y", "-ss", str(start), "-t", str(dur), "-i", str(src),
                                          "-vf", vf, "-loop", "0", str(tmp)], timeout=180)
                else:
                    try:
                        at = max(0.0, float(body.get("time", 0) or 0))
                    except (TypeError, ValueError):
                        return self._json({"error": "time son bo'lishi kerak"}, 400)
                    out = DOWNLOAD_DIR / f"{src.stem[:60]}_frame{stamp}.jpg"
                    tmp = DOWNLOAD_DIR / f".{src.stem[:60]}_frame{stamp}.part.jpg"
                    rc, err = run_ffmpeg(["-y", "-ss", str(at), "-i", str(src),
                                          "-frames:v", "1", "-q:v", "2", str(tmp)], timeout=60)
                # only publish the file once ffmpeg finished AND wrote real bytes
                if rc != 0 or not tmp.is_file() or tmp.stat().st_size == 0:
                    try:
                        tmp.unlink()
                    except OSError:
                        pass
                    return self._json({"error": err or "ffmpeg xato"}, 500)
                try:
                    tmp.replace(out)  # atomic rename -> appears complete at once
                except OSError as exc:
                    return self._json({"error": str(exc)[:200]}, 500)
                return self._json({"ok": True, "name": out.name,
                                   "start": round(start, 1),
                                   "src": "/media/" + quote(out.name)})
            return self._json({"error": "not found"}, 404)
        except Exception as exc:  # noqa: BLE001
            if _is_client_abort(exc):
                return  # the WebView dropped this request mid-flight — say nothing
            _log(f"POST {path} error: {exc}")
            return self._json({"error": str(exc)[:300]}, 500)

    def _get_api(self, path: str) -> None:
        if path == "/api/init":
            return self._json({
                "presets": [{"key": p.key, "label": p.label, "kind": p.kind,
                             "height": p.height, "description": p.description}
                            for p in presets.list_presets()],
                "downloadDir": str(DOWNLOAD_DIR),
                "disk": disk_usage_bytes(),
                # The UI asks us, not the other way round: on the PC build this is
                # False, so address-editing and "download to phone" stay available.
                "local": LOCAL_MODE,
                "engine": {"name": "yt-dlp", "via": "videodl"},
                # the phone compares this against the copy it loaded; when it
                # changes there is a newer UI and the app offers one-tap reload
                "build": web_build(),
                "app": app_manifest(),
            })
        if path == "/api/app":
            # the Android shell asks only this, and only on start/resume
            return self._json(app_manifest())
        if path == "/api/tools":
            return self._json({"tools": tools_catalog()})
        if path == "/api/engine":
            return self._json(engine_status())
        if path == "/api/ffmpeg":
            ffmpeg_available(force=True)  # re-run the real check; populate _FF_INFO
            return self._json({"available": _FF_OK,
                               "location": ffmpeg_opts().get("ffmpeg_location", ""),
                               "path": _FF_INFO.get("path", ""),
                               "returncode": _FF_INFO.get("returncode"),
                               "stderr": _FF_INFO.get("stderr", ""),
                               "exception": _FF_INFO.get("exception", ""),
                               "ldpath": os.environ.get("LD_LIBRARY_PATH", "")})
        if path == "/api/upload/config":
            cfg = upload_config()
            # never echo secrets back in full
            mask = lambda s: ("•" * 6 + str(s)[-4:]) if s else ""
            return self._json({"telegram": bool((cfg.get("telegram") or {}).get("token")),
                               "webdav": bool((cfg.get("webdav") or {}).get("url")),
                               "webdav_url": (cfg.get("webdav") or {}).get("url", ""),
                               "tg_chat": (cfg.get("telegram") or {}).get("chat", "")})
        if path == "/api/log":
            lines = []
            try:
                if LOG_FILE.is_file():
                    lines = LOG_FILE.read_text(encoding="utf-8", errors="replace").splitlines()[-1500:]
            except OSError:
                pass
            return self._json({"lines": lines})
        if path == "/api/auth":
            ck = _ig_cookie_path()
            try:
                sz = ck.stat().st_size if ck.exists() else 0
            except OSError:
                sz = 0
            return self._json({"loggedIn": ck.exists(), "session": _ig_has_session(ck),
                               "profile": IG_PROFILE.get("file", "cookies.txt"),
                               "diag": {"exists": ck.exists(), "bytes": sz}})
        if path == "/api/serper":
            k = serper_key()
            return self._json({"set": bool(k), "tail": k[-4:] if len(k) >= 4 else ("*" if k else "")})
        if path == "/api/search/results":
            qs = parse_qs(urlsplit(self.path).query)
            sid = qs.get("id", [""])[0]
            after = int(qs.get("after", ["0"])[0] or 0)
            return self._json(_search_results(sid, after))
        if path == "/api/jobs":
            with JOBS_LOCK:
                items = [{"id": j.id, "status": j.status, "title": j.title,
                          "url": j.url, "percent": j.percent,
                          "error": j.error,
                          "file": Path(j.filepath).name if j.filepath else ""}
                         for j in JOBS.values()]
            return self._json({"jobs": items})
        if path == "/api/progress":
            job_id = parse_qs(urlsplit(self.path).query).get("job", [""])[0]
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            return self._json(job.snapshot() if job else {"error": "not found"},
                              200 if job else 404)
        if path == "/api/history":
            store = history.HistoryStore(path=str(Path(videodl_config.DATA_DIR) / "history.db"))
            try:
                rows = []
                for r in store.recent(30):
                    d = dict(r)
                    fp = d.get("filepath")
                    d["rel"] = ""
                    if fp:
                        # path relative to DOWNLOAD_DIR so /media and /api/thumb resolve
                        # subfolder files too (basename alone misses "Sana papkasi/...")
                        try:
                            d["rel"] = str(Path(fp).resolve().relative_to(DOWNLOAD_DIR.resolve())).replace("\\", "/")
                        except (ValueError, OSError):
                            d["rel"] = ""
                    rows.append(d)
                return self._json({"rows": rows})
            finally:
                store.close()
        if path == "/api/library":
            kind = parse_qs(urlsplit(self.path).query).get("kind", ["video"])[0]
            exts = {"audio": AUDIO_EXTENSIONS, "photos": IMAGE_EXTENSIONS,
                    "stories": IMAGE_EXTENSIONS | MEDIA_EXTENSIONS,
                    "edited": MEDIA_EXTENSIONS | AUDIO_EXTENSIONS | IMAGE_EXTENSIONS,
                    "vault": MEDIA_EXTENSIONS | AUDIO_EXTENSIONS | IMAGE_EXTENSIONS,
                    "gif": {"gif"}}.get(kind, MEDIA_EXTENSIONS)
            return self._json({"files": list_files(exts, kind), "dir": str(DOWNLOAD_DIR)})
        if path == "/api/previewframe":
            qs = parse_qs(urlsplit(self.path).query)
            target = resolve_media(qs.get("file", [""])[0])
            if target is None:
                self.send_response(404)
                self.end_headers()
                return
            try:
                tsec = max(0.0, float(qs.get("t", ["0"])[0] or 0))
            except ValueError:
                tsec = 0.0
            body = b""
            # Single-flight: if a scrub frame is already in flight, this one is
            # already stale (the user kept dragging) - drop it instead of piling
            # up parallel ffmpeg processes that eat the A05s CPU.
            if PREVIEW_LOCK.acquire(blocking=False):
                try:
                    with FF_LOCK:
                        cp = subprocess.run(
                            [ffmpeg_bin(), "-hide_banner", "-loglevel", "error",
                             "-threads", FF_THREADS, "-ss", f"{tsec:.2f}", "-i", str(target),
                             "-frames:v", "1", "-vf", "scale=320:-1",
                             "-f", "image2pipe", "-vcodec", "mjpeg", "-"],
                            capture_output=True, timeout=8, **_ff_popen_kwargs())
                    body = cp.stdout or b""
                except Exception:  # noqa: BLE001
                    body = b""
                finally:
                    PREVIEW_LOCK.release()
            if not body:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "private, max-age=60")
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/export.m3u":
            host = self.headers.get("Host") or "127.0.0.1:8787"
            lines = ["#EXTM3U"]
            for rel in _all_library_rels():
                lines.append(f"#EXTINF:-1,{Path(rel.split('/')[-1]).stem}")
                lines.append(f"http://{host}/media/{quote(rel)}")
            body = ("\n".join(lines) + "\n").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "audio/x-mpegurl; charset=utf-8")
            self.send_header("Content-Disposition", 'attachment; filename="reel-library.m3u"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/api/storage":
            return self._json(storage_info())
        if path == "/api/domains":
            qs = parse_qs(urlsplit(self.path).query)
            probe = (qs.get("url", [""])[0] or "").strip()
            if probe:
                return self._json({"supported": url_supported(probe), "exact": True})
            return self._json({"hosts": sorted(supported_hosts())})
        if path == "/api/thumb":
            name = parse_qs(urlsplit(self.path).query).get("file", [""])[0]
            src = resolve_media(name)
            if src is None:
                self.send_response(404)
                self.end_headers()
                return
            ext = src.suffix[1:].lower()
            # Images serve directly (cheap, no ffmpeg).
            if ext in IMAGE_EXTENSIONS and ext != "gif":
                try:
                    body = src.read_bytes()
                except OSError:
                    self.send_response(404)
                    self.end_headers()
                    return
                ctype = mimetypes.guess_type(src.name)[0] or "image/jpeg"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "public, max-age=3600")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if ext not in MEDIA_EXTENSIONS and ext != "gif":
                self.send_response(404)  # audio: no poster
                self.end_headers()
                return
            key = _thumb_key(src)
            cache = THUMB_DIR / (key + ".jpg")
            if cache.is_file() and cache.stat().st_size > 0:
                try:
                    body = cache.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Cache-Control", "public, max-age=3600")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                except OSError:
                    pass
            # Not ready yet: return a light placeholder instantly and fill the cache
            # in the background worker. The next view gets the real poster. Never
            # blocks this request thread on ffmpeg.
            if not _thumb_neg_active(key):
                queue_thumb(name)
            body = _THUMB_PLACEHOLDER
            self.send_response(200)
            self.send_header("Content-Type", "image/svg+xml")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        return self._json({"error": "not found"}, 404)

    def _get_media(self, path: str, *, head_only: bool = False) -> None:
        target = resolve_media(path[len("/media/"):])
        if target is None:
            return self._json({"error": "not found"}, 404)
        ctype = {".mp4": "video/mp4", ".mkv": "video/x-matroska", ".webm": "video/webm",
                 ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
                 ".aac": "audio/aac", ".flac": "audio/flac", ".ogg": "audio/ogg",
                 ".opus": "audio/ogg"}.get(target.suffix.lower())
        ctype = ctype or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        size = target.stat().st_size

        # Range support: mobile <video>/<audio> players need 206 to seek.
        # RFC 9110 forms: "bytes=a-b", "bytes=a-", "bytes=-N" (last N bytes).
        start, end = 0, size - 1
        partial = False
        match = re.match(r"^bytes=(\d*)-(\d*)$", self.headers.get("Range", "").strip())
        if match:
            s, e = match.group(1), match.group(2)
            if not s and not e:
                pass  # unspecifiable → serve the whole file
            elif not s:
                start, end = max(0, size - int(e)), size - 1
                partial = True
            else:
                start = int(s)
                end = min(int(e) if e else size - 1, size - 1)
                partial = True
            if partial and (start >= size or start > end):
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        # ?dl=1 → the browser saves straight to the phone instead of streaming.
        if parse_qs(urlsplit(self.path).query).get("dl") == ["1"]:
            ascii_name = re.sub(r"[^\x20-\x7e]", "", target.name).replace('"', "") or "media"
            quoted = quote(target.name, safe="")
            disposition = f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quoted}'
            self.send_header("Content-Disposition", disposition)
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if head_only:
            return
        with target.open("rb") as f:
            f.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                chunk = f.read(min(1024 * 256, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                self.wfile.write(chunk)

    def _get_lan_upload(self) -> None:
        page = ("<!doctype html><html lang=\"uz\"><head><meta charset=\"utf-8\">"
                "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
                "<title>Reel — fayl yuborish</title></head>"
                "<body style=\"font-family:system-ui;padding:24px;max-width:480px;margin:auto\">"
                "<h2>Reelga fayl yuborish</h2><p>Fayl tanlang — u telefondagi Reel kutubxonasiga tushadi.</p>"
                "<input type=\"file\" id=\"f\"><button id=\"b\">Yuborish</button><p id=\"s\"></p>"
                "<script>document.getElementById('b').onclick=async()=>{"
                "const f=document.getElementById('f').files[0];if(!f)return;"
                "const s=document.getElementById('s');s.textContent='Yuborilmoqda…';"
                "try{const r=await fetch('/api/lan-put?name='+encodeURIComponent(f.name),{method:'PUT',body:f});"
                "s.textContent=r.ok?'✓ Yuborildi':'✕ Xato '+r.status;}catch(e){s.textContent='✕ '+e.message;}};</script>"
                "</body></html>")
        body = page.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _get_static(self, path: str, *, head_only: bool = False) -> None:
        if path in ("/", "", "/share", "/share/"):
            # /share is the Web Share Target entry point (manifest.share_target)
            path = "/index.html"
        target = (WEB / path.lstrip("/")).resolve()
        if not target.is_relative_to(WEB.resolve()) or not target.is_file():
            return self._json({"error": "not found"}, 404)
        ctype = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
                 ".js": "text/javascript; charset=utf-8", ".webmanifest": "application/manifest+json",
                 ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
                 ".json": "application/json"}.get(target.suffix.lower(), "application/octet-stream")
        stat = target.stat()
        last_modified = formatdate(stat.st_mtime, usegmt=True)
        # Revalidate-everything keeps the phone on the newest build; matching
        # If-Modified-Since turns that revalidation into a cheap 304.
        if self.headers.get("If-Modified-Since") == last_modified:
            self.send_response(304)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Last-Modified", last_modified)
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _get_apk(self, path: str, *, head_only: bool = False) -> None:
        """Hand the signed shell to a phone that reported an older version.

        Exact file name only, .apk only, inside APK_DIR only — and streamed, so
        a 30 KB file never has to sit in memory next to a running download.
        """
        name = unquote(path[len("/apk/"):]).strip("/")
        if not name.endswith(".apk") or "/" in name or "\\" in name or ".." in name:
            return self._json({"error": "not found"}, 404)
        target = (APK_DIR / name).resolve()
        if not target.is_relative_to(APK_DIR.resolve()) or not target.is_file():
            return self._json({"error": "not found"}, 404)
        size = target.stat().st_size
        self.send_response(200)
        self.send_header("Content-Type", "application/vnd.android.package-archive")
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", f'attachment; filename="{name}"')
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if head_only:
            return
        with target.open("rb") as fh:
            shutil.copyfileobj(fh, self.wfile, 256 * 1024)


_LAN_IP: str | None = None


def lan_ip() -> str:
    global _LAN_IP
    if _LAN_IP is not None:
        return _LAN_IP
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        _LAN_IP = s.getsockname()[0]
    except OSError:
        _LAN_IP = "127.0.0.1"
    finally:
        s.close()
    return _LAN_IP


class Server(ThreadingHTTPServer):
    request_queue_size = 64  # default 5 drops bursts of shell files + polls
    daemon_threads = True    # a handler stuck in ffmpeg must NOT block shutdown
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        # A phone closing a stream mid-transfer (seek / dl cancel) is normal;
        # don't spam the log with a traceback for it.
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def serve(host: str | None = None, port: int | None = None) -> None:
    """Build the ThreadingHTTPServer and block in serve_forever().

    The Android (Chaquopy) layer imports this module and calls
    serve(host="127.0.0.1", port=...) on its own thread; main() below keeps the
    original PC entry point. The Host-header guard accepts 127.0.0.1:PORT and
    localhost:PORT unchanged (loopback IPs pass ip.is_loopback).
    """
    configure_videodl()
    current_settings()
    DATA.mkdir(parents=True, exist_ok=True)
    (DOWNLOAD_DIR / ".partials").mkdir(parents=True, exist_ok=True)
    APK_DIR.mkdir(parents=True, exist_ok=True)
    bind = host or os.environ.get("REEL_BIND") or "0.0.0.0"
    use_port = PORT if port is None else int(port)
    server = Server((bind, use_port), Handler)
    print(f"Reel Mobile: http://{lan_ip()}:{use_port}  (local: http://127.0.0.1:{use_port})")
    print(f"Downloads:   {DOWNLOAD_DIR}")
    print(f"UI build:    {web_build()}  |  shell: "
          + (f"v{app_manifest().get('versionCode')}" if app_manifest().get("available") else "yo'q (build.ps1 ishlamagan)"))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        with JOBS_LOCK:
            for job in JOBS.values():
                job.cancel_event.set()  # let yt-dlp stop writing partial files
    finally:
        server.server_close()


def main() -> int:
    serve()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
