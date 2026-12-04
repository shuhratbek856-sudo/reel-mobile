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
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.RectF;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Log;
import android.util.Rational;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.DownloadListener;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import androidx.core.app.NotificationCompat;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Reel Mobile — fully on-device build.
 *
 * Unlike the thin LAN shell, this APK carries the whole product: the UI, the
 * Python engine and ffmpeg. The same server.py that runs on the PC runs here in
 * a thread, listening on 127.0.0.1, and the WebView loads that address. So the
 * front-end, the API and every rule stay identical between the two builds — only
 * the machine executing the download changes, and it is now the phone.
 *
 * Three Android facts shape the startup code below:
 *
 *   1. An app may not exec() a binary from its own data directory (W^X, enforced
 *      since Android 10). Only nativeLibraryDir — where the system unpacks
 *      jniLibs/ entries — is both on disk and executable. So ffmpeg ships as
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
    private volatile float vx = 0, vy = 0, vw = 0, vh = 0;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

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

        /* The engine unpacks ~92 MB of libraries on first launch. Without a
           screen of its own the app would just look like a blank page. */
        bootPanel = new FrameLayout(this);
        bootPanel.setBackgroundColor(bootBg);
        bootText = new TextView(this);
        FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        blp.gravity = Gravity.CENTER;
        bootText.setGravity(Gravity.CENTER);
        bootText.setTextSize(14f);
        bootText.setLineSpacing(0f, 1.35f);
        bootPanel.addView(bootText, blp);
        root.addView(bootPanel, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setTextZoom(100);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);

        web.addJavascriptInterface(new Bridge(), "ReelBridge");
        web.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                saveToPhone(url, userAgent, contentDisposition, mimeType, contentLength);
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleNavigation(request.getUrl().toString());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                /* The server is a thread inside this very process, so a failed
                   load means the engine did not come up — say so, and offer a retry
                   rather than Chrome's dead error page. */
                showBootFailure();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                // re-apply the inset vars now that the document exists
                view.post(new Runnable() {
                    @Override public void run() { pushInsets(); }
                });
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
            setBoot("Interfeys ochilmoqda…");
            deleteRecursive(webDir);
            copyAssets("web", webDir);
            write(webStamp, ver);
        }

        /* 2. Termux libraries. One-time unpack of the 91 dependencies ffmpeg
              needs. Marker file keeps reinstall cost at zero. */
        File tmxStamp = new File(tmxlib, ".done");
        // Re-extract whenever the app version changes, so ffmpeg's library
        // closure (e.g. the libcurl + nghttp2/idn2/ssh2 deps we added) reaches
        // installs that already unpacked the old set.
        if (!slurp(tmxStamp).equals(BuildConfig.VERSION_NAME)) {
            setBoot("Kutubxonalar ochilmoqda…\n\nBu bir marta, ~30 soniya");
            deleteRecursive(tmxlib);
            tmxlib.mkdirs();
            unzipAsset("tmxlib.zip", tmxlib);
            write(tmxStamp, BuildConfig.VERSION_NAME);
        }

        /* 3. ffmpeg entry points. The binaries themselves must stay in
              nativeLibraryDir (only there may we exec), ffbin holds the plain
              names yt-dlp searches for. */
        ffbin.mkdirs();
        linkInto(ffbin, "ffmpeg", "libreelffmpeg.so");
        linkInto(ffbin, "ffprobe", "libreelffprobe.so");

        dlDir.mkdirs();

        /* 4. The engine. */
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
                    Python.getInstance()
                          .getModule("mobile_entry")
                          .callAttr("start", files, nlib, dlPath, webPath, PORT);
                } catch (Throwable t) {
                    bootError = brief(t);
                    bootFailed = true;
                    setBoot("Dvigatel yonmadi\n\n" + bootError);
                }
            }
        }, "reel-server").start();

        /* 5. Wait for /api/init, then load. The server binds before it blocks in
              serve_forever, so a short retry loop is enough. */
        setBoot("Tayyorlanmoqda…");
        for (int i = 0; i < 120; i++) {
            if (ping()) {
                serverReady = true;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        bootPanel.setVisibility(View.GONE);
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
                    }
                });
                return;
            }
            if (bootFailed) return;
            Thread.sleep(500);
        }
        bootFailed = true;
        setBoot("Dvigatel javob bermayapti.\n\n" +
            (bootError.isEmpty() ? "Ilova xavfsiz rejimda qayta ochib ko‘ring." : bootError));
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
                        setBoot("Qayta ishga tushmoqda…");
                        startBoot();
                    }
                });
            }
        });
    }

    // ---- filesystem helpers ------------------------------------------------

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
        web.restoreState(saved);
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
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (!inPictureInPicture()) web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        checkForShellUpdate();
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
        /* The server thread dies with the process; nothing to unbind. */
        if (web != null) web.destroy();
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
            /* OEM without PiP — the app behaves as before */
        }
    }

    // ---- share sheet -------------------------------------------------------

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        // Home-screen shortcuts: reel://new and reel://library -> deep-link into the UI.
        if (Intent.ACTION_VIEW.equals(intent.getAction())) {
            Uri data = intent.getData();
            if (data != null && "reel".equals(data.getScheme())) {
                String host = data.getHost() == null ? "" : data.getHost();
                String route = "/?tab=" + host;
                if (serverReady) web.loadUrl("http://" + LOCAL + route);
                else { pendingRoute = route; }
                intent.setAction(null);
                return;
            }
        }
        if (!Intent.ACTION_SEND.equals(intent.getAction())) return;
        if (!"text/plain".equals(intent.getType())) return;
        String link = firstUrl(intent.getStringExtra(Intent.EXTRA_TEXT));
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
            toast("Mini-oycha uchun ruxsat YO'Q — Sozlamada Reel'ga 'boshqa ilovalar ustida'ni YOQING");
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
                toast("Ochib bo‘lmadi: " + url);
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
     * Files already live on the phone, so this is not "download" any more — it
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
            toast("↓ Yuklamalar papkasiga ko‘chirilmoqda: " + name);
        } catch (Exception ex) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            } catch (Exception ignored) {
                toast("Ochib bo‘lmadi: " + ex.getMessage());
            }
        }
    }

    /** Hand a finished file to another app (messenger, drive, editor…). */
    private void shareFile(String url) {
        try {
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("*/*");
            send.putExtra(Intent.EXTRA_STREAM, Uri.parse(url));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(Intent.createChooser(send, "Ulashish"));
        } catch (Exception e) {
            toast("Ulab bo‘lmadi — faylni Yuklamalar orqali oling");
        }
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    // ---- shell self-update -------------------------------------------------

    /**
     * The UI ships inside the APK now, so unlike the thin shell this build has
     * nothing to fetch for a screen change — only a real engine update needs a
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
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            startDownload(result[0], result[1], result.length > 2 ? result[2] : "");
                        }
                    });
                }
            }
        }, "reel-update").start();
    }

    /** Returns {apkUrl, versionName} when a strictly newer build exists. */
    private String[] newerFrom(String metaUrl, String apkBase) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(metaUrl).openConnection();
            c.setConnectTimeout(6000);
            c.setReadTimeout(6000);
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
                               j.optString("sha256", "").toLowerCase()};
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
    private void startDownload(final String apkUrl, final String versionName, String sha256) {
        if (updateDownloading) return;
        updateDownloading = true;
        updateState = "downloading";
        updatePct = 0;
        updateVersion = versionName;
        updateError = "";
        expectedApkSha256 = sha256 == null ? "" : sha256.trim().toLowerCase();
        toast("Yangi versiya " + versionName + " yuklanmoqda");
        new Thread(new Runnable() {
            @Override public void run() {
                File out = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "reel-update.apk");
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL(apkUrl).openConnection();
                    c.setInstanceFollowRedirects(true);
                    c.setRequestProperty("User-Agent", "Reel-Mobile");
                    long total = c.getContentLengthLong();
                    InputStream in = c.getInputStream();
                    OutputStream os = new FileOutputStream(out);
                    byte[] buf = new byte[1 << 16];
                    int n; long got = 0;
                    while ((n = in.read(buf)) > 0) {
                        os.write(buf, 0, n); got += n;
                        updatePct = total > 0 ? (int) (got * 100 / total) : 0;
                        showUpdateNotif(versionName, updatePct);
                    }
                    os.close(); in.close();
                    updatePct = 100;
                    showUpdateNotif(versionName, 100);
                    updateDownloading = false;
                    updateState = "done";
                    runOnUiThread(new Runnable() {
                        @Override public void run() { launchInstaller(); }
                    });
                } catch (Exception e) {
                    updateDownloading = false;
                    updateState = "error";
                    updateError = e.getMessage() == null ? "xato" : e.getMessage();
                    runOnUiThread(new Runnable() {
                        @Override public void run() { toast("Yangilanish yuklanmadi: " + e.getMessage()); }
                    });
                }
            }
        }, "reel-update-dl").start();
    }

    /** Ongoing notification while the update APK downloads. */
    private void showUpdateNotif(String versionName, int pct) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel("reel_update", "Yangilanish",
                        NotificationManager.IMPORTANCE_LOW);
                nm.createNotificationChannel(ch);
            }
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, "reel_update")
                    .setContentTitle("Reel " + versionName)
                    .setContentText(pct >= 100 ? "Tayyorlanmoqda…" : "Yuklanmoqda " + pct + "%")
                    .setSmallIcon(android.R.drawable.stat_sys_download)
                    .setOngoing(pct < 100)
                    .setProgress(100, pct, pct <= 0);
            nm.notify(7777, b.build());
        } catch (Exception ignored) {}
    }

    /** Open the system installer for the just-downloaded update APK (content:// URI). */
    private void launchInstaller() {
        File apk = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "reel-update.apk");
        Log.i("reel-update", "launchInstaller exists=" + apk.isFile() + " size=" + apk.length());
        if (!apk.isFile()) { toast("Yangilanish fayli topilmadi"); return; }
        // Integrity pin: when app.json carries a sha256, refuse a mismatched APK.
        if (expectedApkSha256 != null && expectedApkSha256.length() == 64) {
            String got = sha256Hex(apk);
            if (got == null || !got.equals(expectedApkSha256)) {
                toast("Fayl mos kelmadi (xavfsizlik tekshiruvi) — yangilanish bekor qilindi");
                return;
            }
        }
        try {
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
            Intent in = new Intent(Intent.ACTION_VIEW);
            in.setDataAndType(uri, "application/vnd.android.package-archive");
            in.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            in.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(in);
        } catch (Exception e) {
            toast("O'rnatib bo'lmadi — Yuklamalar/reel-update.apk ni oching");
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

        @JavascriptInterface
        public String storageDir() {
            return getExternalFilesDir(Environment.DIRECTORY_MOVIES) != null
                ? "Telefon xotirasi / Reel" : "Ilova xotirasi / Reel";
        }

        /** CHECK ONLY — fetch + compare, return JSON, never download. The UI shows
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

        /** Open the Instagram login web-view; it captures cookies on its own. */
        @JavascriptInterface
        public void openIgLogin() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        startActivity(new Intent(MainActivity.this, IgLoginActivity.class));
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
            try {
                new File(new File(getFilesDir(), "reel"), "cookies.txt").delete();
                CookieManager.getInstance().removeAllCookies(null);
                CookieManager.getInstance().flush();
            } catch (Exception ignored) { }
        }

        @JavascriptInterface
        public String getRepo() {
            String r = prefs().getString(KEY_REPO, "");
            return r == null ? "" : r;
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
            String clean = name.replace("/", "").replace("..", "");
            File dir = new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
            File f = new File(dir, clean);
            if (!f.isFile()) {
                File alt = new File(new File(getFilesDir(), "reel"), clean);
                if (alt.isFile()) f = alt; else { toast("Fayl topilmadi"); return; }
            }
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
                        toast("Ulab bo'lmadi — faylni Yuklamalar orqali oling");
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
            String clean = name.replace("/", "").replace("..", "");
            final File src = new File(new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel"), clean);
            if (!src.isFile()) { toast("Fayl topilmadi"); return; }
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 29) {
                            ContentValues cv = new ContentValues();
                            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, clean);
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
                            File dst = new File(dir, clean);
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
            String clean = name.replace("/", "").replace("..", "");
            File f = new File(new File(getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel"), clean);
            if (!f.isFile()) return;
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

        @JavascriptInterface
        public void retry() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    bootFailed = false;
                    bootError = "";
                    bootPanel.setVisibility(View.VISIBLE);
                    setBoot("Qayta ishga tushmoqda…");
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
