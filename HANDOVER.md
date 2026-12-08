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
