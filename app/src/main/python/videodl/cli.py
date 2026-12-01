"""Command-line entry point.

Two ways to use videodl:

* **Interactive REPL** (default, double-click ``start.bat``) — paste a link,
  pick a quality, watch the progress bar. Repeat until you quit.
* **One-shot** — ``videodl download URL --preset 1080`` etc.
"""

from __future__ import annotations

import argparse
import os
import sys
from typing import List, Optional

from . import console, engine, history, presets, utils
from .config import Settings, load_settings, save_settings
from .console import Code, paint, pad
from .models import DownloadRequest, DownloadResult


# --------------------------------------------------------------------------- #
#  Shared context
# --------------------------------------------------------------------------- #
class App:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.engine = engine.DownloadEngine(settings)
        self.history = history.HistoryStore()

    def make_request(self, url: str, preset: str, playlist: bool = False,
                     dest: Optional[str] = None) -> DownloadRequest:
        return DownloadRequest(
            url=url,
            preset=preset,
            dest=dest or self.settings.download_dir,
            playlist=playlist,
        )

    def run(self, req: DownloadRequest) -> DownloadResult:
        result = self.engine.download(req)
        self.history.record(result)
        return result


# --------------------------------------------------------------------------- #
#  Formatting helpers
# --------------------------------------------------------------------------- #
def _print_probe(probe, default_preset: str) -> None:
    name = console.bold(utils.sanitize_console(console.truncate(probe.title, 46)))
    rows = []
    if probe.extractor:
        rows.append(("manba", probe.extractor))
    if probe.duration:
        rows.append(("davomiylik", utils.format_duration(probe.duration)))
    if probe.resolution:
        rows.append(("sifat", probe.resolution))
    if probe.is_playlist:
        rows.append(("playlist", f"{probe.n_entries or '?'} ta video"))
    lines = [name] + [console.kv(k, v, key_w=12) for k, v in rows]
    print()
    print(console.box(lines, width=60, align="left"))
    _ = default_preset


def _print_result(result: DownloadResult) -> None:
    if result.success:
        title = utils.sanitize_console(
            result.title or os.path.basename(result.filepath or ""))
        print("  " + console.ok("✔ Tayyor") + "  " + console.bold(console.truncate(title, 44)))
        print("  " + console.muted("   ") + console.info(
            console.truncate(result.filepath or "", 40)) +
            console.muted(f"   ·   {utils.format_bytes(result.size_bytes)}"))
    else:
        print("  " + console.err("✖ Xato") + "  " + console.muted(console.truncate(result.url, 46)))
        print("  " + console.err("   ↳ ") + console.err(
            console.truncate(result.error or "noma'lum xatolik", 52)))
    print()


# --------------------------------------------------------------------------- #
#  Quality selection
# --------------------------------------------------------------------------- #
def choose_preset(default_key: str) -> str:
    menu = presets.menu_map()
    items = presets.list_presets()
    label_w = max(console.dwidth(p.label) for p in items)
    print()
    print("  " + console.accent("Sifatni tanlang"))
    print("  " + console.hr(width=58))
    for idx, p in enumerate(items, start=1):
        is_default = p.key == default_key
        marker = console.ok("▸") if is_default else console.muted("·")
        num = console.muted(pad(str(idx), 2))
        label = (console.bold(p.label) if is_default else p.label)
        label = pad(label, label_w)
        desc = console.muted(p.description)
        print(f"  {marker} {num} {label}   {desc}")
    print("  " + console.hr(width=58))
    prompt = console.info("  Tanlov ") + console.muted(
        f"[raqam yoki kalit · Enter = {default_key}]  ❯ ")
    raw = input(prompt).strip()
    if not raw:
        return default_key
    if raw in menu:
        return menu[raw]
    if presets.has_preset(raw):
        return raw.lower()
    try:
        n = int(raw)
        if 1 <= n <= len(items):
            return items[n - 1].key
    except ValueError:
        pass
    return default_key


# --------------------------------------------------------------------------- #
#  Interactive REPL
# --------------------------------------------------------------------------- #
HELP_ROWS = [
    ("<link>", "video link(lar)ini joylashtiring (bir nechta qator mumkin)"),
    ("preset <kalit>", "standart sifatni o'zgartirish (masalan: preset 1080)"),
    ("dest <papka>", "saqlash papkasini o'zgartirish"),
    ("settings", "sozlamalarni ko'rish"),
    ("history [N]", "oxirgi N ta yuklab olish"),
    ("clear", "ekranani tozalash"),
    ("q / exit", "dasturdan chiqish"),
]


def _show_help() -> None:
    key_w = max(console.dwidth(k) for k, _ in HELP_ROWS)
    print()
    print("  " + console.section("YORDAM", width=58))
    for k, desc in HELP_ROWS:
        print("  " + console.ok(pad(k, key_w)) + "  " + console.muted("— " + desc))
    print("  " + console.hr(width=58))


def _repl_loop(app: App) -> int:
    from . import __version__

    console.enable_ansi()
    print(console.banner(__version__))
    print("  " + console.muted("Linkni joylashtiring · ") + console.ok("q") +
          console.muted(" = chiqish · ") + console.ok("h") + console.muted(" = yordam"))
    while True:
        print()
        try:
            first = input(console.ok("  ❯ ")).strip()
        except (EOFError, KeyboardInterrupt):
            print()
            print("  " + console.warn("Ko'rish 👋"))
            return 0

        if not first:
            continue
        if first.lower() in {"q", "quit", "exit", "chq"}:
            print("  " + console.warn("Ko'rish 👋"))
            return 0
        if first.lower() in {"h", "help", "?", "yordam"}:
            _show_help()
            continue

        # non-link commands handled immediately
        cmd = _handle_command(app, first)
        if cmd is not None:
            continue

        # otherwise: treat as one or more links
        links: List[str] = [first]
        while True:
            try:
                extra = input(console.muted("  ❯ ") +
                              console.muted("(qo'shimcha link · Enter=ok) ")).strip()
            except (EOFError, KeyboardInterrupt):
                break
            if not extra:
                break
            links.append(extra)

        for url in links:
            _process_link(app, url)
    return 0


def _handle_command(app: App, text: str) -> Optional[bool]:
    parts = text.split(maxsplit=1)
    head = parts[0].lower()
    rest = parts[1].strip() if len(parts) > 1 else ""

    if head == "preset":
        if presets.has_preset(rest):
            app.settings.default_preset = rest.lower()
            save_settings(app.settings)
            print(console.ok(f"  Standart sifat: {rest}"))
        else:
            print(console.err("  Noma'lum kalit. Mavjud: " +
                              ", ".join(p.key for p in presets.list_presets())))
        return True
    if head == "dest":
        path = rest or os.path.abspath(".")
        os.makedirs(path, exist_ok=True)
        app.settings.download_dir = path
        save_settings(app.settings)
        print(console.ok(f"  Saqlash papkasi: {path}"))
        return True
    if head == "settings":
        _show_settings(app.settings)
        return True
    if head in {"history", "tarix"}:
        limit = 20
        try:
            limit = int(rest) if rest else 20
        except ValueError:
            pass
        _show_history(app.history, limit)
        return True
    if head == "clear":
        console.clear_screen()
        return True
    return None


def _process_link(app: App, url: str) -> None:
    print()
    if not utils.looks_like_url(url):
        print("  " + console.err("✖") + "  " + console.err("Bu URL'ga o'xshamaydi: ") +
              console.muted(console.truncate(url, 40)))
        return
    print("  " + console.info("◐") + "  " + console.muted("Aniqlanmoqda…"))
    try:
        probe = app.engine.probe(url)
    except Exception as exc:  # noqa: BLE001
        print("  " + console.warn("⚠") + "  " + console.muted(
            "Analiz qilib bo'lmadi — baribir yuklab ko'ramiz"))
        probe = None

    preset = app.settings.default_preset
    playlist = False
    if probe and probe.is_playlist:
        answer = input("  " + console.warn("▶") + "  " + console.warn(
            "Bu playlist. Butunini yuklaysizmi? [y/N] ❯ ")).strip().lower()
        playlist = answer in {"y", "yes", "ha", "1"}
    if not playlist:
        preset = choose_preset(app.settings.default_preset)

    if probe:
        _print_probe(probe, preset)

    req = app.make_request(url, preset, playlist=playlist)
    print("  " + console.info("→") + "  " + console.muted(
        f"{preset}  ·  {console.truncate(req.dest, 40)}"))
    result = app.run(req)
    _print_result(result)


# --------------------------------------------------------------------------- #
#  Read-only views
# --------------------------------------------------------------------------- #
def _show_settings(settings: Settings) -> None:
    print()
    print("  " + console.section("SOZLAMALAR", width=58))
    rows = [
        ("download_dir", settings.download_dir),
        ("default_preset", settings.default_preset),
        ("filename_template", settings.filename_template),
        ("create_subfolders_by_site", str(settings.create_subfolders_by_site)),
        ("ignore_existing", str(settings.ignore_existing)),
        ("concurrent_fragments", str(settings.concurrent_fragments)),
        ("http_chunk_size", settings.http_chunk_size),
        ("noplaylist", str(settings.noplaylist)),
    ]
    for k, v in rows:
        print("  " + console.muted(pad(k, 26)) + console.info(v))
    print("  " + console.hr(width=58))


def _show_history(store: history.HistoryStore, limit: int) -> None:
    stats = store.stats()
    print()
    print("  " + console.section("TARIX", width=58))
    print("  " + console.muted(
        f"jami {stats['total']}  ·  ") + console.ok(f"{stats['ok']} muvaffaqiyatli") +
        console.muted("  ·  ") + console.err(f"{stats['failed']} xato") +
        console.muted(f"  ·  {utils.format_bytes(stats['size_bytes'])}"))
    print("  " + console.hr(width=58))
    rows = store.recent(limit)
    if not rows:
        print("  " + console.muted("(hozircha tarix bo'sh)"))
        return
    for r in rows:
        mark = console.ok("✔") if r["status"] == "ok" else console.err("✖")
        when = console.muted((r["created_at"] or "")[5:16])
        preset = console.info(pad(r["preset"] or "", 5))
        title = console.truncate(utils.sanitize_console(r["title"] or r["url"] or ""), 40)
        print(f"  {mark} {when}  {preset}  {title}")
    print("  " + console.hr(width=58))


# --------------------------------------------------------------------------- #
#  Sub-command handlers
# --------------------------------------------------------------------------- #
def cmd_download(app: App, args) -> int:
    urls: List[str] = list(args.urls)
    if not urls:
        # read from stdin (pipe) — one URL per line
        if not sys.stdin.isatty():
            urls = [ln.strip() for ln in sys.stdin.read().splitlines() if ln.strip()]
    if not urls:
        print(console.err("Kamida bitta URL kerak."))
        return 2

    code = 0
    for url in urls:
        req = app.make_request(url, args.preset, playlist=args.playlist, dest=args.dest)
        result = app.run(req)
        _print_result(result)
        code = 0 if result.success else 1
    return code


def cmd_presets(app: App, _args) -> int:
    items = presets.list_presets()
    label_w = max(console.dwidth(p.label) for p in items)
    print("  " + console.section("SIFATLAR", width=58))
    for p in items:
        print("  " + console.ok(pad(p.key, 7)) + "  " +
              pad(p.label, label_w) + "  " + console.muted(p.description))
    print("  " + console.hr(width=58))
    return 0


def cmd_history(app: App, args) -> int:
    if args.clear:
        app.history.clear()
        print(console.ok("Tarix tozalandi."))
        return 0
    _show_history(app.history, args.limit)
    return 0


def cmd_settings(app: App, args) -> int:
    if args.set:
        key, _, value = args.set.partition("=")
        key, value = key.strip(), value.strip()
        if not hasattr(app.settings, key):
            print(console.err(f"Noma'lum sozlama: {key}"))
            return 2
        current = getattr(app.settings, key)
        if isinstance(current, bool):
            setattr(app.settings, key, value.lower() in {"1", "true", "yes", "ha"})
        elif isinstance(current, int):
            setattr(app.settings, key, int(value))
        else:
            setattr(app.settings, key, value)
        save_settings(app.settings)
        print(console.ok(f"{key} = {value}"))
        return 0
    if args.dest:
        os.makedirs(args.dest, exist_ok=True)
        app.settings.download_dir = args.dest
        save_settings(app.settings)
        print(console.ok(f"Saqlash papkasi = {args.dest}"))
    _show_settings(app.settings)
    return 0


# --------------------------------------------------------------------------- #
#  Parser
# --------------------------------------------------------------------------- #
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="videodl",
        description="Professional video downloader (yt-dlp powered).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = p.add_subparsers(dest="command")

    d = sub.add_parser("download", help="URL(lar)ni bir marta yuklab olish")
    d.add_argument("urls", nargs="*", help="video link(lar)i")
    d.add_argument("-p", "--preset", default=None,
                   help="sifat kaliti (best/2160/1440/1080/720/480/mp3/m4a)")
    d.add_argument("-o", "--dest", default=None, help="saqlash papkasi")
    d.add_argument("--playlist", action="store_true", help="playlistni to'liq yuklash")

    sub.add_parser("presets", help="sifatlar ro'yxati")

    h = sub.add_parser("history", help="yuklab olish tarixi")
    h.add_argument("-n", "--limit", type=int, default=20)
    h.add_argument("--clear", action="store_true")

    s = sub.add_parser("settings", help="sozlamalarni ko'rish / o'zgartirish")
    s.add_argument("--set", metavar="KEY=VALUE", help="sozlamani yangilash")
    s.add_argument("--dest", default=None, help="saqlash papkasini o'rnatish")

    return p


def main(argv: Optional[List[str]] = None) -> int:
    console.enable_ansi()
    settings = load_settings()
    app = App(settings)

    parser = build_parser()
    args = parser.parse_args(argv)

    if not args.command:
        return _repl_loop(app)

    if args.command == "download":
        args.preset = args.preset or settings.default_preset
        if not presets.has_preset(args.preset):
            print(console.err(f"Noma'lum preset: {args.preset}"))
            return 2
        return cmd_download(app, args)
    if args.command == "presets":
        return cmd_presets(app, args)
    if args.command == "history":
        return cmd_history(app, args)
    if args.command == "settings":
        return cmd_settings(app, args)

    parser.print_help()
    return 0
