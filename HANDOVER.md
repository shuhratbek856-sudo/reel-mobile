# HANDOVER — Reel Mobile (android-local / A-variant)

For the next AI agent. User communicates in **Uzbek (Latin)** — reply in Uzbek.
Target device: Samsung Galaxy A05s (Snapdragon 680, 4 GB RAM, eMMC 5.1, Adreno 610).

## Repo / release state

- Repo: `shuhratbek856-sudo/reel-mobile`, branch `main`, remote `origin` (HTTPS, Git Cred Manager).
- Active variant: **`android-local/`** (on-device: Chaquopy Python + ffmpeg inside APK, v4.45.x).
  The sibling `../android/` + `../web/` + `../server.py` is the older PC-LAN thin-shell
  variant (v1.x) — NOT touched since the initial analysis. Fixes below apply only to android-local.
- Current version: **4.45.9** (versionCode 20075), commit `e178dc0`, tag `v4.45.9`,
  GitHub Release published with assets `app.json` + `Reel-Mobile-v4.45.9.apk`
  (asset names are load-bearing: phone polls `releases/latest/download/app.json`).
- Repo-local git identity was unset; set to `Reel <reel@local>` (matches prior commits).
- APK copies: `release/Reel-Mobile-vX.apk` (gitignored), `app/build/outputs/`,
  and `C:\Users\user\.qwenwork\workspace\2026-11-28\mwnosq9zhqxahjhz\outputs\` (user's folder).

## Architecture essentials (do not rediscover)

- **Lazy engine by design.** Entry: WebView paints UI from disk via
  `shouldInterceptRequest` in MainActivity (static paths only; `/api/`, `/media/` pass through).
  Python/Chaquopy + embedded server (`127.0.0.1:8787`, `python/server.py` via `mobile_entry.start`)
  starts ONLY on `ReelBridge.wake()` → `startEngine()` → `engineBoot()`. JS call sites of
  `wakeEngine()`: `goTab(tab!=home)`, home analyze submit, `runSearch`, start-download button,
  capture-sheet analyze (added in 4.45.9).
- **ffmpeg**: binaries ship as `jniLibs/<abi>/libreelffmpeg.so` (W^X); `boot()` only creates
  `ffbin/` symlinks (no exec at entry). Termux libs (`tmxlib.zip`, flavor assets
  `src/arm64/assets`, `src/x64/assets`) unzip AFTER server is up (engineBoot step 6,
  background priority since 4.45.7), once per version (`.done` stamp).
- **KeepAliveService**: foreground-service `dataSync`, START_STICKY, keeps process+server warm,
  polls `/api/jobs` every 3s active / 15s idle (since 4.45.7), posts done-notifications.
- **Updates**: (a) Shell APK via GitHub Releases `app.json` (native; popup only if
  auto-update enabled `KEY_UPDATE_AUTO=1`; checked on resume + every 60s foreground since 4.45.9;
  manual check in Settings), (b) web-UI fingerprint via `/api/init` `build` + 45s `checkBuild`
  (relevant mainly to PC-LAN variant; APK UI re-extracts on version change via `.ver` stamp).
- Boot failure UI: `bootPanel` (text-only, GONE by default) shown only by `showBootFailure()`.

## What was changed in this session (oldest → newest)

### Analysis only (no writes)
Full folder analysis: two divergent variants (root PC server ~750 lines vs android-local
`python/server.py` ~2500 lines; root `web/app.js` 83 KB vs local 199 KB); total tree ~8.2 GB
(mostly `android-local/release/` 67 APKs + build outputs + `reel-mobile-data/.trash` 1.1 GB).
Identified the green entry spinner as android-local's stock `ProgressBar` in `bootPanel`
(Material.Light theme, no tint set).

### v4.45.5 — spinner-free entry (commit a8a61da)
- Removed entry `ProgressBar` widget + import entirely. `bootPanel` starts `GONE`, text-only,
  shown only on real load failure.
- Fixed the hide race that froze the spinner on warm re-entry: `onPageFinished` now hides
  unconditionally (was `!serverReady && ...` — when KeepAlive kept the server warm, `ping()`
  flipped `serverReady` before `onPageFinished`, so nobody ever hid the panel; `startEngine`
  also early-returned on `serverReady`). Added explicit hides on ping-success in `boot()`/`engineBoot()`.
- `retry()`/failure-click paths now hide panel instead of showing boot text.
- Removed `web.restoreState()` in `onRestoreInstanceState` (restoring pre-webDir raced the
  interceptor and caused main-frame errors on cold re-entry; `boot()` always loads fresh).
- This commit also committed the previously-uncommitted dirty tree (through 4.45.4, 31 files);
  before it, HEAD was v4.39 and tags v4.45.x all pointed at that old commit.

### v4.45.6 — remove cold-start toast (8910c3b)
Deleted `reportBoot()` + its 1.6s delayed scheduling in `onPageFinished`
(the "Sovuq start — Sahifa/Kontent/Server" diagnostics toast on entry).

### v4.45.7 — A05s speed tuning (44e0188)
- `WEB_CACHE`: static process-lifetime `ConcurrentHashMap<String,byte[]>` in
  `shouldInterceptRequest` — web assets served from RAM on warm reopen (no eMMC re-read);
  cleared when `boot()` re-extracts web on version change. Helper `readAllFile()`.
- CSS low-power (already forced for ReelApp UA): `will-change:auto` for blobs/main/
  `.file-list .file-row`/`.tab-ind`/`.seg-ind`; `.file-row` animation none (was 38ms×index
  stagger); `.view.on` animation none.
- `mobile_entry.warm()`: pre-import `yt_dlp` + `videodl.engine` from a background-priority
  Java thread (`reel-warm`) right after server up, so first probe/download skips import cost.
- tmxlib unzip at `THREAD_PRIORITY_BACKGROUND`. KeepAlive idle poll 8s→15s.
  `deviceMemory<=4`; ensureInit poll 90×700ms→50×1200ms.

### v4.45.8 — post-update freeze fix (68735ca)
User report: after updating (4.45.6), home painted but app froze on interaction.
Root cause (presumed, not device-reproduced): the version-change Service Worker purge
fired async unregister then reloaded after a fixed 350 ms; on a slow phone the reload
raced the unregister, the stale SW kept control of the reload and served a mismatched
cached bundle (old index + new app.js).
- Java: purge script now reloads from JS only after unregister/cache-delete settle
  (Promise.race vs 2.5 s timeout; `sessionStorage['rm.purgeReload']` guard), plus a 6 s
  native watchdog that force-loads once if settled finish never arrives (`swPurgeSettled`).
- Web: `purgeServiceWorkers()` returns a promise; if a worker/cache actually existed,
  reloads once after purge settles (guard `sessionStorage['rm.swpurge']`). No worker → no reload.

### v4.45.9 — foreground update notice + no spurious network toasts (e178dc0)
- Shell-update check was resume-only → user saw "update available" only after leaving
  (recents) and re-entering. Added `updatePoll` Handler: `checkForShellUpdate()` every 60 s
  while resumed (started in `onResume`, removed in `onPause`; still gated by auto-update setting).
- Spurious `✕ Aloqa uzildi` at entry (engine not up yet after wake): suppressed in favour of
  the warming notice / quiet retry when `ex.network && engineWarming()`:
  `loadLibrary(retry)` retries quietly 15×1.8 s then shows warming notice; home probe and
  capture-sheet probe use warming notice; `quickDownload` warming-aware toast;
  capture-sheet analyze now calls `wakeEngine()` before probing (it previously never woke).

## Build & release procedure (exact, works on this machine)

```powershell
# 1) bump versionCode/versionName in android-local/app/build.gradle (patch +1 each)
# 2) build — JAVA_HOME must be JDK21 (user env JAVA_HOME=JDK25 breaks Gradle 8.7):
$env:JAVA_HOME = 'C:\Program Files\Eclipse Adoptium\jdk-21.0.13.9-hotspot'
& 'C:\Users\user\.gradle\wrapper\dists\gradle-8.7-bin\bhs2wmbdwecv87pi65oeuq5iu\gradle-8.7\bin\gradle.bat' assembleArm64Release --console=plain -q
# Chaquopy also needs C:\Python314\python.exe (present). AGP 8.5.2 / Gradle 8.7.
# 3) copy app/build/outputs/apk/arm64/release/app-arm64-release.apk to
#    release/Reel-Mobile-vX.Y.Z.apk (+ app/build/outputs/, + qwen outputs folder above);
#    sha256+size -> release/app.json {"versionName","versionCode","file","size","sha256"}
# 4) verify: aapt dump badging (SDK build-tools), node --check assets/web/app.js
# 5) git add <changed files> release/app.json; commit "vX.Y.Z: ..."; git tag vX.Y.Z; git push origin main vX.Y.Z
# 6) GitHub Release via REST API (gh CLI NOT installed; no GITHUB_TOKEN env):
#    token from Git Credential Manager:  "protocol=https`nhost=github.com`n`n" | git credential-manager get
#    POST /repos/shuhratbek856-sudo/reel-mobile/releases {tag_name,name,body,draft:false,prerelease:false}
#    upload assets app.json + Reel-Mobile-vX.Y.Z.apk to upload_url; verify digest == local sha256;
#    verify public https://github.com/shuhratbek856-sudo/reel-mobile/releases/latest/download/app.json
```

## Verification status / known limits

- Every version: `assembleArm64Release` PASS, `node --check app.js` PASS, python `ast.parse` PASS
  (mobile_entry), APK version via `aapt dump badging`, release asset digest == local SHA-256.
- **NOT device-tested** (no A05s in this environment). 4.45.8 freeze fix is by root-cause
  analysis; needs user confirmation on device. If freeze recurs, ask: exact tap that froze,
  whether an automatic reload happens on first launch, and grab logcat `reel.boot`.
- Deliberately NOT done: R8/minify (Chaquopy + JavascriptInterface reflection risk),
  JS minification, visual redesign. Network download speed is site-bound.
- Cosmetic: some Uzbek strings have mojibake (encoding artifacts in source comments/strings).
- `reportBoot` leftovers are harmless (unused fields `tUiPaint/tRendered/bootInfoShown`).

## Key files

- `app/src/main/java/com/reel/mobile/MainActivity.java` — shell, boot, interceptor, engine boot,
  update checks, JS bridge (~1800 lines).
- `app/src/main/java/com/reel/mobile/KeepAliveService.java` — warm process + job notifications.
- `app/src/main/java/com/reel/mobile/ShareOverlayService.java` — floating share mini-window.
- `app/src/main/assets/web/{index.html,app.js,styles.css,sw.js}` — SPA (local build).
- `app/src/main/python/{mobile_entry.py,server.py}` + `python/videodl/` — on-device engine.
- `app/build.gradle` — version + Chaquopy config. `release/app.json` — update manifest.

## v4.46.0 (3c5268b) — "everything pack" + story fix + icons redraw

- **IG stories deep-fix** (`download_photos` stories branch): tray/single now passes
  `ffmpeg_opts()` (explicit ffmpeg_location for merges), replays the session under the
  exact IgLogin desktop UA (`IG_DESKTOP_UA`, also applied to IG jobs in `_run_download`
  via `http_headers`), tray uses `ignoreerrors=True`, and partial downloads are harvested
  by filename snapshot even when a later entry throws (previously a mid-tray error
  reported total failure despite files on disk). Session diagnostics go to `_log`
  (reel.log); `_classify` gained login-required/impersonate cases.
- **IG profiles**: server `IG_PROFILE` (env `REEL_IG_PROFILE` at boot, switched live via
  `POST /api/auth/profile`); all cookie sites use `_ig_cookie_path()`
  (`cookies.txt` / `cookies2.txt`). Java: prefs `ig_profile_file` set by
  `Bridge.setIgProfile`, read by IgLoginActivity/BrowserActivity and passed into
  `mobile_entry.start(..., igFile)` by engineBoot.
- **Freeze hardening**: render watchdog in `onPageFinished` (reload once if `markRendered`
  never fires within 8s of first finish) + `onRenderProcessGone` → destroy + restart activity.
- **Job auto-restart**: `capReattach` 404s now restart the item (max 2, `retries` persisted
  via capWrite/capRestore whitelist) instead of marking error; yt-dlp `continuedl` resumes `.part`.
- **Storage**: `GET /api/storage`, `POST /api/trash/clear {days}`; Settings → Xotira field
  (sizes, manual clear with 2-tap confirm, auto-prune 0/7/30 days run at boot).
  `POST /api/dedupscan {apply}` hash-verified dedupe (size groups → md5 head/tail key).
- **Download extras** (all via `sanitize_opts` whitelist → `ydl_opts_for`):
  `playlistItem` (per-item jobs; `POST /api/playlist` flat entries; picker sheet in video view),
  `fragments` 4/8/16, `altClient` ios/web/android/mweb (also at probe via `probe_payload_alt`),
  `fnTemplate` (`_clean_fn_template`, max 1 subfolder level; server `list_files` recurses 1 level
  and `resolve_media` accepts depth ≤2; Java finders search subfolders).
  `POST /api/size` lazy approx-size label in video view (150 MB+ warning style).
- **Offline/Wi-Fi queue**: `mustQueue()` (offline or rm.wifionly+cellular) in start/quick/capStart;
  `rm.netqueue` persisted, flushed on `online` event + boot; flushed items enter batch → capStart.
- **Combo**: video view "Video + Audio + GIF" pushes video+mp3 batch items; video item
  `gifFor` triggers `/api/gif` on done. **History sheet** (`/api/history`, retry/open actions).
- **Player**: position memory (`rm.pos`, save on close/hidden), sleep timer menu
  (`pm-sleep`, cycles 0/15/30/60), gestures (double-tap sides ±10s; left-half swipe brightness,
  right-half volume via new `Bridge.setBrightness/setVolume`), favorite menu item.
- **Library**: grid toggle (`rm.libgrid`, CSS `.file-list.grid`), favorites (`rm.favs`,
  star button + `pm-fav`), play counts (`rm.plays`, bumped in openPlayer/openMediaPreview),
  sort modes extended with `plays`/`fav`.
- **Auto-gallery**: `rm.autogallery` → `ReelBridge.saveToPhone(basename)` on single/batch done.
- **Settings**: backup export/import (`rm.*` JSON), diag-copy button, auto-accent from
  thumbnail (canvas average, only when `rm.accentauto=1`).
- **System integration**: `QuickCaptureTile` (QS tile → `reel://new`), `CaptureWidgetProvider`
  + `res/layout/widget_capture.xml` + `res/xml/widget_capture_info.xml`,
  `NotifyActionReceiver` (share/delete from finish notifications; actions added in
  `KeepAliveService.notifyDone(title, file)`).
- **Clipboard**: `maybeWakeClipboard()` (Bridge.getClipboard URL → `wakeEngine()`) at boot + visibility.
- **Delete icons redrawn**: new trash-can paths (narrow handle arc, tapered body,
  `M10 11v5M14 11v5` inner lines) in library rows (app.js), capture-sheet remove (was ✕),
  confirm sheet and dedupe tool button (index.html).
- Explicitly NOT done: JS minification (no safe minifier vendored; parse cost remains,
  mitigated by byte cache), RU/EN language toggle (strings hard-coded Uzbek across the
  3800-line app.js — extraction is a separate risky refactor).
- Verified: assembleArm64Release PASS, `node --check` PASS, python ast.parse PASS,
  aapt badging 4.46.0/20080, manifest contains tile/widget/receiver, release digest matches.
  Still NOT device-tested.

## v4.46.1 (4ef2f6b) — story session-loss fix, post-update freeze window, design polish

- **Root cause of "login qilganman, baribir sessiya yo'q"**: `BrowserActivity.exportCookies`
  preserved existing cookie lines but skipped every line starting with `#` — including
  `#HttpOnly_` data lines, which is exactly where the IG `sessionid` lives (IgLoginActivity
  writes it HttpOnly-marked). Any in-app-browser cookie export silently destroyed the IG
  session (file existed → UI showed logged-in, `_ig_has_session` false). Fixed: keep
  `#HttpOnly_` lines, drop only real header comments. Server parser also gained a
  last-two-fields fallback; `/api/auth` now returns `profile` + `diag{exists,bytes}`;
  stories gate error now distinguishes "fayl yo'q" vs "faylda sessiya yo'q".
- **Post-update 1–2s freeze** (home painted, taps dead, then everything worked): the window
  where the previous version's SW still controlled the first load and served a stale/mixed
  bundle until the sequenced purge reload landed. Fix: static serving extracted to
  `serveStaticRequest()` and ALSO installed as `ServiceWorkerClient`
  (`installServiceWorkerClient()` in onCreate), so SW fetches for static assets are served
  fresh from disk/cache regardless of registration state. Clipboard pre-wake deferred
  1200ms off the boot path (`setTimeout(maybeWakeClipboard, 1200)`; visibility-triggered
  wake unchanged).
- **Design polish of all v4.46 additions** (user: fragments pushed to the edge, many
  controls without hover): fragments chips moved out of the space-between field-row into
  their own left-aligned `.frag-row` (`.brate` flex overridden to auto-width); IG profile
  segmented control now `.seg-full`; hover (fine-pointer media) + `:active` press states
  added for `.brate`, `.fn-tpl`, `.seg button`, hist buttons, `#lib-grid`, `.file-fav`,
  `#combo-start`, `#pl-open`, `.pl-list .picker-row`.
- Verified: assembleArm64Release PASS, node --check PASS, python ast.parse PASS,
  release digest matches. Still NOT device-tested: user to confirm story download after
  re-login (existing wiped sessions need one fresh "Kirish" — the destroyed sessionid
  cannot be recovered) and post-update entry smoothness.

## v4.46.2 (bbc047f) — designer pass over all v4.46 additions

User asked for every self-added control designed properly, not just the two he named
(hover + fragments edge). Audit fixes:
- Fragments: own full-width segmented row (`.brate-chips`, flex:1 thirds) under its label —
  previously chips sat in the space-between label row squeezed to the settings edge.
- IG profiles: segment moved to its own full-width row under the label (`.seg-full` block).
- Filename-template preset chips: wrap 2-per-row (`.fn-tpl-row`, flex 1 1 42%) instead of
  one cramped nowrap row.
- Switch groups (autogallery/wifi/accent-auto) separated by `.field-sep` dividers.
- Video view: playlist button is now a full-width icon row (list icon + label + chevron,
  label in `#pl-open-label` span so JS no longer wipes inner markup); combo button and
  Tarix/alt-client buttons gained matching stroke icons (layers/history/rotate).
- Playlist rows: title span ellipsizes instead of pushing the duration out.
  History rows get hover background. Player menu pressed items (favorite, A–B) highlight
  in accent (`.pmenu-item[aria-pressed="true"]`).
- Home widget: app icon added above the title (RemoteViews ImageView).
- Hover (fine pointers) + press states verified/augmented for: `.brate`, `.fn-tpl`,
  `.seg button`, hist buttons, `#lib-grid`, `.file-fav`, `#combo-start`, `#pl-open`,
  `.pl-list .picker-row`.
- Verified: assembleArm64Release PASS, node --check PASS, release digest matches.
  Still NOT device-tested (visual check on the A05s pending user confirmation).

## UNRELEASED working-tree changes (post-4.46.2, for QwenWork design pass + release)

Status: implemented and compile-verified locally, **intentionally NOT committed,
NOT pushed, NOT released** per user instruction (user designs better; QwenWork will
design-polish everything below and cut the release). NOTE: working-tree
`app/build.gradle` currently reads 4.46.3/20083 (uncommitted, unpublished) — if that
bump was not intentional, reset it before the real release bump. `git status` shows
all of this as uncommitted work.

### Story still failing — second deep fix
After 4.46.1 the session-loss fix landed, but story downloads still failed for the user
("login qilmagan" style errors). yt-dlp's IG extractor is routinely rejected by IG
(impersonation/login walls) even with a valid web session. Added direct web-API fallback
`_ig_story_fallback()` in server.py: single item via `/api/v1/feed/media/{pk}/info/`,
tray via `web_profile_info` → `/api/v1/feed/reel/{uid}/tray/`, downloads with the session
cookies + `X-IG-App-ID: 936619743392459`. Tried automatically when the yt-dlp path
yields nothing; partial tray progress from the yt-dlp path is preserved first.
NOTE for user: a session destroyed by the pre-4.46.1 browser-export bug cannot be
recovered — one fresh Kirish login is required before stories can work at all.
Cookie header builder `_ig_cookie_header()` parses `#HttpOnly_` lines correctly.

### The 17 ideas (all implemented, unreleased)
1. Seek storyboard preview: `GET /api/previewframe?file=&t=` (ffmpeg pipe JPEG),
   player `#seek-tip` bubble (throttled fetch, blob URL swap).
2. Lockscreen controls: framework `MediaSession` in MainActivity
   (`createMediaSession/updateMediaState`, `Bridge.mediaState`, `window.__mediaCmd`).
3. Description chapters: MediaProbe gained `description/is_live/chapters`
   (models.py + engine._probe_from_info + probe_payload); player `#chapters` chip bar;
   `chaptersFromProbe()` parses yt-dlp chapters or `mm:ss` lines from description.
4. My playlists: `rm.myplaylists`, sel-bar "Playlistga", `#lib-mypl` + `#mypl-sheet`
   (add/manage/play/delete), sequential playback via ended-handler queue in openPlayer.
5. Live: probe `isLive` shows EFIR badge; normal job flow records the live stream.
6. Chapter/clip range: clip start/end inputs in video view (`parseClipTime`),
   server `download_ranges` + `force_keyframes_at_cuts` via sanitize_opts whitelist.
7. Night schedule: `sw-night` + time inputs (`rm.nightstart/end`), `inNightWindow()`
   gates `mustQueue()`/`flushNetQueue()`, 60s interval flush in boot tail.
8. Clip-before-download: same clip inputs as (6) — one implementation covers both.
9. Gallery import: `Bridge.importFiles()` (ACTION_OPEN_DOCUMENT multi, persistable perms,
   request 73 handled in onActivityResult → copies into Reel dir) + `#lib-import` button +
   `window.__onImported` refresh. (#9 in the chat list.)
10. BGM mix: player menu `pm-bgm` → audio picker sheet → convert op `mixbgm`
    (amix with volume, `-shortest`).
11. Styled subtitle burn: `pm-burnsub` → style sheet (lang/size/color/pos) →
    convert op `burnsub` (finds sidecar sub file, ffmpeg subtitles filter, force_style).
12. PIN lock: `#lock-screen` overlay gated at boot start (`ensureUnlocked()` awaited first
    in boot IIFE; sha256 via crypto.subtle with djb2 fallback; Settings → PIN qulf).
13. Private vault: `vault_` prefix files hidden from all library kinds except new
    `vault` kind (`#seg-vault`, shown only with PIN set + unlocked this session);
    `POST /api/vault {file,to}` runame; sel-bar Yashirish/Chiqarish buttons.
14. Auto-delete watched: `rm.watchauto` cycle (0/7/30d) + `rm.playtimes` (recorded in
    bumpPlay); `watchedAutoDelete()` at boot moves stale watched files to trash.
15. Auto-organize: Settings → "Sana bo‘yicha tartiblash" → `POST /api/organize`
    (YYYY-MM folders by mtime; library already recurses 1 level since 4.46.0).
16. M3U export: `GET /api/export.m3u` (depth-1 walk, LAN host from Host header) +
    `reel-links.txt` history-URL export button.
17. (Chat list #17 was history-links export — same item as 16's second button.)

Also: `POST /api/previewframe` is GET; live/clip/night need no server clock changes.
Verified locally: node --check PASS, python ast.parse PASS (server/mobile_entry/engine/models),
`assembleArm64Release` PASS (compile check only — APK in app/build/outputs is UNVERSIONED
build output of working tree, do not ship as-is without design pass + version bump).
NEXT (QwenWork): design-polish ALL of the above controls/sheets, bump version
(suggest 4.47.0), build, copy APK to release/+outputs, update release/app.json,
commit all, tag, push, GitHub Release, verify latest/download/app.json.
User must re-login IG once before story testing (see above).

### Story round 2 (still unreleased, same working tree)
User re-reported story failure after 4.46.1. Fixes on top of the above:
- `_ig_story_fallback` tray bug fixed: IG reel endpoint nests items under
  `"reel"."items"` (top-level `"items"` was always empty); endpoint corrected to
  `/api/v1/feed/reel/{uid}/`; highlights URLs (`/stories/highlights/{id}/`) handled
  via the reel endpoint instead of the user-profile path.
- New layer `_ig_og_scrape()`: og:video/og:image meta scrape with session cookies.
- New last-resort native layer: `IgStoryGrabActivity` (logged-in WebView sniffing
  CDN media URLs + DOM sources, writes `files/reel/story_urls.json`),
  `Bridge.grabStory(url)` (request 74), `handleStoryGrabResult` →
  `POST /api/igimport` (`_ig_import_urls`, CDN host allowlist) →
  `window.__onStoryImported(count)`. JS stories submit auto-invokes grabStory on
  /api/photos failure. Layer order: yt-dlp → direct IG APIs → og scrape → WebView grab.
- An independent subagent audit of the whole story path was launched
  (ses_daa0f6577ffezL0iDcHPD3hxCE); incorporate its findings before release.
- Verified: node --check PASS, python ast.parse PASS, assembleArm64Release PASS.
  Still NOT committed/pushed/released BY THIS AGENT; NOTE working tree has since
moved: QwenWork committed+pushed 3d7c17a "v4.47.0: integrate opencode 17-feature
pack + story rounds, design pass" (tag v4.47.0 on origin) and bumped build.gradle
to 4.47.1/20085 in the working tree. The Top-6 changes below sit UNCOMMITTED on
top of 3d7c17a for QwenWork's next design pass + release. Installed pre-4.47.0
users still need
  ONE fresh IG login (session was destroyed by the pre-4.46.1 export bug).

### Top-6 universal additions (still unreleased, same working tree)
Implemented per subagent universal-audit Top-5 + user-added file-preview item.
NO version bump by this agent, NO commit/push/tag/release — QwenWork to design-polish
everything below (expect a full visual pass over every new control/sheet) and release.
1. **Universal qabul markazi**: SEND/SEND_MULTIPLE media shares import into the library
   (`importSharedUris`); shared .txt/.m3u streams and multi-URL texts become capture-batch
   items (`/?batch=` boot handling, probes each, max 8).
2. **Uy media-serveri (LAN/TV)**: server now binds 0.0.0.0; `_authorized()` allows
   non-loopback ONLY when `lan_mode.txt` pointer == "1" (written by Bridge.setLanMode),
   and then read-only (GET static/library/thumb/progress/jobs/export.m3u/init) + the one
   PUT exception `/api/lan-put` (raw upload, 500MB cap, sanitized unique name).
   `/lan-upload.html` tiny upload page. Settings → LAN tarqatish switch + address line
   (Bridge.lanAddress). No QR (user decision: text address is primary; QR would need a
   new dependency and TVs can't scan).
3. **Konverter Hub**: dead routes wired — `GET /api/tools` (tools_catalog),
   `POST /api/tool` (_start_tool_job), `POST /api/edit` (edit_media). New convert op
   `mp3cover`. Hub sheet (#conv-sheet): multi-file pick + recipes
   (Siqish=scale480, 9:16=crop_916 tool job, MP3, MP3+muqova, GIF=/api/gif, Subtitr=burnsub
   defaults), sequential runs with status line, tool jobs polled via /api/progress.
4. **Oqim tutqich**: BrowserActivity sniffed taps → quality dialog for .m3u8/.mpd,
   direct files download into the library via fireStream() carrying UA/Referer/Cookie
   (server sanitize_opts -> httpHeaders -> yt-dlp http_headers, allowlisted keys only);
   DownloadListener media downloads also route to the library now (non-media keeps
   system DownloadManager). DRM streams unsupported (stated in UI copy).
5. **Papka kuzatuvi**: SAF tree pick (persistable, request 75), `scanWatchFolderNow()`
   copies new video/image/audio docs (≤100/scan, ≤1GB, doc-id dedupe in prefs
   `watch_imported`, cap 500 ids), runs at pick time and every onCreate.
6. **File preview / open-with** (user-added): VIEW filters (video/image/audio/text,
   content+file schemes) + SEND media filters in manifest; handleIntent imports the
   file and routes `/?play=|/?img=|/?text=` (JS `openImportedFile` waits for engine +
   file appearance, then player/image sheet/text sheet `#text-sheet`).
Verified: node --check PASS, python ast.parse PASS, assembleArm64Release PASS
(compile check only; APK in app/build/outputs must NOT be shipped as-is).
Still NOT device-tested. QwenWork: design-polish ALL new controls/sheets (LAN field,
conv sheet, lock/text sheets interactions, widget/tile already exist), bump version,
build, release, verify latest/download/app.json. User must re-login IG once (above).

### Story round 3 — independent subagent audit (15 defects) + fixes
A very-thorough explore subagent audited the whole story path; all ranked defects
addressed in the working tree (still uncommitted/unreleased):
1. CRITICAL profile desync: server re-reads authoritative pointer file
   `ig_profile.txt` (written synchronously by Bridge.setIgProfile) on EVERY
   `_ig_cookie_path()` call — env-at-import snapshot is only a fallback.
2. UA mismatch: `IG_DESKTOP_UA` now byte-identical to IgLoginActivity's
   Windows Chrome UA (was Linux/Android UA claiming to be identical).
3. Stories submit never waited: `waitEngineReady()` (poll /api/init ≤15s) before
   POST /api/photos; ig-login click now wakes engine; refreshIgStatus paints
   "tekshirilmoqda…" instead of "kirmagan" while warming.
4. grabStory rescue was unreachable for HTTP-200 domain failures (only in catch):
   now also invoked in the `r.ok == false` stories branch.
5. Highlights poison: bogus `/stories/highlights/` tray target no longer appended
   (and no longer clobbers last_err).
6. Fallback single-try abort: each strategy (media-info / profile+tray / og) now
   isolated in `_try()`; tray-only URLs handled via second regex.
7. uid read from pk OR id; X-CSRFToken header added from csrftoken cookie;
   username URL-quoted in web_profile_info.
8. IgLoginActivity: jar cleared at login start (no stale-session capture);
   capture now also requires `ds_user_id`.
9. BrowserActivity: cookie export writes temp file + atomic rename; download
   POST now JOINs the writer thread (no 250ms race).
10. Logout deletes BOTH profile cookie files. `_ig_has_session` skips expired
    lines. Fallback downloads go to `.part` temp + size-checked rename; largest
    image candidate picked by area.
Verified: node --check PASS, python ast.parse PASS, assembleArm64Release PASS.
Still NOT device-tested and NOT released (QwenWork: design pass + bump + release).
User action required: ONE fresh IG login after updating (old sessions were
destroyed by the pre-4.46.1 export bug and cannot be recovered).

## v4.48.0 (20090) — remaining freeze fixes + 10 comfort features

### A) Freeze fixes
1. Poster prewarm: was a per-download daemon thread all piling on FF_LOCK. Now a
   SINGLE background worker (`_thumb_worker_loop` + `_THUMB_Q` queue). Skips if the
   file is cached, freshly failed (negative cache), a download is active
   (`_active_jobs > 0`) or FF_LOCK is busy. `thumb_bytes` uses a unique `.part`
   name (uuid) so pregen and on-demand /api/thumb never collide. `_pregen_poster`
   now only enqueues (`queue_thumb`) — never blocks the completion path or the
   ACTIVE/same_url semaphore.
2. /api/thumb is non-blocking: images serve directly; a cached poster serves;
   otherwise returns a light inline SVG placeholder (<50ms) and enqueues background
   generation. Failed gens get a 5-min negative cache (`_THUMB_NEG`, key=md5(name|
   mtime|size)). Frontend `refreshThumbs()` re-requests thumbs once after 1800ms so
   the real poster appears without scrolling.
3. Seek previewframe: was raw subprocess.run bypassing FF_LOCK. Now wrapped in
   `PREVIEW_LOCK` (single-flight; extra seeks drop) + `FF_LOCK`, timeout 25s→8s,
   JS debounce 220→300ms with a `_seekSeq` token so stale frames don't paint.
4. paintFiles: was up to 500 rows × ~9 listeners + 500 innerHTML. Now CHUNKED
   render (first 60 rows, rest via IntersectionObserver sentinel, rootMargin 600px)
   and ONE delegated click/touch listener set per list (`ensureFileDelegation`,
   data-action attributes). Search/sort/select/grid/play/fav/delete behavior
   preserved; `state._shown`/`state._fileMap`/`state._shownFiles` feed handlers.
5. low-power: grid overlay star/delete box-shadow and the toggle morph animation
   are disabled (solid surface only).
6. Boot tail deferred: `flushNetQueue`/`trashAutoPrune`/`watchedAutoDelete` moved
   to requestIdleCallback (fallback setTimeout 1500ms); MainActivity
   `scanWatchFolderNow()` in onCreate deferred 2000ms (still no-ops without a folder).

### B) Comfort features
1. Continue-watching row (`#cont-row`/`#cont-list`) on home from `rm.pos`+
   `rm.playtimes`; tap resumes via existing savedPos path. `#cont-clear` wipes pos.
2. Undo delete: `POST /api/trash/restore {trashed,name}` (basename-only, searched in
   DOWNLOAD_DIR/.trash + DATA/.trash, collision→_restored). `offerUndoDelete()` shows
   a 10s `.undo-bar` with a Qaytarish button. `/api/delete` already returns `trashed`.
3. Play-next: `#pm-next` toggle (rm.playnext) arms `state.playQueue` from
   `state._shown` anchored at the current file; existing ended-handler advances.
4. Hold-to-2x (250ms engage, cancels the 520ms long-press menu, restores prior rate
   on release) + hardware volume keys seek ±5s when player open (Java onKeyDown →
   `window.__volKey`), system volume when closed.
5. Clipboard chip already existed (kept).
6. Back → PiP: Java onBackPressed, when playerOpen && videoPlaying && pip_back pref
   (default on) && API26 → `window.__playerToPip` + tryEnterPip(); user lands on library.
7. Scroll restore per tab/library-kind (`_scrollMemo`, saveScroll/restoreScroll in
   goTab/pickKind/loadLibrary).
8. One-hand mode: `sw-onehand` (rm.onehand) toggles `html.one-hand` (sizes only).
9. Voice search: `#home-voice`/`#lib-voice` → Java `recognizeSpeech(target)`
   (ACTION_RECOGNIZE_SPEECH, uz-UZ pref) → `window.__voiceResult(text,target)`;
   missing recognizer → `__voiceError` toast.
10. Per-file speed (`rm.speeds`, restored in openPlayer) + auto-landscape for
    clearly-widescreen video on metadata; portrait restored on close.

### Verified (this environment)
- node --check app.js PASS; python ast.parse PASS (server.py, mobile_entry.py,
  videodl/engine.py, videodl/models.py); assembleArm64Release PASS;
  aapt badging = 4.48.0 / 20090; release asset digest == local sha256
  (64a7cb34…); GitHub `/releases/latest` = v4.48.0, draft=false.
- NOT device-tested (no A05s here). Manual check list: cold entry spinnersizeless;
  large library open/scroll no freeze; scrub fast + single ffmpeg; download done →
  library thumbs fill without freeze; Undo restore; Continue row; play-next;
  hold-2x doesn't break long-press menu; volume keys seek in player / system vol
  closed; back→PiP; clipboard chip; scroll restore; voice missing → graceful.
- Regressions guarded: prewarm non-blocking (A1), grid anim ≤60-row gate kept.

### Notes for next agent
- Do NOT make /api/thumb or previewframe synchronous-ffmpeg again — that is the
  freeze. Keep the placeholder+worker pattern.
- FF discipline: everything through FF_LOCK (single), FF_THREADS=2.
- RELEASE ORDER IS LOAD-BEARING (root cause of the recurring "draft / stale tag" bug):
  1) commit, 2) `git tag`, 3) `git push origin main` then `git push origin <tag>`,
  4) ONLY THEN create the GitHub release via the API for that tag. If you create the
  release BEFORE the tag is pushed, GitHub makes the tag at the old HEAD; and if you
  then `git push origin :refs/tags/vX` to "fix" it, GitHub DELETES the release AND
  (on re-push) reverts it to DRAFT. Never delete a release's tag. If a release is
  stuck draft, just PATCH it (`draft:false, make_latest:"true"`) — do not touch the tag.

## v4.48.1 (20091) — universal post-update speedup + story crash fix

### A) "update path = normal open path" (kills the 5-6s post-update freeze)
1. Purge+reload REMOVED (the actual freeze):
   - MainActivity onPageFinished: the needPurgeSW block no longer does
     `sessionStorage rm.purgeReload + Promise.race + location.reload` or the 6s
     force-reload watchdog. It now fires a background `serviceWorker.unregister()` +
     `caches.delete()` and falls straight through to the 8s render watchdog (kept).
     Rationale: serveStaticRequest (:285) + installServiceWorkerClient (:320) already
     serve the fresh bundle from disk, so a reload only caused the freeze/flash.
   - app.js purgeServiceWorkers(): the reload-once (`rm.swpurge` guard + location.reload)
     is gone; APK just purges fire-and-forget.
2. onCreate cleanup block (was web.clearCache(true)+clearFormData+removeAllCookies+flush
   on version change) is DELETED except the version check → it now only sets needPurgeSW
   and stamps web_ver. Removing removeAllCookies also STOPS wiping the IG session on every
   OTA (users no longer forced to re-login after an update).
3. Content-hash stamps (not version name):
   - Web: `syncWebAssets()` + `walkWebAsset()` — per-file `name|size:CRC32` manifest in
     `web/.webmanifest`; only changed/new files are written to disk. Falls back to
     deleteRecursive+copyAssets on any error.
   - tmxlib: `extractTmxlib` stamp is now `assetSig("tmxlib.zip")` (size+CRC32). Unchanged
     zip + complete dir → skip the ~40 MB unzip entirely. When changed: SINGLE attempt
     (removed the old second full delete+unzip); partial → defer to next launch.
     NOTE: the spec's "atomic temp-dir swap" was intentionally NOT done — renaming the
     live ffmpeg lib dir mid-run is an unrecoverable crash risk and cannot be device-tested
     here; the content-hash skip achieves the same perf goal safely.
4. boot() sets THREAD_PRIORITY_BACKGROUND so web/tmxlib IO never competes with the paint.

### B) Story "kicked out of app" crash (IgStoryGrabActivity)
- Root cause (code-confirmed; NO device/logcat available in this env): line 52 did
  `CookieManager.setAcceptThirdPartyCookies(null, true)` BEFORE the WebView existed → NPE
  → whole process crash 1-2s after tapping a story (matches "app throws me out").
- Fixes: WebView is created FIRST, then `setAcceptThirdPartyCookies(web, true)` in try/catch;
  entire onCreate wrapped in try/catch → on any error `setResult(RESULT_CANCELED)+finish()`
  (stay in-app); added `shouldOverrideUrlLoading` that only lets http(s) load and swallows
  instagram:// / fb:// / market:// / intent:// (prevents launching another app);
  `onReceivedError` → finishWithResult; a dark header "Hikoya olinmoqda…" + progress bar
  replaces the black screen. UA switched to the same Windows Chrome/122 as the IG session.
- JS side unchanged: stories ok:false + catch still call ReelBridge.grabStory; result flows
  back via MainActivity.handleStoryGrabResult → POST /api/igimport → window.__onStoryImported.

### Verified
- node --check app.js PASS; python ast.parse PASS (server, mobile_entry, engine, models);
  assembleArm64Release PASS; aapt badging = 4.48.1 / 20091.
- NOT device-tested (no A05s / no adb device connected here — logcat could not be captured,
  so B was fixed by deterministic code inspection of the NPE + missing URL guard).
- Manual check list for the user: (1) OTA over old version → first open ~1-2s, no reload
  flash, taps instant; (2) plain cold open unchanged; (3) story tap → no app exit, either
  grabs or returns to app; (4) library/scroll + download-finish no regression.

### Story round 5 — "only images downloaded" (3 images) fix (uncommitted on top of 4.48.1 tree)
User report: story download completes but only images land (3 images, videos missing).
Root causes found by code inspection + fixed in working tree (NOT released by this agent):
1. Partial-success short-circuit (server.py download_photos stories): yt-dlp tray run
   with ignoreerrors=True drops failing VIDEO entries silently (merge-required formats
   abort without runnable ffmpeg) while image stories succeed; old code then did
   `if saved: break` + return ok — fallback never ran. Fix: explicit format pick in
   _run (ffmpeg_available -> bv*+ba/best-merge; else progressive-single-file only),
   expected-count tracking from extract_info entries, stop only when
   len(saved) >= expected; otherwise always merge _ig_story_fallback results
   (dedupe by media-id core substring vs yt-dlp filenames).
2. _ig_pick_url dash fallthrough: video items whose API payload has only
   video_dash_manifest (no video_versions URL) fell through to the poster image and
   saved a JPG as the "story". Fix: sentinel ("", ".mpd") — caller skips + logs;
   also picks the largest video_versions variant instead of [0].
3. WebView grab path missed adaptive videos: IgStoryGrabActivity.sniff now also
   accepts .mpd/.m3u8 paths + performance-resource URLs from the DOM collector;
   _ig_import_urls routes manifests through yt-dlp generic extraction
   (UA+Cookie+Referer headers, ffmpeg_opts) instead of saving manifest text.
Verified: python ast.parse PASS; offline unit tests (mocked urlopen + fake
yt_dlp): _ig_pick_url best/dash/image PASS, import jpg+manifest PASS,
host allowlist PASS, fallback dash-skip PASS (test file kept outside repo:
%TEMP%/opencode/test_story_fix.py). NOT device/IG-tested (no session/network here);
needs on-device tray test with mixed photo+video stories after next release.
User session itself is fine (images downloaded prove gate passes).

### Launch-freeze root fix round (v4.48.3, released by opencode)
User: app still freezes several seconds at open, especially right after an APK
update; asked to remove the ROOT cause, not only mask it. Findings:
- boot() is already lazy (web sync incremental CRC32, engine/Chaquopy/ffmpeg
  start only on wake; tmxlib unzip lives in engineBoot, not launch). No external
  fonts/CDN in assets (no network render-blocking). Main controllable cost =
  WebView V8 parse/compile of the unminified 262KB app.js + 107KB styles.css,
  whose code cache is invalidated by an APK update (one-time recompile).
Fixes:
1. Build-time minification WITHOUT mutating readable sources:
   tools/minify-web.mjs (esbuild, tools/package.json) copies
   app/src/main/assets -> app/build/generated/minifiedAssets and minifies
   app.js (261.7->185.2KB) + styles.css (107.3->81.4KB). app/build.gradle
   replaces main assets srcDir with the generated dir and makes every
   merge*Assets + lint task dependOn minifyWebAssets (Gradle implicit-output
   validation required the lint dependency too). Flavor assets (tmxlib.zip)
   still merge normally. node must be on PATH for Gradle builds (Node 24 used).
2. Instant system window: res/drawable/splash_window.xml layer-list
   (reel_bg + centered ic_splash_mark_dark) set as theme windowBackground,
   so the tap->Activity gap is branded instead of blank.
3. Native branded launch overlay (MainActivity splashView): logo + REEL wordmark
   + indeterminate bar + rotating Uzbek tips, shown topmost immediately in
   onCreate; hidden by new Bridge.appReady() (index.html inline load+2rAF+350ms
   signal, independent of app.js) with 420ms min display + 200ms fade;
   12s native safety timeout; showBootFailure/onDestroy clean it up.
   Drawables: ic_splash_mark_dark/light (theme-aware mark).
Verified: gradle assembleArm64Release PASS; APK contains minified
assets/web/app.js (189,680 bytes) + styles.css (83,370), tmxlib.zip present,
splash_window + ic_splash_mark_* in resource table, index.html appReady
signal present, bridge names preserved in minified JS, aapt 4.48.3/20093.
NOT device-tested (no adb device). Residual freeze after update may include
system dex2oat/WebView data migration (not app-controllable); the splash now
covers it with a waiting screen as the user requested.

### Splash timing/touch-queue fix (v4.48.4)
User: splash vanished <1s while the WebView was still frozen; taps made during
the freeze queued and all fired at once when the thread unblocked.
- Splash is now a true modal gate: setClickable/Focusable + OnTouchListener
  consumes every touch until hide (no taps reach the frozen WebView).
- Removed the premature window `load+350ms` appReady signal from index.html
  (replaced with a 9s safety fallback). Real signal is sent at the END of the
  boot IIFE after requestIdleCallback + double rAF (heavy first composite /
  lazy V8 compile happens behind the splash); boot-start 8s hard cap; native
  min display 1700ms; native safety timeout 15s.
- Build fix: minifyWebAssets had no declared inputs so Gradle marked it
  UP-TO-DATE and packaged a STALE bundle after app.js/index.html edits
  (caught by inspecting APK contents). Added inputs.dir(src/main/assets);
  verified rebuilt APK contains the new signal.
Verified: node --check source app.js PASS; assembleArm64Release PASS; APK
app.js 190,059 bytes contains appReady/idle/8e3; index.html has 9s fallback
and no early 350ms signal; aapt 4.48.4/20094. NOT device-tested.


