package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.DownloadManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PictureInPictureParams;
import android.content.Context;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Intent;
import android.content.IntentFilter;
import android.speech.RecognizerIntent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.RectF;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.media.AudioManager;
import android.provider.DocumentsContract;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.view.WindowManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Log;
import android.util.Rational;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.DownloadListener;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import androidx.core.app.NotificationCompat;
import android.content.res.ColorStateList;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Reel Mobile РІР‚вЂќ fully on-device build.
 *
 * Unlike the thin LAN shell, this APK carries the whole product: the UI, the
 * Python engine and ffmpeg. The same server.py that runs on the PC runs here in
 * a thread, listening on 127.0.0.1, and the WebView loads that address. So the
 * front-end, the API and every rule stay identical between the two builds РІР‚вЂќ only
 * the machine executing the download changes, and it is now the phone.
 *
 * Three Android facts shape the startup code below:
 *
 *   1. An app may not exec() a binary from its own data directory (W^X, enforced
 *      since Android 10). Only nativeLibraryDir РІР‚вЂќ where the system unpacks
 *      jniLibs/ entries РІР‚вЂќ is both on disk and executable. So ffmpeg ships as
 *      jniLibs/<abi>/libreelffmpeg.so and is reached through a symlink.
 *
 *   2. yt-dlp looks for a file literally named "ffmpeg" inside ffmpeg_location,
 *      so ffbin/ffmpeg -> nativeLibraryDir/libreelffmpeg.so is created once.
 *
 *   3. ffmpeg's DT_NEEDED entries are the Termux libraries, which must be
 *      real files with their SONAME names (libavcodec.so.63, not .so.63.24.100)
 *      and are found through LD_LIBRARY_PATH. They live in files/tmxlib because
 *      only 2 files can be exec'd and the other 91 are just dependencies.
 */
public class MainActivity extends Activity {

    private static final String PREFS = "reel";
    private static final String KEY_THEME = "theme";
    private static final String KEY_REPO = "repo";
    private static final String KEY_UPDATE_AUTO = "update_auto";
    private static final String KEY_MINI = "mini_on";
    private static final String KEY_UPDATE_LATER = "update_later_until";
    private static final String KEY_UPDATE_LATER_VERSION = "update_later_version";
    private volatile int pendingUpdateCode = 0;
    /* Foreground update poll: checkForShellUpdate() used to run only on
       resume, so "yangi versiya" appeared only after leaving and re-entering
       the app. While resumed, re-check every 60s (single-flight inside
       checkForShellUpdate; no-op when auto-update is off). */
    private final Handler updatePoll = new Handler(Looper.getMainLooper());
    private final Runnable updatePollTick = new Runnable() {
        @Override public void run() {
            checkForShellUpdate();
            updatePoll.postDelayed(this, 60000);
        }
    };
    /* Auto-update source when the user has not set one. The A-variant has no PC
       server, so GitHub releases is its only channel; pointing it here means the
       very first install already self-updates on every later build. */
    private static final String DEFAULT_REPO = "shuhratbek856-sudo/reel-mobile";
    private static final int PORT = 8787;
    private static final String LOCAL = "127.0.0.1:" + PORT;
    private static final Pattern URL_IN_TEXT = Pattern.compile("https?://[^\\s\"'<>()]+");
    private static final Pattern REPO_SLUG = Pattern.compile("[A-Za-z0-9._-]+/[A-Za-z0-9._-]+");

    private WebView web;
    private TextView bootText;
    private FrameLayout bootPanel;
    // Branded native launch overlay: shown BEFORE the WebView can paint and
    // kept until the page reports appReady (or a safety timeout). It makes
    // the post-APK-update WebView/V8 warm-up read as "loading", not a freeze.
    private FrameLayout splashView;
    private TextView splashStatus;
    private final Handler splashHandler = new Handler(Looper.getMainLooper());
    private volatile boolean splashDone = false;
    private long splashShownAt = 0;
    private final Runnable splashTimeout = this::hideSplash;
    private final Runnable splashTips = new Runnable() {
        int i = 0;
        final String[] tips = {
            "Tayyorlanmoqda…",
            "Birinchi ochilishda interfeys yangilanadi",
            "Yuklashlar ilova yopiq bo‘lsa ham davom etadi",
            "Havolani Ulashish orqali yuboring — Reel o‘zi taniydi",
        };
        @Override public void run() {
            if (splashStatus != null && !splashDone) {
                splashStatus.setText(tips[i % tips.length]);
                i++;
            }
            splashHandler.postDelayed(this, 3200);
        }
    };
    private String pendingShare = null;
    private String pendingRoute = null;
    private View fullscreenChild = null;
    private WebChromeClient.CustomViewCallback fullscreenCallback = null;
    private volatile boolean checkingUpdate = false;
    private volatile boolean updateDownloading = false;
    private volatile String updateState = "idle";   // idle | downloading | done | error
    private volatile int updatePct = 0;
    private volatile String updateVersion = "";
    private volatile String updateError = "";
    private volatile boolean serverReady = false;
    private volatile boolean notifChannelReady = false;
    // Extracted UI directory; shouldInterceptRequest serves static assets from here
    // so the front-end paints instantly while the Python engine is still booting.
    private volatile File webDir;
    private volatile boolean uiLoaded = false;
    // Static web bytes, cached for the life of the PROCESS (not the Activity):
    // a swipe-close + reopen recreates the Activity but keeps the process, and
    // on eMMC storage re-reading app.js/styles.css from disk every launch is
    // pure latency. Total web payload is ~350 KB. Cleared on re-extract.
    private static final ConcurrentHashMap<String, byte[]> WEB_CACHE = new ConcurrentHashMap<>();
    // ---- cold-start diagnostics (v4.45.2): measure where the launch freeze is.
    // Process.getStartUptimeMillis() is the true process birth; these are elapsed
    // uptime stamps of the first real UI paint and of the server answering /api.
    private volatile long tUiPaint = 0;
    private volatile long tRendered = 0;
    private volatile long tServerReady = 0;
    private volatile long tCreate = 0;
    private volatile boolean bootInfoShown = false;
    // After an update we must drop any Service Worker left by the previous build
    // (a stale worker is the usual reason the app opens frozen/blank). We do it by
    // evaluating an unregister script once, then reloading — WITHOUT wiping
    // localStorage, so theme / repo / Serper key survive the update.
    private volatile boolean needPurgeSW = false;
    private volatile boolean bootWatchArmed = false;
    private volatile boolean bootWatchReloaded = false;
    private MediaSession mediaSession = null;
    private static final int REQ_IG_LOGIN = 71;
    private FrameLayout rootView;
    private int insetTop = 0, insetBottom = 0, insetLeft = 0, insetRight = 0;

    /** Edge-to-edge + capture the true system-bar/cutout insets for the page. */
    private void setupEdgeToEdge() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
        } else {
            getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS);
        }
        if (Build.VERSION.SDK_INT >= 28) {
            getWindow().getAttributes().layoutInDisplayCutoutMode =
                android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
        final View decor = getWindow().getDecorView();
        decor.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override public android.view.WindowInsets onApplyWindowInsets(View v,
                    android.view.WindowInsets insets) {
                if (Build.VERSION.SDK_INT >= 30) {
                    int t = android.view.WindowInsets.Type.systemBars()
                        | android.view.WindowInsets.Type.displayCutout();
                    android.graphics.Insets in = insets.getInsets(t);
                    insetTop = in.top; insetBottom = in.bottom;
                    insetLeft = in.left; insetRight = in.right;
                } else {
                    insetTop = insets.getSystemWindowInsetTop();
                    insetBottom = insets.getSystemWindowInsetBottom();
                    insetLeft = insets.getSystemWindowInsetLeft();
                    insetRight = insets.getSystemWindowInsetRight();
                }
                pushInsets();
                return insets;
            }
        });
        decor.requestApplyInsets();
    }

    /** Inject the measured insets as CSS custom properties (px) into the page. */
    private void pushInsets() {
        if (web == null || !serverReady) return;
        float d = getResources().getDisplayMetrics().density;
        String js = "(function(){var s=document.documentElement.style;"
            + "s.setProperty('--sat'," + Math.round(insetTop / d) + "+'px');"
            + "s.setProperty('--sab'," + Math.round(insetBottom / d) + "+'px');"
            + "s.setProperty('--sal'," + Math.round(insetLeft / d) + "+'px');"
            + "s.setProperty('--sar'," + Math.round(insetRight / d) + "+'px');})();";
        web.evaluateJavascript(js, null);
    }
    private volatile boolean bootFailed = false;
    private String bootError = "";
    private String expectedApkSha256 = "";

    /* PiP: the page reports the playing video's rect; we crop the system
       PiP window to exactly that. */
    private volatile boolean videoPlaying = false;
    private volatile boolean playerOpen = false;   // B4/B6: player sheet is showing
    private static final int REQ_VOICE = 76;
    private String voiceTarget = "home";           // B9: where to drop the transcript
    private volatile float vx = 0, vy = 0, vw = 0, vh = 0;

    /** Lockscreen / media-button controls for the in-app player (framework
        MediaSession, no extra dependency). The page pushes title/playing/
        position via Bridge.mediaState; transport keys come back as JS calls. */
    private void createMediaSession() {
        try {
            mediaSession = new MediaSession(this, "Reel");
            mediaSession.setCallback(new MediaSession.Callback() {
                @Override public void onPlay() { mediaCmd("play"); }
                @Override public void onPause() { mediaCmd("pause"); }
                @Override public void onStop() { mediaCmd("pause"); }
                @Override public void onSeekTo(long pos) { mediaCmd("seek:" + pos); }
            });
            mediaSession.setActive(true);
        } catch (Throwable ignored) {
            mediaSession = null;
        }
    }

    private void mediaCmd(String cmd) {
        if (web != null) web.evaluateJavascript("window.__mediaCmd&&window.__mediaCmd('" + cmd + "')", null);
    }

    private void updateMediaState(String title, boolean playing, long posMs, long durMs) {
        if (mediaSession == null) return;
        try {
            MediaMetadata.Builder mb = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title == null ? "Reel" : title)
                    .putString(MediaMetadata.METADATA_KEY_ALBUM, "Reel");
            if (durMs > 0) mb.putLong(MediaMetadata.METADATA_KEY_DURATION, durMs);
            mediaSession.setMetadata(mb.build());
            int st = playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
            mediaSession.setPlaybackState(new PlaybackState.Builder()
                    .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                            | PlaybackState.ACTION_STOP | PlaybackState.ACTION_SEEK_TO
                            | PlaybackState.ACTION_PLAY_PAUSE)
                    .setState(st, Math.max(0, posMs), playing ? 1.0f : 0.0f)
                    .build());
        } catch (Throwable ignored) {}
    }

    /** Serve a static web asset from the extracted web/ dir (with the
        process-lifetime byte cache), or null to let the request through.
        Shared by the page client and the ServiceWorker client: the latter
        means even a still-registered stale SW cannot serve a mismatched
        cached bundle after an update — its fetches come through here first,
        eliminating the frozen-home window right after an update. */
    private WebResourceResponse serveStaticRequest(WebResourceRequest request) {
        try {
            File dir = webDir;
            if (dir == null || !"GET".equals(request.getMethod())) return null;
            String url = request.getUrl().toString();
            if (!url.startsWith("http://" + LOCAL + "/") && !url.equals("http://" + LOCAL)) return null;
            String path = request.getUrl().getPath();
            if (path == null || path.isEmpty()) path = "/";
            if (path.startsWith("/api/") || path.startsWith("/media/")) return null;
            File f;
            if (path.equals("/") || path.equals("/share") || !path.contains(".")) {
                f = new File(dir, "index.html");
            } else {
                File cand = new File(dir, path.substring(1));
                String canon = cand.getCanonicalPath();
                String root = dir.getCanonicalPath();
                f = canon.startsWith(root + File.separator) ? cand : new File(dir, "index.html");
            }
            if (!f.isFile()) return null;
            String mime = mimeFor(f.getName());
            boolean text = mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json");
            String cacheKey = f.getAbsolutePath();
            byte[] bytes = WEB_CACHE.get(cacheKey);
            if (bytes == null) {
                bytes = readAllFile(f);
                WEB_CACHE.put(cacheKey, bytes);
            }
            WebResourceResponse resp = new WebResourceResponse(mime, text ? "UTF-8" : null, new ByteArrayInputStream(bytes));
            resp.setStatusCodeAndReasonPhrase(200, "OK");
            return resp;
        } catch (Exception e) {
            return null;
        }
    }

    private void installServiceWorkerClient() {
        try {
            android.webkit.ServiceWorkerController.getInstance().setServiceWorkerClient(
                    new android.webkit.ServiceWorkerClient() {
                        @Override
                        public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                            return serveStaticRequest(request);
                        }
                    });
        } catch (Throwable ignored) { /* older WebView providers */ }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        tCreate = SystemClock.uptimeMillis();

        FrameLayout root = new FrameLayout(this);
        rootView = root;
        web = new WebView(this);
        // Paint the shell to the saved theme IMMEDIATELY, before the WebView or
        // boot panel can flash the default black - this is the "black wall at the
        // edges" the user saw (the window/WebView bg showing through insets).
        boolean darkAtBoot = "dark".equals(prefs().getString(KEY_THEME, "light"));
        int bootBg = darkAtBoot ? Color.parseColor("#14161f") : Color.parseColor("#f3f3f6");
        root.setBackgroundColor(bootBg);
        web.setBackgroundColor(bootBg);
        root.addView(web, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        /* Entry is spinner-free by design: the WebView underneath paints the
           UI straight from disk (shouldInterceptRequest) with NO waiting for
           Python/ffmpeg — those boot lazily on the first download action via
           ReelBridge.wake(). So this panel starts GONE (never VISIBLE, and
           there is no ProgressBar in it at all); only showBootFailure()
           shows it, with a plain retry text, if the UI itself fails to load.
           Previously this panel started VISIBLE with a stock spinner and a
           serverReady race could leave it spinning forever on re-entry. */
        bootPanel = new FrameLayout(this);
        bootPanel.setBackgroundColor(bootBg);
        bootPanel.setVisibility(View.GONE);
        bootText = new TextView(this);
        bootText.setGravity(Gravity.CENTER);
        bootText.setTextSize(14f);
        bootText.setLineSpacing(0f, 1.35f);
        FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        blp.gravity = Gravity.CENTER;
        bootPanel.addView(bootText, blp);
        root.addView(bootPanel, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        /* Branded launch overlay — the TOPMOST child, so it covers the
           WebView during the slow first load after an APK update (V8 cache
           rebuild + big bundle parse can freeze taps for several seconds).
           It is a pure native view: it appears instantly and never freezes
           with the WebView. Hidden by hideSplash() on JS appReady/timeout. */
        splashView = new FrameLayout(this);
        splashView.setBackgroundColor(bootBg);
        LinearLayout splashCol = new LinearLayout(this);
        splashCol.setOrientation(LinearLayout.VERTICAL);
        splashCol.setGravity(Gravity.CENTER);
        ImageView splashMark = new ImageView(this);
        int markDp = (int) (104 * getResources().getDisplayMetrics().density);
        LinearLayout.LayoutParams markLp = new LinearLayout.LayoutParams(markDp, markDp);
        markLp.bottomMargin = (int) (22 * getResources().getDisplayMetrics().density);
        splashMark.setLayoutParams(markLp);
        splashMark.setImageResource(darkAtBoot
                ? R.drawable.ic_splash_mark_light : R.drawable.ic_splash_mark_dark);
        splashCol.addView(splashMark);
        TextView splashName = new TextView(this);
        splashName.setText("REEL");
        splashName.setTextSize(30f);
        splashName.setLetterSpacing(0.32f);
        splashName.setTypeface(android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.BOLD));
        splashName.setTextColor(darkAtBoot ? Color.parseColor("#F4F5FA") : Color.parseColor("#12141C"));
        splashCol.addView(splashName);
        TextView splashSub = new TextView(this);
        splashSub.setText("MEDIA YUKLASH MARKAZI");
        splashSub.setTextSize(10.5f);
        splashSub.setLetterSpacing(0.28f);
        splashSub.setTextColor(darkAtBoot ? Color.parseColor("#8B8FA3") : Color.parseColor("#8A8272"));
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = (int) (6 * getResources().getDisplayMetrics().density);
        subLp.bottomMargin = (int) (34 * getResources().getDisplayMetrics().density);
        splashSub.setLayoutParams(subLp);
        splashCol.addView(splashSub);
        ProgressBar splashBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        int barW = (int) (148 * getResources().getDisplayMetrics().density);
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(barW,
                ViewGroup.LayoutParams.WRAP_CONTENT);
        splashBar.setLayoutParams(barLp);
        splashBar.setIndeterminate(true);
        try {
            splashBar.setIndeterminateTintList(ColorStateList.valueOf(Color.parseColor("#6366F1")));
        } catch (Throwable ignored) {}
        splashCol.addView(splashBar);
        splashStatus = new TextView(this);
        splashStatus.setText("Tayyorlanmoqda…");
        splashStatus.setTextSize(13f);
        splashStatus.setGravity(Gravity.CENTER);
        splashStatus.setTextColor(darkAtBoot ? Color.parseColor("#B9BDCC") : Color.parseColor("#6B6355"));
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stLp.topMargin = (int) (16 * getResources().getDisplayMetrics().density);
        splashStatus.setLayoutParams(stLp);
        splashCol.addView(splashStatus);
        FrameLayout.LayoutParams colLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        colLp.gravity = Gravity.CENTER;
        splashView.addView(splashCol, colLp);
        root.addView(splashView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // Modal launch gate: while the WebView main thread is still compiling
        // and doing first layout, taps must NOT reach it and queue up (the
        // user saw every tap fire at once after the freeze). The splash
        // consumes all touch events until hideSplash() fades it out.
        splashView.setClickable(true);
        splashView.setFocusable(true);
        splashView.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, android.view.MotionEvent e) { return true; }
        });
        showSplash();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setTextZoom(100);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        // Flag the on-device build to the web layer via the User-Agent so the page can
        // enable low-power rendering (disable the backdrop-filter blur + blob animation)
        // BEFORE first paint. Those GPU effects can't composite on low-end Androids and
        // are the real cause of the "opens to a blank screen with a spinner".
        try { s.setUserAgentString(s.getUserAgentString() + " ReelApp"); } catch (Throwable ignored) {}

        /* Update self-heal (v4.48.1): on a version change we NO LONGER clear the
           WebView HTTP cache, form data, cookies or call flush() on the main thread —
           those were the post-update freeze and they also wiped the IG session on every
           OTA. serveStaticRequest + ServiceWorkerClient already deliver the fresh bundle
           from disk, so we only flag a fire-and-forget Service Worker unregister (see
           onPageFinished) and never reload. localStorage is preserved. */
        try {
            String prevWebVer = prefs().getString("web_ver", "");
            if (!BuildConfig.VERSION_NAME.equals(prevWebVer)) {
                needPurgeSW = true;   // unregister stale worker on first paint, no reload
                prefs().edit().putString("web_ver", BuildConfig.VERSION_NAME).apply();
            }
        } catch (Throwable ignored) { /* best-effort; never block startup */ }

        web.addJavascriptInterface(new Bridge(), "ReelBridge");
        web.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                saveToPhone(url, userAgent, contentDisposition, mimeType, contentLength);
            }
        });
        installServiceWorkerClient();
        createMediaSession();
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request.getUrl().toString());
            }

            /* Serve the front-end straight from the extracted web/ dir so the UI
               paints within a second of launch, while the Python engine (Chaquopy
               bootstrap + ffmpeg libs) is still warming up in the background. Only
               the local origin's STATIC paths are intercepted; /api and /media are
               left to reach the live server (they fail fast until it is up, and the
               front-end retries). Without an active Service Worker this is what makes
               the first ~10s interactive instead of a frozen boot panel. */
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serveStaticRequest(request);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                /* The server is a thread inside this very process, so a failed
                   load means the engine did not come up РІР‚вЂќ say so, and offer a retry
                   rather than Chrome's dead error page. */
                showBootFailure();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                /* v4.48.1: the post-update Service Worker cleanup is now fire-and-forget
                   and NEVER reloads. serveStaticRequest + ServiceWorkerClient already serve
                   the fresh front-end from disk, so the old "settle + location.reload + 6s
                   watchdog" only produced the 5-6s post-update freeze. We unregister any
                   stale worker and delete its caches in the background; the current page
                   (already the new bundle) keeps running untouched. */
                if (needPurgeSW) {
                    needPurgeSW = false;
                    view.evaluateJavascript(
                        "(function(){try{"
                        + "if('serviceWorker' in navigator){navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){try{r.unregister();}catch(e){}});}).catch(function(){});}"
                        + "if(window.caches){caches.keys().then(function(ks){ks.forEach(function(k){try{caches.delete(k);}catch(e){}});}).catch(function(){});}"
                        + "}catch(e){}})()", null);
                }
                /* Render watchdog: if this load finishes but the page never
                   reports its first paint (markRendered) within 8s, reload
                   once — a hung renderer otherwise freezes the home screen
                   with no recovery short of killing the app. */
                if (!bootWatchArmed) {
                    bootWatchArmed = true;
                    final long renderedAtArm = tRendered;
                    view.postDelayed(new Runnable() {
                        @Override public void run() {
                            if (renderedAtArm == 0 && tRendered == 0 && !bootWatchReloaded && uiLoaded) {
                                bootWatchReloaded = true;
                                view.reload();
                            }
                        }
                    }, 8000);
                }
                // The front-end has painted: drop the failure panel if it is up.
                // UNCONDITIONAL on serverReady — the engine is lazy (cold start)
                // or already warm (KeepAlive), and either way the flag must
                // never keep this panel covering the loaded UI. (The old
                // "!serverReady" gate deadlocked exactly that warm re-entry:
                // ping() flipped serverReady before onPageFinished, so nobody
                // ever hid the panel and its spinner spun forever.)
                if (bootPanel != null && bootPanel.getVisibility() == View.VISIBLE) {
                    bootPanel.setVisibility(View.GONE);
                }
                view.post(new Runnable() {
                    @Override public void run() { pushInsets(); }
                });
            }

            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                /* Renderer died (OOM on a 4 GB phone, GPU crash): the frozen
                   last frame otherwise never recovers. Tear down and restart
                   this activity fresh; the lazy engine re-warms on demand. */
                try { view.destroy(); } catch (Throwable ignored) {}
                if (web == view) web = null;
                try {
                    Intent restart = new Intent(getIntent());
                    restart.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(restart);
                } catch (Throwable ignored) { /* nothing sensible left to do */ }
                finish();
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, WebChromeClient.CustomViewCallback cb) {
                if (fullscreenChild != null) { cb.onCustomViewHidden(); return; }
                ViewGroup vg = (ViewGroup) getWindow().getDecorView();
                fullscreenChild = view;
                fullscreenCallback = cb;
                web.setVisibility(View.GONE);
                vg.addView(view, new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            }

            @Override
            public void onHideCustomView() {
                exitVideoFullscreen();
            }
        });

        setContentView(root);
        // Draw behind the system bars. On Android 15+ the app is edge-to-edge and
        // setStatusBarColor is ignored, so the status/nav strips fall back to the
        // system's own (black) background - that was the "black wall at the edges,
        // bigger above the Settings title". We go edge-to-edge and hand the real
        // inset sizes to the page as CSS vars so content still clears the bars.
        setupEdgeToEdge();
        if (state != null) pendingShare = state.getString("share", null);
        paintBars("dark".equals(prefs().getString(KEY_THEME, "light")));
        handleIntent(getIntent());   // cold start from a home-screen shortcut

        startBoot();
        // A6: don't start a SAF content query during the launch window; defer it
        // past first paint (it already no-ops when no folder is chosen).
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
                new Runnable() { @Override public void run() { scanWatchFolderNow(); } }, 2000);
        // Keep the process + embedded server warm in the background so reopening the
        // app is instant (no ~15 s Chaquopy re-boot). Needs the notification permission
        // on Android 13+; without it the service still runs, just without a visible note.
        try { KeepAliveService.keepAlive(this); } catch (Throwable ignored) {}
    }

    // ---- boot --------------------------------------------------------------

    private void setBoot(final String msg) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                bootText.setText(msg);
                paintBars("dark".equals(prefs().getString(KEY_THEME, "light")));
            }
        });
    }

    private void showSplash() {
        splashShownAt = SystemClock.uptimeMillis();
        splashDone = false;
        splashHandler.removeCallbacks(splashTimeout);
        splashHandler.removeCallbacks(splashTips);
        splashHandler.post(splashTips);
        // Safety net: if the page never reports ready (hung renderer / JS
        // error), do not trap the user behind the splash forever.
        splashHandler.postDelayed(splashTimeout, 15000);
    }

    /** Idempotent branded-splash dismissal with a minimum display time so a
     *  fast load does not flash the overlay, and a short fade for polish. */
    private void hideSplash() {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (splashDone || splashView == null) return;
                splashDone = true;
                splashHandler.removeCallbacks(splashTimeout);
                splashHandler.removeCallbacks(splashTips);
                long elapsed = SystemClock.uptimeMillis() - splashShownAt;
                // Keep the gate up long enough for the heavy first composite
                // and lazy V8 compilation to happen BEHIND it, not after it.
                long wait = Math.max(0, 1700 - elapsed);
                splashHandler.postDelayed(new Runnable() {
                    @Override public void run() {
                        final View v = splashView;
                        if (v == null) return;
                        v.animate().alpha(0f).setDuration(200).withEndAction(new Runnable() {
                            @Override public void run() {
                                v.setVisibility(View.GONE);
                                v.setAlpha(1f);
                            }
                        }).start();
                    }
                }, wait);
            }
        });
    }

    private void startBoot() {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    boot();
                } catch (Throwable t) {
                    bootError = brief(t);
                    bootFailed = true;
                    setBoot("Ilova tezda yuklanmadi\n\n" + bootError);
                }
            }
        }, "reel-boot").start();
    }

    private static String brief(Throwable t) {
        String m = t.getClass().getSimpleName();
        String d = t.getMessage();
        return d == null || d.isEmpty() ? m : m + ": " + d;
    }

    private void boot() throws Exception {
        // A4: keep the boot IO (web sync, tmxlib) off the UI's critical path.
        try { android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND); } catch (Throwable ignored) {}
        File reel = new File(getFilesDir(), "reel");
        File webDir = new File(reel, "web");
        File tmxlib = new File(reel, "tmxlib");
        File ffbin = new File(reel, "ffbin");
        File dlDir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");

        /* 1. UI. Re-extracted whenever the APK version changes, so a shell
              update also refreshes the bundled front-end. */
        String ver = BuildConfig.VERSION_NAME;
        File webStamp = new File(webDir, ".ver");
        if (!slurp(webStamp).equals(ver)) {
            WEB_CACHE.clear();
            setBoot("Interfeys ochilmoqda…");
            // v4.48.1: incremental — copy only files whose size+CRC32 changed,
            // instead of deleteRecursive + rewriting the whole bundle to eMMC.
            try {
                syncWebAssets(webDir);
            } catch (Throwable t) {
                deleteRecursive(webDir);
                try { copyAssets("web", webDir); } catch (Exception ignored) {}
            }
            write(webStamp, ver);
        }

        /* 2. ffmpeg entry points (fast, no unzip). */
        ffbin.mkdirs();
        linkInto(ffbin, "ffmpeg", "libreelffmpeg.so");
        linkInto(ffbin, "ffprobe", "libreelffprobe.so");
        dlDir.mkdirs();

        /* 3. Enable static interception and paint the UI IMMEDIATELY from disk,
              without waiting for Chaquopy/ffmpeg. The front-end is fully navigable
              during the engine boot; only engine-backed actions wait (and the
              front-end retries /api until the server is up). */
        this.webDir = webDir;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (pendingShare != null) {
                    String u = pendingShare;
                    pendingShare = null;
                    routeShare(u);
                } else if (pendingRoute != null) {
                    String r = pendingRoute;
                    pendingRoute = null;
                    web.loadUrl("http://" + LOCAL + r);
                } else {
                    web.loadUrl("http://" + LOCAL + "/");
                }
                uiLoaded = true;
            }
        });

        /* If a previous wake() (kept warm by KeepAliveService) already brought the
           server up, reuse it instantly — flip the flag WITHOUT booting anything.
           On a true cold start this ping fails in a few ms and the engine stays
           asleep until the first user action. */
        if (ping()) {
            tServerReady = SystemClock.uptimeMillis();
            serverReady = true;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    if (bootPanel != null) bootPanel.setVisibility(View.GONE);
                }
            });
        }

        /* The engine is NOT started on the cold-launch path at all. It boots
           ONLY on demand — the first time the user pastes a link / taps analyze
           / searches / opens a tab (via ReelBridge.wake()). Nothing Python- or
           ffmpeg-related runs while the UI paints, so launch is as fast as the
           WebView itself (no Chaquopy/ffmpeg competing with the first frame). */
    }

    private volatile boolean engineBooting = false;

    /** Single-flight engine start: safe to call from wake() and the fallback. */
    private void startEngine() {
        synchronized (this) {
            if (engineBooting || serverReady) return;
            engineBooting = true;
        }
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    engineBoot();
                } catch (Throwable t) {
                    bootError = brief(t);
                    bootFailed = true;
                    setBoot("Dvigatel yonmadi\n\n" + bootError);
                }
            }
        }, "reel-engine").start();
    }

    private void engineBoot() throws Exception {
        File reel = new File(getFilesDir(), "reel");
        File tmxlib = new File(reel, "tmxlib");
        File dlDir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
        File webDir = this.webDir;

        /* 3b. If the process was kept alive (persistent KeepAliveService) the server
              is already running — reuse it and skip the whole ~15 s boot. */
        if (ping()) {
            tServerReady = SystemClock.uptimeMillis();
            serverReady = true;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    if (bootPanel != null) bootPanel.setVisibility(View.GONE);
                }
            });
            return;
        }

        /* 4. The engine FIRST — Chaquopy + the HTTP server — so /api answers in
              ~10-15 s. The heavy ffmpeg library unpack (step 6) happens AFTER the
              server is already up and serving, so the first action no longer waits
              behind a ~30 s unzip. ffmpeg-dependent downloads that start before the
              unpack finishes simply fall back to no-merge formats (server.py already
              handles "ffmpeg not available"). */
        setBoot("Dvigatel ishga tushmoqda…");
        if (!Python.isStarted()) {
            // Chaquopy 17 takes a Platform, not a config object; the lib/cache
            // dirs it uses are the ones the plugin packed into this APK.
            Python.start(new AndroidPlatform(getApplication()));
        }
        final String files = getFilesDir().getAbsolutePath();
        final String nlib = getApplicationInfo().nativeLibraryDir;
        final String webPath = webDir.getAbsolutePath();
        final String dlPath = dlDir.getAbsolutePath();
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String igFile = prefs().getString("ig_profile_file", "cookies.txt");
                    Python.getInstance()
                          .getModule("mobile_entry")
                          .callAttr("start", files, nlib, dlPath, webPath, PORT, igFile);
                } catch (Throwable t) {
                    bootError = brief(t);
                    bootFailed = true;
                    setBoot("Dvigatel yonmadi\n\n" + bootError);
                }
            }
        }, "reel-server").start();

        /* 5. Wait for /api/init to flip serverReady (fast — nothing heavy blocks it). */
        boolean up = false;
        for (int i = 0; i < 120; i++) {
            if (ping()) { tServerReady = SystemClock.uptimeMillis(); serverReady = true; up = true; break; }
            if (bootFailed) return;
            Thread.sleep(500);
        }
        if (!up) {
            bootFailed = true;
            setBoot("Dvigatel javob bermayapti.\n\n" +
                (bootError.isEmpty() ? "Ilova xavfsiz rejimda qayta ochib ko'ring." : bootError));
            return;
        }
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (bootPanel != null) bootPanel.setVisibility(View.GONE);
            }
        });

        /* 5b. Pre-warm the yt-dlp import in the background (lowest priority):
               the FIRST probe/download otherwise pays the full yt-dlp/engine
               import on the critical path. Python's import lock serializes
               this with any concurrent first request, so it can only help. */
        new Thread(new Runnable() {
            @Override public void run() {
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                try {
                    Python.getInstance().getModule("mobile_entry").callAttr("warm");
                } catch (Throwable ignored) { /* warm-up is best-effort */ }
            }
        }, "reel-warm").start();

        /* 6. Termux libraries (ffmpeg's ~91 deps, 46 MB) — unpacked now, AFTER the
              server is already answering, so it never delays the first screen or /api.
              Runs on its own background thread; guarded by a version stamp AND a
              completeness check so a truncated/interrupted unzip (ffmpeg would then
              fail to link libz.so.1) is detected and re-run instead of silently
              stamped complete. */
        new Thread(new Runnable() {
            @Override public void run() {
                // Background priority: decompression must not steal cores from the
                // WebView renderer/UI on a 4-core-class phone (A05s).
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                extractTmxlib(tmxlib, false);
            }
        }, "reel-tmxlib").start();
    }

    /** Unpack the Termux shared libraries ffmpeg links against, if needed.
     *  v4.48.1: the stamp is now the tmxlib.zip CONTENT signature (size+CRC32), not
     *  the app version — so an OTA that does not change the ffmpeg libs skips the
     *  unzip entirely (the old version-name stamp forced a full re-unzip of ~40 MB
     *  on every update, a major post-update IO cost). When the zip DID change we do
     *  a single attempt; a partial read is left for the next launch (sentinel check)
     *  rather than a second full delete+unzip. Atomic dir-swap was deliberately NOT
     *  used: renaming the lib dir while ffmpeg may hold it is an unrecoverable risk. */
    private boolean extractTmxlib(File tmxlib, boolean force) {
        try {
            File stamp = new File(tmxlib, ".done");
            String sig = assetSig("tmxlib.zip");
            if (!force && sig.equals(slurp(stamp)) && tmxlibComplete(tmxlib)) {
                return true;
            }
            deleteRecursive(tmxlib);
            tmxlib.mkdirs();
            unzipAsset("tmxlib.zip", tmxlib);
            boolean ok = tmxlibComplete(tmxlib);
            if (ok) write(stamp, sig);
            else bootError = "tmxlib: kutubxona to'liq ochilmadi (keyingi ochilishda qayta uriladi)";
            return ok;
        } catch (Exception e) {
            bootError = "tmxlib: " + brief(e);
            return false;
        }
    }

    /** size + CRC32 of an APK asset, as a stable signature ("" on failure). */
    private String assetSig(String assetName) {
        try {
            java.util.zip.CRC32 crc = new java.util.zip.CRC32();
            long size = 0;
            InputStream in = getAssets().open(assetName);
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) { crc.update(buf, 0, n); size += n; }
            in.close();
            return size + ":" + crc.getValue();
        } catch (Throwable t) {
            return "";
        }
    }


    /** Sentinel libs spanning the archive (early, middle, last) so a truncated
        unzip is caught even though libz.so.1 is near the end of the entries. */
    private static boolean tmxlibComplete(File dir) {
        return new File(dir, "libavcodec.so.63").isFile()
            && new File(dir, "libssl.so.3").isFile()
            && new File(dir, "libz.so.1").isFile();
    }

    private boolean ping() {
        try {
            HttpURLConnection c = (HttpURLConnection)
                new URL("http://" + LOCAL + "/api/init").openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(1500);
            boolean ok = c.getResponseCode() == 200;
            c.disconnect();
            return ok;
        } catch (Exception e) {
            return false;
        }
    }

    private void showBootFailure() {
        hideSplash();
        runOnUiThread(new Runnable() {
            @Override public void run() {
                bootPanel.setVisibility(View.VISIBLE);
                bootText.setText("Ilova yonmadi\n\n" +
                    (bootError.isEmpty() ? "Server javob bermayapti." : bootError) +
                    "\n\nQayta urinish uchun bosing");
                bootPanel.setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View v) {
                        bootPanel.setClickable(false);
                        bootFailed = false;
                        bootError = "";
                        bootPanel.setVisibility(View.GONE);
                        startBoot();
                    }
                });
            }
        });
    }

    // ---- filesystem helpers ------------------------------------------------

    private static String mimeFor(String name) {
        int dot = name.lastIndexOf('.');
        String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase() : "";
        if (ext.equals("js") || ext.equals("mjs")) return "application/javascript";
        if (ext.equals("webmanifest") || ext.equals("json")) return "application/manifest+json";
        if (ext.equals("svg")) return "image/svg+xml";
        String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return m != null ? m : "application/octet-stream";
    }

    private static byte[] readAllFile(File f) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.min(f.length(), 1 << 20));
        InputStream in = new FileInputStream(f);
        try {
            pump(in, out);
        } finally {
            in.close();
        }
        return out.toByteArray();
    }

    private static String slurp(File f) {
        try {
            byte[] b = new byte[(int) f.length()];
            InputStream in = new java.io.FileInputStream(f);
            int n = in.read(b);
            in.close();
            return n > 0 ? new String(b, 0, n, "UTF-8") : "";
        } catch (Exception e) {
            return "";
        }
    }

    private static void write(File f, String text) {
        try {
            OutputStream o = new FileOutputStream(f);
            o.write(text.getBytes("UTF-8"));
            o.close();
        } catch (Exception ignored) {
            /* a stamp file that cannot be written only costs a re-extract */
        }
    }

    private static void deleteRecursive(File f) {
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteRecursive(k);
        }
        f.delete();
    }

    private void copyAssets(String path, File out) throws Exception {
        String[] kids = getAssets().list(path);
        if (kids == null || kids.length == 0) return;
        if (!out.exists() && !out.mkdirs()) throw new Exception("papka yaratilmadi: " + out);
        for (String name : kids) {
            String child = path.isEmpty() ? name : path + "/" + name;
            String[] grand = getAssets().list(child);
            if (grand != null && grand.length > 0) {
                copyAssets(child, new File(out, name));
            } else {
                InputStream in = getAssets().open(child);
                OutputStream os = new FileOutputStream(new File(out, name));
                pump(in, os);
                os.close();
                in.close();
            }
        }
    }

    /** v4.48.1: copy the bundled web assets only where size+CRC32 changed, tracked
     *  in a .webmanifest under webDir. Avoids rewriting the whole front-end on every
     *  OTA update (the old deleteRecursive + full copy was post-update IO churn). */
    private void syncWebAssets(File webDir) throws Exception {
        File manifest = new File(webDir, ".webmanifest");
        java.util.HashMap<String, String> prev = new java.util.HashMap<>();
        try {
            for (String ln : slurp(manifest).split("\n")) {
                int i = ln.indexOf('|');
                if (i > 0) prev.put(ln.substring(0, i), ln.substring(i + 1));
            }
        } catch (Throwable ignored) {}
        java.util.HashMap<String, String> cur = new java.util.HashMap<>();
        if (!webDir.exists() && !webDir.mkdirs()) throw new Exception("webDir");
        walkWebAsset("web", "", webDir, prev, cur);
        StringBuilder sb = new StringBuilder();
        for (java.util.Map.Entry<String, String> e : cur.entrySet())
            sb.append(e.getKey()).append('|').append(e.getValue()).append('\n');
        write(manifest, sb.toString());
    }

    private void walkWebAsset(String path, String rel, File outDir,
                              java.util.Map<String, String> prev,
                              java.util.Map<String, String> cur) throws Exception {
        String[] kids = getAssets().list(path);
        if (kids == null || kids.length == 0) return;
        if (!outDir.exists() && !outDir.mkdirs()) throw new Exception("outDir");
        for (String name : kids) {
            String assetPath = path + "/" + name;
            String relPath = rel.isEmpty() ? name : rel + "/" + name;
            String[] grand = getAssets().list(assetPath);
            if (grand != null && grand.length > 0) {
                walkWebAsset(assetPath, relPath, new File(outDir, name), prev, cur);
            } else {
                java.util.zip.CRC32 crc = new java.util.zip.CRC32();
                long size = 0;
                InputStream in = getAssets().open(assetPath);
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) { crc.update(buf, 0, n); size += n; }
                in.close();
                String sig = size + ":" + crc.getValue();
                cur.put(relPath, sig);
                File dst = new File(outDir, name);
                if (sig.equals(prev.get(relPath)) && dst.exists()) continue; // unchanged
                InputStream in2 = getAssets().open(assetPath);
                OutputStream os = new FileOutputStream(dst);
                pump(in2, os);
                os.close();
                in2.close();
            }
        }
    }


    private void unzipAsset(String assetName, File dir) throws Exception {
        InputStream raw = getAssets().open(assetName);
        ZipInputStream zin = new ZipInputStream(raw);
        ZipEntry e;
        while ((e = zin.getNextEntry()) != null) {
            if (e.isDirectory()) continue;
            File target = new File(dir, e.getName());
            /* zip-slip guard: an entry name must stay inside dir */
            if (!target.getCanonicalPath().startsWith(dir.getCanonicalPath() + File.separator)) {
                zin.closeEntry();
                continue;
            }
            target.getParentFile().mkdirs();
            OutputStream os = new FileOutputStream(target);
            pump(zin, os);
            os.close();
            zin.closeEntry();
        }
        zin.close();
    }

    private static void pump(InputStream in, OutputStream out) throws Exception {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }

    /**
     * ffbin/<name> -> nativeLibraryDir/<libName>. A symlink is what lets yt-dlp
     * find an executable that Android only allows us to run from that one folder.
     * Falls back to a byte copy on the rare ROM where symlink() is refused.
     */
    private void linkInto(File dir, String name, String libName) {
        File real = new File(getApplicationInfo().nativeLibraryDir, libName);
        if (!real.isFile()) return;
        File link = new File(dir, name);
        // Always (re)point the link at the CURRENT nativeLibraryDir. On an in-place
        // update the app's /data/app/~~<hash>/lib dir changes, so a symlink made by
        // a previous install dangles and ffmpeg_bin() falls back to bare "ffmpeg".
        if (link.exists() && !isStale(link, real)) return;
        link.delete();
        try {
            android.system.Os.symlink(real.getAbsolutePath(), link.getAbsolutePath());
            return;
        } catch (Throwable ignored) {
            /* fall through */
        }
        try {
            InputStream in = new java.io.FileInputStream(real);
            OutputStream os = new FileOutputStream(link);
            pump(in, os);
            os.close();
            in.close();
            link.setExecutable(true, false);
        } catch (Exception ignored) {
            /* no ffmpeg: downloads still work for single-file formats */
        }
    }

    /** True if the symlink does not resolve to the current real file (dangling). */
    private boolean isStale(File link, File real) {
        try {
            return !link.getCanonicalPath().equals(real.getCanonicalPath());
        } catch (Exception e) {
            return true;
        }
    }

    // ---- lifecycle ---------------------------------------------------------

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString("share", pendingShare);
        web.saveState(out);
    }

    @Override
    protected void onRestoreInstanceState(Bundle saved) {
        super.onRestoreInstanceState(saved);
        /* Deliberately NOT web.restoreState(saved): boot() always loads the
           UI fresh, and restoring would reload the old 127.0.0.1 URL before
           webDir interception is ready on a cold start — a main-frame error
           on re-entry after the app was swiped away. */
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    @Override
    public void onBackPressed() {
        if (fullscreenChild != null) { exitVideoFullscreen(); return; }
        // B6: back while a video is playing in the player sheet -> PiP (shell tier),
        // so the user drops to the library and the video keeps playing small.
        if (playerOpen && videoPlaying && autoPipEnabled()
                && android.os.Build.VERSION.SDK_INT >= 26) {
            if (web != null) web.evaluateJavascript("window.__playerToPip&&window.__playerToPip()", null);
            tryEnterPip();
            return;
        }
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    private boolean autoPipEnabled() {
        return "1".equals(prefs().getString("pip_back", "1"));
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        // B4: while the player is open, remap hardware volume keys to ±5s seek.
        if (playerOpen && videoPlaying
                && (keyCode == KeyEvent.KEYCODE_VOLUME_UP || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN)) {
            int d = keyCode == KeyEvent.KEYCODE_VOLUME_UP ? 5 : -5;
            if (web != null) web.evaluateJavascript(
                "window.__volKey&&window.__volKey(" + d + ")", null);
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onPause() {
        super.onPause();
        updatePoll.removeCallbacks(updatePollTick);
        if (!inPictureInPicture()) web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        // Per-launch diagnostic baseline: KeepAlive keeps the process alive across
        // "relaunches", so reset the paint stamps here (not in onCreate) to measure
        // THIS entry rather than the original process birth.
        tCreate = SystemClock.uptimeMillis();
        tUiPaint = 0; tRendered = 0; bootInfoShown = false;
        checkForShellUpdate();
        updatePoll.removeCallbacks(updatePollTick);
        updatePoll.postDelayed(updatePollTick, 60000);
    }

    /** Copy gallery picks (request 73) into the downloads dir on a worker thread. */
    private void handleImportResult(int res, Intent data) {
        if (res != RESULT_OK || data == null) return;
        final java.util.List<Uri> uris = new java.util.ArrayList<>();
        if (data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                uris.add(data.getClipData().getItemAt(i).getUri());
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        if (uris.isEmpty()) return;
        new Thread(new Runnable() {
            @Override public void run() {
                File dir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
                dir.mkdirs();
                int ok = 0;
                for (Uri uri : uris) {
                    try {
                        try {
                            getContentResolver().takePersistableUriPermission(
                                    uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        } catch (Throwable ignored) {}
                        String name = queryDisplayName(uri);
                        if (name == null || name.isEmpty()) name = "import_" + System.currentTimeMillis();
                        name = name.replace("/", "_").replace("\\", "_").replace("..", "").trim();
                        if (name.isEmpty()) name = "import_" + System.currentTimeMillis();
                        File dest = new File(dir, name);
                        int n = 0;
                        while (dest.exists()) {
                            n++;
                            dest = new File(dir, n + "_" + name);
                        }
                        InputStream in = getContentResolver().openInputStream(uri);
                        if (in == null) continue;
                        OutputStream out = new FileOutputStream(dest);
                        pump(in, out);
                        out.close();
                        in.close();
                        ok++;
                    } catch (Exception ignored) {}
                }
                final int done = ok;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (web != null) {
                            web.evaluateJavascript(
                                    "window.__onImported&&window.__onImported(" + done + ")", null);
                        }
                    }
                });
            }
        }, "reel-import").start();
    }

    /** Story-grab result (request 74): hand sniffed CDN URLs to the embedded
        server importer and report the count back to the page. */
    private void handleStoryGrabResult(int res) {
        if (res != RESULT_OK) {
            if (web != null) web.evaluateJavascript("window.__onStoryImported&&window.__onStoryImported(0)", null);
            return;
        }
        new Thread(new Runnable() {
            @Override public void run() {
                int count = 0;
                try {
                    File f = new File(new File(getFilesDir(), "reel"), "story_urls.json");
                    if (f.isFile()) {
                        byte[] buf = new byte[(int) f.length()];
                        InputStream in = new FileInputStream(f);
                        int n = in.read(buf);
                        in.close();
                        org.json.JSONArray arr = new org.json.JSONArray(
                                new String(buf, 0, Math.max(0, n), "UTF-8"));
                        org.json.JSONArray payload = new org.json.JSONArray();
                        for (int i = 0; i < arr.length(); i++) payload.put(arr.optString(i, ""));
                        HttpURLConnection c = (HttpURLConnection)
                                new URL("http://" + LOCAL + "/api/igimport").openConnection();
                        c.setRequestMethod("POST");
                        c.setDoOutput(true);
                        c.setConnectTimeout(5000);
                        c.setReadTimeout(120000);
                        OutputStream os = c.getOutputStream();
                        os.write(new JSONObject().put("urls", payload).toString().getBytes("UTF-8"));
                        os.close();
                        if (c.getResponseCode() == 200) {
                            ByteArrayOutputStream respBuf = new ByteArrayOutputStream();
                            InputStream rin = c.getInputStream();
                            pump(rin, respBuf);
                            rin.close();
                            count = new JSONObject(respBuf.toString("UTF-8")).optInt("count", 0);
                        }
                        c.disconnect();
                    }
                } catch (Exception ignored) {}
                final int doneCount = count;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (web != null) {
                            web.evaluateJavascript(
                                    "window.__onStoryImported&&window.__onStoryImported(" + doneCount + ")", null);
                        }
                    }
                });
            }
        }, "reel-story-grab").start();
    }

    /** Watch-folder pick (SAF tree, request 75): persist the grant, then scan. */
    private void handleWatchFolderPick(int res, Intent data) {
        if (res != RESULT_OK || data == null || data.getData() == null) return;
        Uri tree = data.getData();
        try {
            getContentResolver().takePersistableUriPermission(tree,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Throwable ignored) {}
        prefs().edit().putString("watch_tree", tree.toString()).apply();
        String name = "";
        try {
            Uri doc = DocumentsContract.buildDocumentUriUsingTree(
                    tree, DocumentsContract.getTreeDocumentId(tree));
            try (android.database.Cursor c = getContentResolver().query(doc, null, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    int idx = c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                    if (idx >= 0) name = c.getString(idx);
                }
            }
        } catch (Throwable ignored) {}
        prefs().edit().putString("watch_name", name == null ? "" : name).apply();
        scanWatchFolderNow();
    }

    /** Import not-yet-imported media from the watched SAF folder (boot + pick).
        Deduped by document id in prefs; capped per scan. */
    private void scanWatchFolderNow() {
        final String treeStr = prefs().getString("watch_tree", "");
        if (treeStr == null || treeStr.isEmpty()) return;
        new Thread(new Runnable() {
            @Override public void run() {
                int copied = 0;
                try {
                    Uri tree = Uri.parse(treeStr);
                    String docId = DocumentsContract.getTreeDocumentId(tree);
                    Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
                    java.util.Set<String> done = new java.util.LinkedHashSet<>(
                            prefs().getStringSet("watch_imported", new java.util.HashSet<String>()));
                    File dir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
                    dir.mkdirs();
                    String[] proj = {DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                            DocumentsContract.Document.COLUMN_MIME_TYPE,
                            DocumentsContract.Document.COLUMN_SIZE};
                    try (android.database.Cursor c = getContentResolver().query(children, proj, null, null, null)) {
                        if (c == null) return;
                        while (c.moveToNext() && copied < 100) {
                            String id = c.getString(0);
                            String name = c.getString(1);
                            String mime = c.getString(2) == null ? "" : c.getString(2);
                            long size = c.getLong(3);
                            if (id == null || done.contains(id)) continue;
                            if (!(mime.startsWith("video/") || mime.startsWith("image/")
                                    || mime.startsWith("audio/"))) continue;
                            if (size > 1024L * 1024 * 1024) continue;
                            if (name == null || name.isEmpty()) continue;
                            Uri doc = DocumentsContract.buildDocumentUriUsingTree(tree, id);
                            File dest = new File(dir, uniqueDownloadName(name));
                            InputStream in = getContentResolver().openInputStream(doc);
                            if (in == null) continue;
                            OutputStream out = new FileOutputStream(dest);
                            pump(in, out);
                            out.close();
                            in.close();
                            done.add(id);
                            copied++;
                        }
                    }
                    while (done.size() > 500) {
                        done.remove(done.iterator().next());
                    }
                    prefs().edit().putStringSet("watch_imported", done).apply();
                } catch (Throwable ignored) {}
                if (copied > 0) {
                    final int n = copied;
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            if (web != null) {
                                web.evaluateJavascript(
                                        "window.__onImported&&window.__onImported(" + n + ")", null);
                            }
                        }
                    });
                }
            }
        }, "reel-watch").start();
    }

    private String lanIpAddress() {
        try {
            java.net.DatagramSocket s = new java.net.DatagramSocket();
            s.connect(java.net.InetAddress.getByName("8.8.8.8"), 80);
            String ip = s.getLocalAddress().getHostAddress();
            s.close();
            if (ip != null && !ip.isEmpty()) return ip;
        } catch (Throwable ignored) {}
        try {
            java.util.Enumeration<java.net.NetworkInterface> ifs =
                    java.net.NetworkInterface.getNetworkInterfaces();
            while (ifs != null && ifs.hasMoreElements()) {
                java.net.NetworkInterface ni = ifs.nextElement();
                java.util.Enumeration<java.net.InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    java.net.InetAddress a = addrs.nextElement();
                    if (!a.isLoopbackAddress() && a instanceof java.net.Inet4Address) {
                        return a.getHostAddress();
                    }
                }
            }
        } catch (Throwable ignored) {}
        return "127.0.0.1";
    }

    private String queryDisplayName(Uri uri) {
        try (android.database.Cursor c = getContentResolver().query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) return c.getString(idx);
            }
        } catch (Throwable ignored) {}
        return null;
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == 73) { handleImportResult(res, data); return; }
        if (req == 74) { handleStoryGrabResult(res); return; }
        if (req == 75) { handleWatchFolderPick(res, data); return; }
        if (req == REQ_VOICE) { handleVoiceResult(res, data); return; }
        if (req != REQ_IG_LOGIN) return;
        boolean ok = res == RESULT_OK && data != null && data.getBooleanExtra("loggedIn", false);
        // Tell the web UI the instant the login window closes (it also re-polls
        // /api/auth on visibility change, so this is just the fast path).
        if (web != null) {
            web.evaluateJavascript("window.reelIgAuth&&window.reelIgAuth(" + ok + ")", null);
        }
    }

    // B9: speech recognizer result -> JS __voiceResult(text, target).
    private void handleVoiceResult(int res, Intent data) {
        String text = "";
        if (res == RESULT_OK && data != null) {
            java.util.ArrayList<String> list =
                    data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (list != null && !list.isEmpty()) text = list.get(0);
        }
        if (web == null) return;
        if (text == null || text.isEmpty()) {
            web.evaluateJavascript("window.__voiceError&&window.__voiceError()", null);
            return;
        }
        String esc = text.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ");
        String tgt = ("lib".equals(voiceTarget) ? "lib" : "home");
        web.evaluateJavascript(
            "window.__voiceResult&&window.__voiceResult('" + esc + "','" + tgt + "')", null);
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (videoPlaying) tryEnterPip();
    }

    private boolean inPictureInPicture() {
        return Build.VERSION.SDK_INT >= 26 && isInPictureInPictureMode();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode);
        web.evaluateJavascript(
            "window.reelPipMode&&window.reelPipMode(" + isInPictureInPictureMode + ")", null);
        if (!isInPictureInPictureMode) checkForShellUpdate();
    }

    @Override
    protected void onDestroy() {
        /* The server thread dies with the process; nothing to unbind. Detach the
           bridge and any fullscreen video so the WebView (and its inner Bridge
           holding this Activity) cannot outlive the activity. */
        try { splashHandler.removeCallbacksAndMessages(null); } catch (Throwable ignored) {}
        try { if (mediaSession != null) mediaSession.release(); } catch (Throwable ignored) {}
        mediaSession = null;
        if (web != null) {
            try {
                exitVideoFullscreen();
                web.stopLoading();
                web.removeJavascriptInterface("ReelBridge");
                web.setWebViewClient(null);
                web.setWebChromeClient(null);
                web.destroy();
            } catch (Exception ignored) { }
            web = null;
        }
        super.onDestroy();
    }

    private void exitVideoFullscreen() {
        if (fullscreenChild == null) return;
        ViewGroup parent = (ViewGroup) fullscreenChild.getParent();
        if (parent != null) parent.removeView(fullscreenChild);
        fullscreenChild = null;
        web.setVisibility(View.VISIBLE);
        if (fullscreenCallback != null) {
            WebChromeClient.CustomViewCallback cb = fullscreenCallback;
            fullscreenCallback = null;
            cb.onCustomViewHidden();
        }
    }

    private void tryEnterPip() {
        if (Build.VERSION.SDK_INT < 26 || !videoPlaying || vw < 16 || vh < 16) return;
        try {
            int[] loc = new int[2];
            web.getLocationInWindow(loc);
            float d = getResources().getDisplayMetrics().density;
            RectF hint = new RectF(
                loc[0] + vx * d, loc[1] + vy * d,
                loc[0] + (vx + vw) * d, loc[1] + (vy + vh) * d);
            double ar = hint.width() / hint.height();
            if (ar < 0.414) ar = 0.414;
            if (ar > 2.39) ar = 2.39;
            PictureInPictureParams params = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational((int) Math.round(ar * 1000), 1000))
                .setSourceRectHint(new Rect(
                    Math.round(hint.left), Math.round(hint.top),
                    Math.round(hint.right), Math.round(hint.bottom)))
                .build();
            enterPictureInPictureMode(params);
        } catch (Exception ignored) {
            /* OEM without PiP РІР‚вЂќ the app behaves as before */
        }
    }

    // ---- share sheet -------------------------------------------------------

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        // Home-screen shortcuts: reel://new and reel://library -> deep-link into the UI.
        if (Intent.ACTION_VIEW.equals(action)) {
            Uri data = intent.getData();
            if (data != null && "reel".equals(data.getScheme())) {
                String host = data.getHost() == null ? "" : data.getHost();
                String route = "/?tab=" + host;
                if (serverReady) web.loadUrl("http://" + LOCAL + route);
                else { pendingRoute = route; }
                intent.setAction(null);
                return;
            }
            // Open-with files (system chooser -> Reel): import + preview.
            if (data != null && ("content".equals(data.getScheme()) || "file".equals(data.getScheme()))) {
                java.util.List<Uri> one = new java.util.ArrayList<>();
                one.add(data);
                importSharedUris(one, intent.getType());
                intent.setAction(null);
                return;
            }
        }
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            String type = intent.getType() == null ? "" : intent.getType();
            java.util.List<Uri> streams = sharedStreamUris(intent);
            if (!streams.isEmpty() && (type.startsWith("video/") || type.startsWith("image/")
                    || type.startsWith("audio/")
                    || Intent.ACTION_SEND_MULTIPLE.equals(action))) {
                importSharedUris(streams, type);
                intent.setAction(null);
                return;
            }
            if ("text/plain".equals(type)) {
                if (!streams.isEmpty()) {
                    // Shared .txt/.m3u file: pull every link inside into the batch.
                    importTextStreamForLinks(streams.get(0));
                    intent.setAction(null);
                    return;
                }
                String text = intent.getStringExtra(Intent.EXTRA_TEXT);
                java.util.List<String> urls = allUrls(text);
                if (urls.size() > 1) {
                    queueBatchUrls(urls);
                    intent.setAction(null);
                    return;
                }
                String link = urls.isEmpty() ? null : urls.get(0);
                if (link == null) {
                    toast("Bu ulanishda havola yo‘q");
                    return;
                }
                if (!serverReady) {
                    pendingShare = link;      // boot() picks it up once the engine is up
                    return;
                }
                routeShare(link);
                intent.setAction(null);
                return;
            }
            if (!streams.isEmpty()) {
                importSharedUris(streams, type);
                intent.setAction(null);
            }
        }
    }

    private java.util.List<String> allUrls(String text) {
        java.util.List<String> out = new java.util.ArrayList<>();
        if (text == null) return out;
        java.util.regex.Matcher m = URL_IN_TEXT.matcher(text);
        while (m.find()) {
            String u = m.group();
            if (!out.contains(u)) out.add(u);
        }
        return out;
    }

    private java.util.List<Uri> sharedStreamUris(Intent intent) {
        java.util.List<Uri> out = new java.util.ArrayList<>();
        try {
            if (intent.getClipData() != null) {
                for (int i = 0; i < intent.getClipData().getItemCount(); i++) {
                    Uri u = intent.getClipData().getItemAt(i).getUri();
                    if (u != null) out.add(u);
                }
            }
        } catch (Throwable ignored) {}
        if (out.isEmpty()) {
            try {
                Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (u != null) out.add(u);
            } catch (Throwable ignored) {}
        }
        return out;
    }

    private void queueBatchUrls(java.util.List<String> urls) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < Math.min(urls.size(), 8); i++) {
            if (i > 0) sb.append("\n");
            sb.append(urls.get(i));
        }
        pendingRoute = "/?batch=" + Uri.encode(sb.toString());
        maybeNavigatePendingRoute();
    }

    private void importTextStreamForLinks(final Uri uri) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    InputStream in = getContentResolver().openInputStream(uri);
                    if (in == null) return;
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    byte[] chunk = new byte[8192];
                    int total = 0;
                    int n;
                    while ((n = in.read(chunk)) > 0 && total < 1024 * 1024) {
                        buf.write(chunk, 0, n);
                        total += n;
                    }
                    in.close();
                    final java.util.List<String> urls = allUrls(buf.toString("UTF-8"));
                    if (!urls.isEmpty()) {
                        runOnUiThread(new Runnable() {
                            @Override public void run() { queueBatchUrls(urls); }
                        });
                    }
                } catch (Exception ignored) {}
            }
        }, "reel-share-text").start();
    }

    private String uniqueDownloadName(String name) {
        File dir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
        String clean = name == null ? "" : name.replace("/", "_").replace("\\", "_").replace("..", "").trim();
        if (clean.isEmpty()) clean = "import_" + System.currentTimeMillis();
        File f = new File(dir, clean);
        int n = 0;
        while (f.exists()) {
            n++;
            f = new File(dir, n + "_" + clean);
        }
        return f.getName();
    }

    private String routeForImported(String name, String mime) {
        String lower = name.toLowerCase();
        if (mime != null && mime.startsWith("image/")) return "/?img=" + Uri.encode(name);
        if ((mime != null && mime.startsWith("text/"))
                || lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".log")) {
            return "/?text=" + Uri.encode(name);
        }
        return "/?play=" + Uri.encode(name);
    }

    private void importSharedUris(final java.util.List<Uri> uris, final String mimeHint) {
        if (uris == null || uris.isEmpty()) return;
        final Uri first = uris.get(0);
        String disp = queryDisplayName(first);
        if (disp == null || disp.isEmpty()) disp = "import_" + System.currentTimeMillis();
        final String firstName = uniqueDownloadName(disp);
        final String mime = (mimeHint != null && !mimeHint.isEmpty())
                ? mimeHint : getContentResolver().getType(first);
        pendingRoute = routeForImported(firstName, mime);
        new Thread(new Runnable() {
            @Override public void run() {
                File dir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
                dir.mkdirs();
                boolean isFirst = true;
                for (Uri u : uris) {
                    try {
                        String dn = isFirst ? firstName : uniqueDownloadName(queryDisplayName(u));
                        File dest = new File(dir, dn);
                        InputStream in = getContentResolver().openInputStream(u);
                        if (in == null) continue;
                        OutputStream out = new FileOutputStream(dest);
                        pump(in, out);
                        out.close();
                        in.close();
                    } catch (Exception ignored) {}
                    isFirst = false;
                }
                runOnUiThread(new Runnable() {
                    @Override public void run() { maybeNavigatePendingRoute(); }
                });
            }
        }, "reel-share-import").start();
    }

    private void maybeNavigatePendingRoute() {
        if (pendingRoute == null || web == null || !uiLoaded) return;
        String r = pendingRoute;
        pendingRoute = null;
        web.loadUrl("http://" + LOCAL + r);
    }

    /** Share entry point: a floating mini-card over the source app when we may
     *  draw overlays; otherwise fall back to the in-app share sheet. */
    private void routeShare(String link) {
        // Mini-window is ON by default; the switch in Settings can turn it off.
        boolean miniOn = "1".equals(prefs().getString(KEY_MINI, "1"));
        boolean canOverlay = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(this);
        if (miniOn && canOverlay) {
            // Keep the process alive first (foreground service), then the card.
            try {
                Intent keep = new Intent(this, KeepAliveService.class);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(keep); else startService(keep);
                Intent ov = new Intent(this, ShareOverlayService.class);
                ov.putExtra("url", link);
                ov.putExtra("port", PORT);
                startService(ov);
                finish();
                return;
            } catch (Exception ignored) {
                // fall through to the in-app sheet
            }
        }
        // No overlay: open the in-app share sheet. If mini is wanted but the
        // permission is missing, say so plainly and offer the system page.
        web.loadUrl("http://" + LOCAL + "/share?url=" + Uri.encode(link));
        if (miniOn && !canOverlay) {
            toast("Mini-oycha uchun ruxsat YO'Q РІР‚вЂќ Sozlamada Reel'ga 'boshqa ilovalar ustida'ni YOQING");
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) { }
        }
    }

    private static String firstUrl(String text) {
        if (text == null) return null;
        Matcher m = URL_IN_TEXT.matcher(text);
        return m.find() ? m.group() : null;
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // ---- navigation policy -------------------------------------------------

    /** Our local server stays in the WebView; anything else goes to a browser. */
    private boolean handleNavigation(String url) {
        if (url.startsWith("file://")) return false;
        if (url.startsWith("http://" + LOCAL + "/")) return false;
        if (url.startsWith("http://") || url.startsWith("https://")) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            } catch (Exception ignored) {
                toast("Ochib boРІР‚Вlmadi: " + url);
            }
            return true;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (Exception ignored) {
            /* an app that is not installed is not an error worth reporting */
        }
        return true;
    }

    // ---- exports -----------------------------------------------------------

    /**
     * Files already live on the phone, so this is not "download" any more РІР‚вЂќ it
     * copies a finished file into the public Downloads folder so other apps and
     * a USB connection can see it.
     */
    private void saveToPhone(String url, String userAgent, String contentDisposition,
                             String mimeType, long contentLength) {
        if (url == null || url.isEmpty()) return;
        try {
            DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
            if (userAgent != null) r.addRequestHeader("User-Agent", userAgent);
            if (mimeType != null && !mimeType.isEmpty()) r.setMimeType(mimeType);
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            r.setTitle(name);
            r.setDescription("Reel");
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            dm.enqueue(r);
            toast("РІвЂ вЂњ Yuklamalar papkasiga koРІР‚Вchirilmoqda: " + name);
        } catch (Exception ex) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            } catch (Exception ignored) {
                toast("Ochib boРІР‚Вlmadi: " + ex.getMessage());
            }
        }
    }

    /** Hand a finished file to another app (messenger, drive, editorРІР‚В¦). */
    private void shareFile(String url) {
        try {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("*/*");
            send.putExtra(Intent.EXTRA_STREAM, Uri.parse(url));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(Intent.createChooser(send, "Ulashish"));
        } catch (Exception e) {
            toast("Ulab boРІР‚Вlmadi РІР‚вЂќ faylni Yuklamalar orqali oling");
        }
    }

    private void toast(final String text) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                Toast.makeText(MainActivity.this, text, Toast.LENGTH_SHORT).show();
            }
        });
    }

    // ---- shell self-update -------------------------------------------------

    /**
     * The UI ships inside the APK now, so unlike the thin shell this build has
     * nothing to fetch for a screen change РІР‚вЂќ only a real engine update needs a
     * new APK. GitHub is the channel that works when no PC is around; the
     * download URL is a plain CDN redirect, so no token and no API rate limit.
     */
    private boolean autoUpdateEnabled() {
        return "1".equals(prefs().getString(KEY_UPDATE_AUTO, "0"));
    }

    /** Auto path (onResume): only runs when the user turned auto-update ON, and
     *  never while a check/download is already in progress. */
    private void checkForShellUpdate() {
        if (!autoUpdateEnabled() || checkingUpdate || updateDownloading) return;
        checkingUpdate = true;
        new Thread(new Runnable() {
            @Override public void run() {
                String[] info = null;
                try {
                    String repo = repoSlug();
                    if (repo != null) {
                        info = newerFrom("https://github.com/" + repo
                            + "/releases/latest/download/app.json", null);
                    }
                } catch (Exception ignored) {
                } finally {
                    checkingUpdate = false;
                }
                final String[] result = info;
                if (result != null) {
                    final int code = result.length > 3 ? Integer.parseInt(result[3]) : 0;
                    long laterUntil = prefs().getLong(KEY_UPDATE_LATER, 0L);
                    int deferred = prefs().getInt(KEY_UPDATE_LATER_VERSION, 0);
                    // "Later" only suppresses THAT version (or older). A strictly
                    // newer build must still prompt РІР‚вЂќ otherwise deferring v4.42 for
                    // 3h would also hide a v4.43 that appears an hour later.
                    if (System.currentTimeMillis() < laterUntil && deferred >= code) return;
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            // Small in-app card over the home screen (Update/Later),
                            // not an auto-download and not a separate page.
                            pendingUpdateCode = code;
                            showUpdatePopup(result[1], result[0],
                                result.length > 2 ? result[2] : "", code);
                        }
                    });
                }
            }
        }, "reel-update").start();
    }

    /** Ask the web UI to show a small "update available" card over home. */
    private void showUpdatePopup(String versionName, String url, String sha256, int code) {
        try {
            JSONObject o = new JSONObject();
            o.put("version", versionName);
            o.put("url", url);
            o.put("sha256", sha256 == null ? "" : sha256);
            o.put("code", code);
            o.put("ready", isApkReady(sha256));
            web.evaluateJavascript("window.showUpdatePopup&&window.showUpdatePopup(" + o + ")", null);
        } catch (Exception ignored) {}
    }

    /** True when a valid, already-downloaded update APK is on disk (so the card
     *  offers "Install" at 100% instead of re-downloading from 0%). */
    private boolean isApkReady(String sha256) {
        try {
            File apk = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "reel-update.apk");
            if (!apk.isFile() || apk.length() <= 0) return false;
            String want = sha256 == null ? "" : sha256.trim().toLowerCase();
            return want.isEmpty() || want.equals(sha256Hex(apk));
        } catch (Exception e) {
            return false;
        }
    }

    /** Returns {apkUrl, versionName} when a strictly newer build exists. */
    private String[] newerFrom(String metaUrl, String apkBase) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(metaUrl).openConnection();
            c.setConnectTimeout(4000);
            c.setReadTimeout(4000);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", "Reel-Mobile");
            if (c.getResponseCode() != 200) return null;
            JSONObject j = new JSONObject(slurpStream(c.getInputStream()));
            c.disconnect();
            int code = j.optInt("versionCode", 0);
            if (code <= installedVersionCode()) return null;
            String file = j.optString("file", "");
            if (!file.endsWith(".apk") || file.contains("/") || file.contains("..")) return null;
            String direct = j.optString("url", "");
            String base = apkBase != null ? apkBase
                : "https://github.com/" + repoSlug() + "/releases/latest/download/";
            String apk = direct.startsWith("http") ? direct : base + file;
            return new String[]{apk, j.optString("versionName", String.valueOf(code)),
                                j.optString("sha256", "").toLowerCase(), String.valueOf(code)};
        } catch (Exception e) {
            return null;
        }
    }

    private static String slurpStream(InputStream in) throws Exception {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        pump(in, o);
        in.close();
        return o.toString("UTF-8");
    }

    /** Single-flight download + install: a second call while one is running is
     *  ignored, so mashing the button can never start parallel writes to the
     *  same APK file (which corrupted it and froze the phone before). */
    private void startDownload(final String apkUrl, final String versionName, final String sha256) {
        if (updateDownloading) return;
        updateDownloading = true;
        final String wantSha = sha256 == null ? "" : sha256.trim().toLowerCase();
        // All file I/O and SHA-256 hashing runs on this worker thread. Hashing a
        // ~105 MB APK on the JS bridge or the UI thread freezes the phone.
        new Thread(new Runnable() {
            @Override public void run() {
                File out = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "reel-update.apk");
                try {
                    // Reuse an already-downloaded, verified APK: if the installer was
                    // dismissed earlier, re-tapping must NOT re-download 0->100% again.
                    boolean reuse = out.isFile() && out.length() > 0
                        && (wantSha.isEmpty() || wantSha.equals(sha256Hex(out)));
                    if (!reuse) {
                        HttpURLConnection c = (HttpURLConnection) new URL(apkUrl).openConnection();
                        c.setInstanceFollowRedirects(true);
                        c.setRequestProperty("User-Agent", "Reel-Mobile");
                        long total = c.getContentLengthLong();
                        InputStream in = c.getInputStream();
                        OutputStream os = new FileOutputStream(out);
                        byte[] buf = new byte[1 << 16];
                        int n; long got = 0;
                        updateState = "downloading"; updatePct = 0; updateError = "";
                        updateVersion = versionName; expectedApkSha256 = wantSha;
                        while ((n = in.read(buf)) > 0) {
                            os.write(buf, 0, n); got += n;
                            updatePct = total > 0 ? (int) (got * 100 / total) : 0;
                            showUpdateNotif(versionName, updatePct);
                        }
                        os.close(); in.close();
                        // Integrity pin, verified here (off the UI thread).
                        if (wantSha.length() == 64 && !wantSha.equals(sha256Hex(out))) {
                            out.delete();
                            cancelUpdateNotif();
                            updateState = "error"; updateError = "sha256";
                            updateDownloading = false;
                            toast("Fayl mos kelmadi (xavfsizlik tekshiruvi) РІР‚вЂќ qayta urining");
                            return;
                        }
                    }
                    expectedApkSha256 = wantSha;
                    updateVersion = versionName;
                    updateState = "done"; updatePct = 100;
                    updateDownloading = false;
                    runOnUiThread(new Runnable() {
                        @Override public void run() { launchInstaller(); }
                    });
                } catch (Exception e) {
                    updateState = "error";
                    updateError = e.getMessage() == null ? "xato" : e.getMessage();
                    updateDownloading = false;
                    cancelUpdateNotif();
                    toast("Yangilanish yuklanmadi: " + e.getMessage());
                }
            }
        }, "reel-update-dl").start();
    }

    /** Ongoing notification while the update APK downloads. */
    private void showUpdateNotif(String versionName, int pct) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 26 && !notifChannelReady) {
                NotificationChannel ch = new NotificationChannel("reel_update", "Yangilanish",
                        NotificationManager.IMPORTANCE_LOW);
                nm.createNotificationChannel(ch);
                notifChannelReady = true;
            }
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, "reel_update")
                    .setContentTitle("Reel " + versionName)
                    .setContentText(pct >= 100 ? "TayyorlanmoqdaРІР‚В¦" : "Yuklanmoqda " + pct + "%")
                    .setSmallIcon(android.R.drawable.stat_sys_download)
                    .setOngoing(pct < 100)
                    .setProgress(100, pct, pct <= 0);
            nm.notify(7777, b.build());
        } catch (Exception ignored) {}
    }

    /** Clear the download notification on every terminal outcome. */
    private void cancelUpdateNotif() {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(7777);
        } catch (Exception ignored) {}
    }

    /** Open the system installer for the just-downloaded update APK (content:// URI). */
    private void launchInstaller() {
        File apk = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "reel-update.apk");
        Log.i("reel-update", "launchInstaller exists=" + apk.isFile() + " size=" + apk.length());
        // The APK was already sha-verified on the worker thread in startDownload, so
        // we must NOT hash again here РІР‚вЂќ this runs on the UI thread.
        if (!apk.isFile()) { cancelUpdateNotif(); toast("Yangilanish fayli topilmadi"); return; }
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
            Intent in = new Intent(Intent.ACTION_VIEW);
            in.setDataAndType(uri, "application/vnd.android.package-archive");
            in.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            in.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            cancelUpdateNotif();
            startActivity(in);
        } catch (Exception e) {
            cancelUpdateNotif();
            toast("O'rnatib bo'lmadi РІР‚вЂќ Yuklamalar/reel-update.apk ni oching");
        }
    }

    /** SHA-256 of a file as lowercase hex, or null on failure. */
    private String sha256Hex(File f) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            InputStream in = new java.io.FileInputStream(f);
            byte[] buf = new byte[1 << 16];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
            in.close();
            StringBuilder sb = new StringBuilder();
            for (byte b : md.digest()) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private String repoSlug() {
        String raw = prefs().getString(KEY_REPO, "");
        if (raw == null || raw.trim().isEmpty()) raw = DEFAULT_REPO;
        String v = raw.trim().replaceFirst("^https?://github\\.com/", "")
                      .replaceFirst("/+$", "").replaceFirst("/releases.*$", "");
        Matcher m = REPO_SLUG.matcher(v);
        return m.matches() ? v : null;
    }

    private int installedVersionCode() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    // ---- JS bridge ---------------------------------------------------------

    private final class Bridge {

        @JavascriptInterface
        public String isLocalMode() {
            return "1";
        }

        @JavascriptInterface
        public String host() {
            return LOCAL;
        }

        @JavascriptInterface
        public String version() {
            return BuildConfig.VERSION_NAME;
        }

        /** Text on the system clipboard (the app has focus when JS calls this),
         *  used to offer a one-tap "paste the link you just copied". */
        @JavascriptInterface
        public String getClipboard() {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null || !cm.hasPrimaryClip()) return "";
                ClipData cd = cm.getPrimaryClip();
                if (cd == null || cd.getItemCount() == 0) return "";
                CharSequence cs = cd.getItemAt(0).getText();
                return cs == null ? "" : cs.toString();
            } catch (Exception e) {
                return "";
            }
        }

        /* Player gestures (swipe): brightness + media volume, applied natively
           because the WebView cannot reach either. */
        @JavascriptInterface
        public void setBrightness(final float v) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        WindowManager.LayoutParams lp = getWindow().getAttributes();
                        lp.screenBrightness = (v < 0) ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                                : Math.max(0.05f, Math.min(1f, v));
                        getWindow().setAttributes(lp);
                    } catch (Throwable ignored) {}
                }
            });
        }

        @JavascriptInterface
        public void setVolume(final float v01) {
            try {
                AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                if (am != null) {
                    int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
                    int vol = Math.round(Math.max(0f, Math.min(1f, v01)) * max);
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, vol, 0);
                }
            } catch (Throwable ignored) {}
        }

        /** Player → lockscreen state push: {"title","playing","pos","dur"} (ms). */
        @JavascriptInterface
        public void mediaState(String json) {
            try {
                JSONObject o = new JSONObject(json);
                updateMediaState(o.optString("title", "Reel"),
                        o.optBoolean("playing", false),
                        o.optLong("pos", 0), o.optLong("dur", 0));
            } catch (Throwable ignored) {}
        }

        /** Pick files from the phone gallery/storage and copy them into the
            on-device downloads dir so they appear in the library. */
        @JavascriptInterface
        public void importFiles() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                        i.setType("*/*");
                        i.putExtra(Intent.EXTRA_MIME_TYPES,
                                new String[]{"video/*", "image/*", "audio/*"});
                        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                        startActivityForResult(i, 73);
                    } catch (Throwable ignored) {
                        toast("Fayl tanlash ochilmadi");
                    }
                }
            });
        }

        /** Last-resort story grab: open the story in a logged-in WebView and
            sniff its CDN media URLs (see IgStoryGrabActivity). */
        @JavascriptInterface
        public void grabStory(final String url) {
            if (url == null || url.isEmpty()) return;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Intent i = new Intent(MainActivity.this, IgStoryGrabActivity.class);
                        i.putExtra("url", url);
                        startActivityForResult(i, 74);
                    } catch (Throwable ignored) {}
                }
            });
        }

        /** LAN sharing toggle: prefs + pointer file the server re-reads per
            request (lan_mode.txt). External callers stay read-only. */
        @JavascriptInterface
        public void setLanMode(final boolean on) {
            prefs().edit().putBoolean("lan_mode", on).apply();
            try {
                File pf = new File(new File(getFilesDir(), "reel"), "lan_mode.txt");
                pf.getParentFile().mkdirs();
                FileOutputStream fos = new FileOutputStream(pf);
                fos.write((on ? "1" : "0").getBytes("UTF-8"));
                fos.close();
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public String lanAddress() {
            return "http://" + lanIpAddress() + ":" + PORT;
        }

        /** Force a re-unpack of the Termux libs (ffmpeg recovery): the user taps it
            when Settings shows ffmpeg "yo'q" after a partial/interrupted unzip.
            Runs in the background and calls window.__ffmpegReextract(ok) when done. */
        @JavascriptInterface
        public void reextractLibs() {
            new Thread(new Runnable() {
                @Override public void run() {
                    android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                    final boolean ok = extractTmxlib(new File(new File(getFilesDir(), "reel"), "tmxlib"), true);
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            if (web != null) {
                                try {
                                    web.evaluateJavascript(
                                        "window.__ffmpegReextract&&window.__ffmpegReextract(" + (ok ? "true" : "false") + ")", null);
                                } catch (Throwable ignored) {}
                            }
                        }
                    });
                }
            }, "reel-reextract").start();
        }

        /** Pick a gallery folder to watch (SAF tree, persistable grant). */
        @JavascriptInterface
        public void pickWatchFolder() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                        startActivityForResult(i, 75);
                    } catch (Throwable ignored) {
                        toast("Papka tanlash ochilmadi");
                    }
                }
            });
        }

        @JavascriptInterface
        public String watchFolderStatus() {
            String n = prefs().getString("watch_name", "");
            return n == null ? "" : n;
        }

        /** Instagram cookie profile switch (Settings): remembers the active
            cookie file for the Java login screens and tells the embedded
            server to reload cookies from it. */
        @JavascriptInterface
        public void setIgProfile(final String file) {
            final String safe = "cookies2.txt".equals(file) ? "cookies2.txt" : "cookies.txt";
            prefs().edit().putString("ig_profile_file", safe).apply();
            /* Authoritative pointer for the embedded server: it re-reads this
               file per request, so a profile switch can never desync from
               the login screens even if the HTTP POST below races startup. */
            try {
                File pf = new File(new File(getFilesDir(), "reel"), "ig_profile.txt");
                pf.getParentFile().mkdirs();
                FileOutputStream fos = new FileOutputStream(pf);
                fos.write(safe.getBytes("UTF-8"));
                fos.close();
            } catch (Throwable ignored) {}
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        HttpURLConnection c = (HttpURLConnection) new URL("http://" + LOCAL + "/api/auth/profile").openConnection();
                        c.setRequestMethod("POST");
                        c.setDoOutput(true);
                        c.setConnectTimeout(3000);
                        c.setReadTimeout(3000);
                        OutputStream os = c.getOutputStream();
                        os.write(("{\"profile\":\"" + (safe.equals("cookies2.txt") ? "2" : "1") + "\"}").getBytes("UTF-8"));
                        os.close();
                        c.getResponseCode();
                        c.disconnect();
                    } catch (Exception ignored) { /* server may be down; prefs still applied */ }
                }
            }, "reel-ig-profile").start();
        }

        /* ---- background keep-alive (v3.5) ---- */
        @JavascriptInterface
        public void startKeepAlive() {
            try { KeepAliveService.begin(MainActivity.this); } catch (Exception ignored) {}
        }
        @JavascriptInterface
        public void stopKeepAlive() {
            try { KeepAliveService.end(MainActivity.this); } catch (Exception ignored) {}
        }
        @JavascriptInterface
        public void keepAliveProgress(final String title, int pct) {
            try { KeepAliveService.progress(MainActivity.this, title, pct); } catch (Exception ignored) {}
        }

        /** Diagnostics: the front-end calls this once the Home content is actually
         *  painted on screen. If the page finishes fast but this never fires (or
         *  fires very late), the cold-start blank screen is a render problem, not a
         *  server problem. */
        @JavascriptInterface
        public void markRendered() {
            if (tRendered == 0) tRendered = SystemClock.uptimeMillis();
        }

        /** The web shell calls this once its load event + first frames are
         *  done and all top-level listeners are attached — the point at which
         *  the UI is genuinely interactive. Hides the native launch splash. */
        @JavascriptInterface
        public void appReady() {
            hideSplash();
        }

        /** The front-end calls this the first time an engine-backed action is
         *  needed (paste a link, search, open a tab). It boots Chaquopy + ffmpeg
         *  on demand so the cold launch stays instant. Single-flight in Java. */
        @JavascriptInterface
        public void wake() {
            startEngine();
        }

        @JavascriptInterface
        public String storageDir() {
            return getExternalFilesDir(Environment.DIRECTORY_MOVIES) != null
                ? "Telefon xotirasi / Reel" : "Ilova xotirasi / Reel";
        }

        /** CHECK ONLY РІР‚вЂќ fetch + compare, return JSON, never download. The UI shows
         *  a "Yuklab olish" button from this result; download is a separate action. */
        @JavascriptInterface
        public String checkUpdate() {
            JSONObject o = new JSONObject();
            try {
                String repo = repoSlug();
                String[] info = repo == null ? null : newerFrom(
                    "https://github.com/" + repo + "/releases/latest/download/app.json", null);
                o.put("ok", true);
                o.put("installed", installedVersionCode());
                o.put("hasUpdate", info != null);
                if (info != null) {
                    o.put("versionName", info[1]);
                    o.put("url", info[0]);
                    o.put("sha256", info.length > 2 ? info[2] : "");
                }
            } catch (Exception e) {
                try { o.put("ok", false); o.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) {}
            }
            return o.toString();
        }

        /** Explicit download+install, single-flight (guarded inside startDownload). */
        @JavascriptInterface
        public void downloadUpdate(final String url, final String name, final String sha) {
            if (url == null || !url.startsWith("http")) return;
            startDownload(url, name == null ? "" : name, sha == null ? "" : sha);
        }

        /** Live status of the update download, so the UI can show a % page. */
        @JavascriptInterface
        public String updateStatus() {
            JSONObject o = new JSONObject();
            try {
                o.put("state", updateState);
                o.put("pct", updatePct);
                o.put("version", updateVersion);
                o.put("error", updateError);
            } catch (Exception ignored) {}
            return o.toString();
        }

        @JavascriptInterface
        public String getUpdateAuto() {
            return autoUpdateEnabled() ? "1" : "0";
        }

        @JavascriptInterface
        public void setUpdateAuto(final String on) {
            final boolean enable = "1".equals(on);
            prefs().edit().putString(KEY_UPDATE_AUTO, enable ? "1" : "0").apply();
            // Turning auto ON should immediately look for a newer build and show
            // the download/install window, not wait for the next app resume.
            if (enable) {
                runOnUiThread(new Runnable() {
                    @Override public void run() { checkForShellUpdate(); }
                });
            }
        }

        /** "Keyinroq": suppress THIS version's auto-update card for N hours. */
        @JavascriptInterface
        public void updateLater(final String hours) {
            int h = 12;
            try { h = Integer.parseInt((hours == null ? "" : hours).trim()); } catch (Exception ignored) {}
            if (h < 1) h = 1;
            if (h > 720) h = 720;
            prefs().edit()
                .putLong(KEY_UPDATE_LATER, System.currentTimeMillis() + (long) h * 3600L * 1000L)
                .putInt(KEY_UPDATE_LATER_VERSION, pendingUpdateCode)
                .apply();
        }

        /** "1" when a valid update APK is already downloaded (so the UI can show
         *  Install at 100% instead of re-downloading). */
        @JavascriptInterface
        public String updateReady() {
            return isApkReady(expectedApkSha256) ? "1" : "0";
        }

        /** {granted, miniOn} for the share mini-window UI. */
        @JavascriptInterface
        public String overlayStatus() {
            boolean granted = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(MainActivity.this);
            boolean miniOn = "1".equals(prefs().getString(KEY_MINI, "1"));
            JSONObject o = new JSONObject();
            try { o.put("granted", granted); o.put("miniOn", miniOn); } catch (Exception ignored) {}
            return o.toString();
        }

        @JavascriptInterface
        public void setMiniOn(final String on) {
            prefs().edit().putString(KEY_MINI, "1".equals(on) ? "1" : "0").apply();
        }

        /** Open the system "display over other apps" screen for this app. */
        @JavascriptInterface
        public void requestOverlay() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                Uri.parse("package:" + getPackageName()));
                        startActivity(i);
                    } catch (Exception ignored) { }
                }
            });
        }

        /** Close the app window. The download keeps running: the server thread
         *  and the keep-alive service live in the process, so finishing the
         *  activity only hides the UI - exactly the "start it and get out" flow. */
        @JavascriptInterface
        public void closeApp() {
            runOnUiThread(new Runnable() {
                @Override public void run() { finish(); }
            });
        }

        /** "Kirish": open the in-app Instagram login web-view, which captures the
         *  session cookies into <files>/reel/cookies.txt so the engine can download
         *  protected / following-only content. (Android's sandbox means opening the
         *  IG app itself would NOT hand Reel the session, so we log in here.) */
        @JavascriptInterface
        public void openIgLogin() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        startActivityForResult(new Intent(MainActivity.this, IgLoginActivity.class), REQ_IG_LOGIN);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "Ochib bo'lmadi", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        /** Open the in-app browser (media sniffer). */
        @JavascriptInterface
        public void openBrowser(final String url) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Intent i = new Intent(MainActivity.this, BrowserActivity.class);
                        i.putExtra("url", url == null ? "" : url);
                        startActivity(i);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "Brauzer ochilmadi", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        /** Forget the stored Instagram session. */
        @JavascriptInterface
        public void igLogout() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        new File(new File(getFilesDir(), "reel"), "cookies.txt").delete();
                        new File(new File(getFilesDir(), "reel"), "cookies2.txt").delete();
                        CookieManager cm = CookieManager.getInstance();
                        cm.removeAllCookie();
                        cm.flush();
                    } catch (Exception ignored) { }
                }
            });
        }

        /** Open this app's Android system settings (App info) РІР‚вЂќ used by the
         *  Settings "server-edit" affordance to reach storage/permission screens. */
        @JavascriptInterface
        public void openSettings() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.parse("package:" + getPackageName()));
                        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(i);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "Sozlamalar ochilmadi", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }

        @JavascriptInterface
        public String getRepo() {
            String r = prefs().getString(KEY_REPO, "");
            return (r == null || r.trim().isEmpty()) ? DEFAULT_REPO : r;
        }

        @JavascriptInterface
        public void setRepo(final String raw) {
            prefs().edit().putString(KEY_REPO, raw == null ? "" : raw.trim()).apply();
        }

        @JavascriptInterface
        public void shareMedia(final String url) {
            if (url == null || !url.startsWith("http://" + LOCAL)) return;
            runOnUiThread(new Runnable() {
                @Override public void run() { shareFile(url); }
            });
        }

        /**
         * Share a file that lives in the app's own downloads folder by NAME.
         * Other apps cannot reach our loopback http server, so a content:// URI
         * (FileProvider) is the only way cross-app sharing works on-device.
         */
        @JavascriptInterface
        public void shareFileByName(final String name) {
            if (name == null) return;
            String clean = cleanRelName(name);
            File f = findInDownloads(clean);
            if (f == null) { toast("Fayl topilmadi"); return; }
            final File file = f;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        Uri uri = FileProvider.getUriForFile(MainActivity.this,
                                getPackageName() + ".fileprovider", file);
                        String mime = guessMime(file.getName());
                        Intent send = new Intent(Intent.ACTION_SEND);
                        send.setType(mime);
                        send.putExtra(Intent.EXTRA_STREAM, uri);
                        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        startActivity(Intent.createChooser(send, "Ulashish"));
                    } catch (Exception e) {
                        toast("Ulab bo'lmadi РІР‚вЂќ faylni Yuklamalar orqali oling");
                    }
                }
            });
        }

        /** Copy an on-device download into the PUBLIC Movies/Reel folder so it
         *  appears in the phone's Gallery and Files apps (the app-private dir does
         *  not). Uses MediaStore on API 29+, plain file + scanner on older. */
        @JavascriptInterface
        public void saveToPhone(final String name) {
            if (name == null) return;
            final String clean = cleanRelName(name);
            final File src = findInDownloads(clean);
            if (src == null) { toast("Fayl topilmadi"); return; }
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 29) {
                            ContentValues cv = new ContentValues();
                            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, new File(clean).getName());
                            cv.put(MediaStore.MediaColumns.MIME_TYPE, guessMime(clean));
                            cv.put(MediaStore.MediaColumns.RELATIVE_PATH,
                                    Environment.DIRECTORY_MOVIES + "/Reel");
                            android.net.Uri uri = getContentResolver().insert(
                                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI, cv);
                            if (uri == null) throw new Exception("MediaStore rad etdi");
                            InputStream in = new java.io.FileInputStream(src);
                            OutputStream out = getContentResolver().openOutputStream(uri);
                            pump(in, out); out.close(); in.close();
                        } else {
                            File dir = new File(
                                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES), "Reel");
                            dir.mkdirs();
                            File dst = new File(dir, new File(clean).getName());
                            InputStream in = new java.io.FileInputStream(src);
                            OutputStream out = new FileOutputStream(dst);
                            pump(in, out); out.close(); in.close();
                            android.media.MediaScannerConnection.scanFile(MainActivity.this,
                                    new String[]{dst.getAbsolutePath()}, null, null);
                        }
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                toast("\u2713 Telefonga saqlandi \u2014 Galereya / Movies/Reel");
                            }
                        });
                    } catch (Exception e) {
                        runOnUiThread(new Runnable() {
                            @Override public void run() { toast("\u2715 Saqlanmadi: " + e.getMessage()); }
                        });
                    }
                }
            }, "reel-save").start();
        }

        /** Resolve a library name (optionally "Subfolder/file") inside the
            on-device downloads dir, searching one subfolder level too. */
        private File findInDownloads(String clean) {
            File dir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
            File direct = new File(dir, clean);
            if (direct.isFile()) return direct;
            String base = new File(clean).getName();
            File[] subs = dir.listFiles();
            if (subs != null) {
                for (File s : subs) {
                    if (s.isDirectory()) {
                        File c = new File(s, base);
                        if (c.isFile()) return c;
                    }
                }
            }
            File alt = new File(new File(getFilesDir(), "reel"), clean);
            return alt.isFile() ? alt : null;
        }

        private static String cleanRelName(String name) {
            String c = name.replace("\\", "/");
            while (c.startsWith("/")) c = c.substring(1);
            return c.replace("..", "");
        }

        private String guessMime(String name) {
            String ext = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1).toLowerCase() : "";
            String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            return m != null ? m : "*/*";
        }

        /** Index a finished download so it can show up in the gallery/apps.
         *  Best-effort: app-scoped files are not always picked up by every gallery. */
        @JavascriptInterface
        public void scanMedia(final String name) {
            if (name == null) return;
            String clean = cleanRelName(name);
            File f = findInDownloads(clean);
            if (f == null) return;
            try {
                android.media.MediaScannerConnection.scanFile(MainActivity.this,
                    new String[]{f.getAbsolutePath()}, null, null);
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void setTheme(final String mode) {
            prefs().edit().putString(KEY_THEME, "dark".equals(mode) ? "dark" : "light").apply();
            runOnUiThread(new Runnable() {
                @Override public void run() { paintBars("dark".equals(mode)); }
            });
        }

        /* CapCut-style: the editor runs in landscape; everything else stays
           portrait. Called from JS when entering/leaving the Edit tab. */
        @JavascriptInterface
        public void setLandscape(final boolean on) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        setRequestedOrientation(on
                            ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                            : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
                    } catch (Exception ignored) { }
                }
            });
        }

        @JavascriptInterface
        public void videoState(String json) {
            try {
                JSONObject o = new JSONObject(json);
                videoPlaying = o.optBoolean("playing", false);
                vx = (float) o.optDouble("x", 0);
                vy = (float) o.optDouble("y", 0);
                vw = (float) o.optDouble("w", 0);
                vh = (float) o.optDouble("h", 0);
            } catch (Exception ignored) {
                videoPlaying = false;
            }
        }

        @JavascriptInterface
        public String pipSupport() {
            return Build.VERSION.SDK_INT >= 26 ? "1" : "0";
        }

        @JavascriptInterface
        public void enterPip() {
            runOnUiThread(new Runnable() {
                @Override public void run() { tryEnterPip(); }
            });
        }

        // B4/B6: JS tells the shell whether the player sheet is currently open.
        @JavascriptInterface
        public void setPlayerOpen(final boolean open) {
            playerOpen = open;
        }

        // B9: launch the system speech recognizer; result -> window.__voiceResult.
        @JavascriptInterface
        public void recognizeSpeech(final String target) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        voiceTarget = ("lib".equals(target) ? "lib" : "home");
                        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "uz-UZ");
                        i.putExtra(RecognizerIntent.EXTRA_PROMPT, "Gapiring…");
                        startActivityForResult(i, REQ_VOICE);
                    } catch (Exception e) {
                        if (web != null) web.evaluateJavascript(
                            "window.__voiceError&&window.__voiceError()", null);
                    }
                }
            });
        }

        @JavascriptInterface
        public void retry() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    bootFailed = false;
                    bootError = "";
                    bootPanel.setVisibility(View.GONE);
                    startBoot();
                }
            });
        }
    }

    private void paintBars(boolean dark) {
        int bg = dark ? Color.parseColor("#14161f") : Color.parseColor("#f3f3f6");
        // Always paint the WINDOW background, on every SDK. Edge-to-edge (added in
        // v4.5) lets the system bars/cutout show the window bg; if it were left at
        // the theme default it could read as a black wall at the screen edges.
        getWindow().setBackgroundDrawable(
            new android.graphics.drawable.ColorDrawable(bg));
        if (Build.VERSION.SDK_INT < 35) {
            getWindow().setStatusBarColor(bg);
            getWindow().setNavigationBarColor(bg);
        }
        View decor = getWindow().getDecorView();
        int f = decor.getSystemUiVisibility();
        if (dark) {
            f &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            f &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        } else {
            f |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            f |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        decor.setSystemUiVisibility(f);
        web.setBackgroundColor(bg);
        if (rootView != null) rootView.setBackgroundColor(bg);
        if (bootPanel != null) bootPanel.setBackgroundColor(bg);
        if (bootText != null) bootText.setTextColor(dark ? Color.parseColor("#ececf1")
                                                        : Color.parseColor("#16161d"));
    }
}
