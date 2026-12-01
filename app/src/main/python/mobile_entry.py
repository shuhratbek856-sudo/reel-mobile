"""On-device bootstrap: configure the environment, then run the existing server.

The Java layer has already done the filesystem work before it calls start():
  * assets/web/        -> <files>/reel/web      (the UI the server serves)
  * assets/tmxlib.zip  -> <files>/tmxlib/*.so.* (Termux libraries, real sonames)
  * <files>/ffbin/{ffmpeg,ffprobe} -> symlinks into nativeLibraryDir

Everything else is the untouched server.py, which reads its configuration from the
environment. Setting os.environ here (rather than passing arguments) keeps server.py
identical to the PC build, so both stay in sync.
"""

import os
import sys


def _log(msg):
    # logcat-visible, so a failure on the phone is diagnosable at all
    try:
        import android.util  # noqa: F401
    except Exception:
        pass
    try:
        from java.lang import System  # type: ignore  # noqa: F401
    except Exception:
        pass
    print("[reel] " + str(msg), flush=True)


def start(files_dir, native_lib_dir, download_dir, web_dir, port):
    """Block forever serving on 127.0.0.1:port. Called on a dedicated thread."""
    files_dir = os.path.join(files_dir, "reel")
    os.makedirs(files_dir, exist_ok=True)

    tmxlib = os.path.join(files_dir, "tmxlib")
    ffbin = os.path.join(files_dir, "ffbin")

    # ffmpeg is an Android/bionic binary whose DT_NEEDED entries are the Termux
    # libraries. The app process cannot exec from its own data dir (W^X), so the
    # binaries live in nativeLibraryDir and ffbin/ holds the plain names yt-dlp
    # searches for. LD_LIBRARY_PATH points at the extracted Termux libs; the
    # system libraries (libc, libm, ...) resolve from the default namespace.
    os.environ["LD_LIBRARY_PATH"] = tmxlib + ":" + native_lib_dir
    os.environ["REEL_WEB_DIR"] = web_dir
    os.environ["REEL_DATA_DIR"] = files_dir
    os.environ["REEL_DOWNLOAD_DIR"] = download_dir
    os.environ["REEL_FFMPEG_DIR"] = ffbin
    os.environ["REEL_LOCAL"] = "1"
    os.environ["REEL_BIND"] = "127.0.0.1"
    os.environ["REEL_MOBILE_PORT"] = str(port)
    os.environ.setdefault("SSL_CERT_FILE", "")

    # videodl sits next to this file on sys.path; make that explicit so the import
    # works no matter how Chaquopy laid out its own site-packages.
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)

    _log("web=%s data=%s dl=%s ffmpeg=%s" % (web_dir, files_dir, download_dir, ffbin))

    import server  # noqa: E402  (must come after os.environ is set)

    _log("server loaded, local=%s port=%s" % (server.LOCAL_MODE, port))
    server.serve(host="127.0.0.1", port=port)
