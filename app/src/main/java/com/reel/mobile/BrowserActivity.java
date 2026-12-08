package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * A compact, styled in-app browser. The primary action hands the CURRENT page URL
 * to yt-dlp (the reliable path for YouTube/DASH - it resolves merged HD). A live
 * sniffer records direct media requests for sites that expose plain files.
 */
public class BrowserActivity extends Activity {

    private static final int BG   = Color.parseColor("#14161f");
    private static final int CARD = Color.parseColor("#1c1e28");
    private static final int TXT  = Color.parseColor("#f5f5f8");
    private static final int MUT  = Color.parseColor("#9a9cab");
    private static final int ACC  = Color.parseColor("#ececf1");
    private static final int ONACC = Color.parseColor("#17171d");

    private WebView web;
    private EditText urlBar;
    private LinearLayout mediaWrap;
    private LinearLayout list;
    private TextView countView;
    private final Set<String> found = new LinkedHashSet<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private int serverPort = 8787;
    private boolean desktopUa = false;
    private TextView uaToggle;
    private static final String UA_MOBILE = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36";
    private static final String UA_DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().setStatusBarColor(BG);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);

        // ---- compact top bar (rounded pill URL + go) ----
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(12), dp(8), dp(12), dp(8));

        urlBar = new EditText(this);
        urlBar.setHint("Sayt manzili yoki qidiruv");
        urlBar.setTextColor(TXT);
        urlBar.setHintTextColor(MUT);
        urlBar.setSingleLine(true);
        urlBar.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_GO);
        urlBar.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlBar.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        urlBar.setBackground(round(CARD, dp(22)));
        urlBar.setPadding(dp(16), 0, dp(16), 0);
        bar.addView(urlBar, new LinearLayout.LayoutParams(0, dp(40), 1f));

        uaToggle = pill("Mobil", MUT, TXT, dp(40));
        uaToggle.setOnClickListener(v -> toggleUa());
        LinearLayout.LayoutParams ulp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(40));
        ulp.leftMargin = dp(8);
        bar.addView(uaToggle, ulp);

        TextView go = pill("Borish", ACC, ONACC, dp(40));
        go.setOnClickListener(v -> navigate(urlBar.getText().toString()));
        LinearLayout.LayoutParams glp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(40));
        glp.leftMargin = dp(8);
        bar.addView(go, glp);
        root.addView(bar);

        // ---- web view takes the bulk of the screen ----
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setUserAgentString(UA_MOBILE);
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(web, true);
        web.setWebChromeClient(new WebChromeClient());
        web.setDownloadListener(new DownloadListener() {
            @Override public void onDownloadStart(String url, String userAgent,
                    String contentDisposition, String mimeType, long contentLength) {
                // Media downloads land in the Reel library (engine job with
                // headers); everything else keeps the system DownloadManager.
                if (mimeType != null && (mimeType.startsWith("video/")
                        || mimeType.startsWith("audio/") || mimeType.startsWith("image/"))) {
                    fireStream(url, "best");
                } else {
                    downloadViaManager(url, userAgent, contentDisposition, mimeType, contentLength);
                }
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public void onLoadResource(WebView view, String url) { addMedia(url); }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view,
                    WebResourceRequest req) {
                addMedia(req.getUrl().toString());
                return null;
            }
            @Override public void onPageFinished(WebView view, String url) {
                main.post(BrowserActivity.this::renderFound);
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest req,
                    WebResourceError err) {
                if (req.isForMainFrame()) toast("Sahifa yuklanmadi: " + err.getDescription());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String u = req.getUrl().toString();
                if (u.startsWith("http")) return false;          // let the WebView load it normally
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(u))); }
                catch (Exception ignored) { }                     // tel:/mailto:/intent: -> external or swallow
                return true;
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // ---- bottom action bar: hero download + collapsible media ----
        LinearLayout drawer = new LinearLayout(this);
        drawer.setOrientation(LinearLayout.VERTICAL);
        drawer.setBackgroundColor(CARD);
        drawer.setPadding(dp(12), dp(10), dp(12), dp(12));

        TextView grab = pill("Bu sahifadagi videoni yuklash", ACC, ONACC, dp(46));
        grab.setTypeface(Typeface.DEFAULT_BOLD);
        grab.setOnClickListener(v -> {
            String page = web.getUrl();
            if (page == null || !page.startsWith("http")) { toast("Avval bir sahifa oching"); return; }
            toast("Sahifa yuklashga berilmoqda…");
            resolveAndGrab(page);
        });
        drawer.addView(grab, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46)));

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        head.setPadding(0, dp(10), 0, 0);
        countView = new TextView(this);
        countView.setText("Sana (sniff): 0  ·  bosing");
        countView.setTextColor(MUT);
        countView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        head.addView(countView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView close = pill("Yopish", Color.parseColor("#2b2d38"), TXT, dp(34));
        close.setOnClickListener(v -> finish());
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(34));
        clp.leftMargin = dp(8);
        head.addView(close, clp);
        drawer.addView(head);

        mediaWrap = new LinearLayout(this);
        mediaWrap.setOrientation(LinearLayout.VERTICAL);
        mediaWrap.setVisibility(View.GONE);
        ScrollView sc = new ScrollView(this);
        list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        sc.addView(list);
        mediaWrap.addView(sc, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(150)));
        drawer.addView(mediaWrap);
        head.setOnClickListener(v -> {
            boolean open = mediaWrap.getVisibility() == View.VISIBLE;
            mediaWrap.setVisibility(open ? View.GONE : View.VISIBLE);
        });

        root.addView(drawer);

        setContentView(root);
        String first = getIntent() != null ? getIntent().getStringExtra("url") : null;
        navigate(first != null && !first.isEmpty() ? first : "https://www.youtube.com");
    }

    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override protected void onPause() {
        super.onPause();
        if (web != null) web.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override protected void onDestroy() {
        if (web != null) {
            web.stopLoading();
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        main.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    private void addMedia(String url) {
        if (url == null) return;
        String u = url.toLowerCase();
        // only direct downloadable files; skip DASH single streams (they break without merge)
        boolean hit = u.matches(".*\\.(mp4|webm|mkv|m4v|mov|mp3|m4a|aac|flac|ogg|opus|wav)([?#].*)?$")
                || u.contains(".m3u8") || u.contains(".mpd");
        if (!hit) return;
        boolean added;
        synchronized (found) { added = found.add(url); }   // shouldInterceptRequest runs off the UI thread
        if (added) main.post(this::renderFound);
    }

    private void navigate(String raw) {
        String u = raw == null ? "" : raw.trim();
        if (u.isEmpty()) return;
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            if (u.contains(".") && !u.contains(" ")) u = "https://" + u;
            else u = "https://www.google.com/search?q=" + Uri.encode(u);
        }
        urlBar.setText(u);
        web.loadUrl(u);
    }

    private void renderFound() {
        countView.setText("Sana (sniff): " + found.size() + "  ·  "
                + (mediaWrap.getVisibility() == View.VISIBLE ? "yashirish" : "ko'rish"));
        list.removeAllViews();
        int i = 0;
        List<String> snapshot;
        synchronized (found) { snapshot = new ArrayList<>(found); }
        for (final String url : snapshot) {
            i++;
            final int idx = i;
            TextView row = new TextView(this);
            row.setText(idx + ".  " + shortUrl(url));
            row.setTextColor(TXT);
            row.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            row.setPadding(dp(6), dp(10), dp(6), dp(10));
            row.setOnClickListener(v -> onSniffedTap(url));
            list.addView(row, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }
    }

    /** Sniffed stream tapped: adaptive streams get a quality picker, direct
        files download straight into the Reel library with page headers. */
    private void onSniffedTap(final String url) {
        String u = url.toLowerCase();
        if (u.contains(".m3u8") || u.contains(".mpd")) {
            final String[] labels = {"Eng yaxshi", "1080p", "720p", "480p", "360p"};
            final String[] presets = {"best", "1080", "720", "480", "360"};
            new android.app.AlertDialog.Builder(this)
                    .setTitle("Sifatni tanlang")
                    .setItems(labels, (d, w) -> fireStream(url, presets[w]))
                    .setNegativeButton("Bekor", null)
                    .show();
        } else {
            fireStream(url, "best");
        }
    }

    /** Library download carrying the page's UA/referer/cookies so signed
        stream URLs keep working after the tab moves on. */
    private void fireStream(final String url, final String preset) {
        String ref = web.getUrl() == null ? "" : web.getUrl();
        String cookie = "";
        try { cookie = CookieManager.getInstance().getCookie(url); } catch (Exception ignored) {}
        if (cookie == null) cookie = "";
        String ua = web.getSettings().getUserAgentString();
        String body = "{\"url\":\"" + esc(url) + "\",\"preset\":\"" + preset
                + "\",\"opts\":{\"httpHeaders\":{"
                + "\"User-Agent\":\"" + esc(ua) + "\","
                + "\"Referer\":\"" + esc(ref) + "\","
                + "\"Cookie\":\"" + esc(cookie) + "\"}}}";
        fire("/api/download", body);
    }

    private void fire(final String path, final String body) {
        new Thread(() -> {
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                        new java.net.URL("http://127.0.0.1:" + serverPort + path).openConnection();
                c.setRequestMethod("POST");
                c.setRequestProperty("Content-Type", "application/json");
                c.setDoOutput(true);
                c.setConnectTimeout(8000); c.setReadTimeout(15000);
                c.getOutputStream().write(body.getBytes("UTF-8"));
                int code = c.getResponseCode();
                java.io.InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
                java.io.ByteArrayOutputStream o = new java.io.ByteArrayOutputStream();
                if (in != null) {                       // 204/304 -> getInputStream may be null
                    byte[] buf = new byte[4096]; int n;
                    while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
                    in.close();
                }
                c.disconnect();
                final String resp = o.toString("UTF-8");
                final String msg = (code == 409) ? "● Allaqachon navbatda"
                        : resp.contains("jobId") ? "✓ Yuklash boshlandi — ilovani oching"
                        : "✕ " + resp;
                main.post(() -> toast(msg));
            } catch (Exception e) {
                main.post(() -> toast("✕ Ilovani ochib qayta urinib ko'ring"));
            }
        }).start();
    }

    private void toggleUa() {
        desktopUa = !desktopUa;
        web.getSettings().setUserAgentString(desktopUa ? UA_DESKTOP : UA_MOBILE);
        uaToggle.setText(desktopUa ? "Desktop" : "Mobil");
        web.reload();
    }

    /** Resolve the real watch URL (canonical/og:url) then hand it to the engine. */
    private void resolveAndGrab(final String fallback) {
        final String js = "(function(){try{"
                + "var c=document.querySelector('link[rel=\"canonical\"]');"
                + "if(c&&c.href&&c.href.indexOf('http')===0)return c.href;"
                + "var o=document.querySelector('meta[property=\"og:url\"]');"
                + "if(o&&o.content&&o.content.indexOf('http')===0)return o.content;"
                + "return location.href;}catch(e){return location.href;}})()";
        web.evaluateJavascript(js, value -> {
            String canon = unquote(value);
            if (canon == null || !canon.startsWith("http")) canon = fallback;
            downloadPage(canon);
        });
    }

    /** Export this page's WebView cookies into cookies.txt (merge, keep other domains),
     *  then POST /api/download. Cookie read is on UI thread; file IO on a worker. */
    private void downloadPage(final String url) {
        final String host = Uri.parse(url).getHost();
        final String cookie = (host == null) ? null : CookieManager.getInstance().getCookie(url);
        // Export cookies FIRST so the engine sees them for this very request;
        // JOIN the writer before firing instead of racing it with a fixed delay.
        final Thread writer = new Thread(new Runnable() {
            @Override public void run() {
                try { exportCookies(host, cookie); } catch (Exception ignored) { }
            }
        }, "reel-cookies");
        if (host != null && cookie != null && !cookie.isEmpty()) {
            writer.start();
        }
        main.postDelayed(new Runnable() {
            @Override public void run() {
                try { writer.join(4000); } catch (InterruptedException ignored) { }
                fireStream(url, "best");
            }
        }, 250);
    }

    /** Merge Netscape cookies for `host` into <files>/reel/cookies.txt without
     *  clobbering other domains (e.g. the Instagram login session). */
    private void exportCookies(String host, String cookieHeader) throws Exception {
        String cf = getSharedPreferences("reel", MODE_PRIVATE)
                .getString("ig_profile_file", "cookies.txt");
        if (!"cookies2.txt".equals(cf)) cf = "cookies.txt";
        File out = new File(new File(getFilesDir(), "reel"), cf);
        out.getParentFile().mkdirs();
        List<String> keep = new ArrayList<>();
        if (out.isFile()) {
            BufferedReader br = new BufferedReader(
                    new InputStreamReader(new FileInputStream(out), "UTF-8"));
            try {
                String line;
                while ((line = br.readLine()) != null) {
                    if (line.trim().isEmpty()) continue;
                    /* Keep #HttpOnly_ DATA lines (the IG sessionid lives
                       there) — only real header comments are dropped.
                       Dropping them silently destroyed the IG login. */
                    if (line.startsWith("#") && !line.startsWith("#HttpOnly_")) continue;
                    String[] f = line.split("\t");
                    if (f.length < 7) continue;
                    String d = f[0];
                    if (d.equals(host) || d.equals("." + host) || d.endsWith("." + host)) continue;
                    keep.add(line);
                }
            } finally { br.close(); }
        }
        CookieManager.getInstance().flush();
        /* Atomic rewrite: a reader (the engine) must never see a truncated
           half-written cookie file — write temp, then rename over. */
        File tmpOut = new File(out.getParentFile(), out.getName() + ".tmp");
        Writer w = new OutputStreamWriter(new FileOutputStream(tmpOut), "UTF-8");
        try {
            w.write("# Netscape HTTP Cookie File\n# Reel Mobile - browser session\n");
            for (String k : keep) w.write(k + "\n");
            String dom = host.startsWith("www.") ? host.substring(4) : host;
            for (String part : cookieHeader.split(";")) {
                String kv = part.trim();
                if (kv.isEmpty()) continue;
                int eq = kv.indexOf('=');
                if (eq <= 0) continue;
                w.write("." + dom + "\tTRUE\t/\tTRUE\t2147483647\t"
                        + kv.substring(0, eq) + "\t" + kv.substring(eq + 1) + "\n");
            }
        } finally { w.close(); }
        if (!tmpOut.renameTo(out)) {
            out.delete();
            tmpOut.renameTo(out);
        }
    }

    /** Direct file link -> system DownloadManager, carrying Referer + Cookie + UA. */
    private void downloadViaManager(String url, String userAgent, String contentDisposition,
            String mimeType, long contentLength) {
        if (url == null || url.isEmpty()) return;
        try {
            DownloadManager.Request r = new DownloadManager.Request(Uri.parse(url));
            String ua = (userAgent != null && !userAgent.isEmpty())
                    ? userAgent : web.getSettings().getUserAgentString();
            r.addRequestHeader("User-Agent", ua);
            String ref = web.getUrl();
            if (ref != null && ref.startsWith("http")) r.addRequestHeader("Referer", ref);
            String ck = CookieManager.getInstance().getCookie(url);
            if (ck != null && !ck.isEmpty()) r.addRequestHeader("Cookie", ck);
            if (mimeType != null && !mimeType.isEmpty()) r.setMimeType(mimeType);
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            r.setTitle(name);
            r.setDescription("Reel");
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            dm.enqueue(r);
            toast("Yuklash boshlandi: " + name);
        } catch (Exception ex) {
            toast("Yuklab bo'lmadi: " + ex.getMessage());
        }
    }

    /** evaluateJavascript returns a JSON-encoded string ("..." with quotes/escapes). */
    private static String unquote(String v) {
        if (v == null || v.equals("null")) return null;
        if (v.length() >= 2 && v.charAt(0) == '"' && v.charAt(v.length() - 1) == '"') {
            v = v.substring(1, v.length() - 1)
                 .replace("\\\"", "\"").replace("\\\\", "\\")
                 .replace("\\/", "/").replace("\\n", "").replace("\\r", "");
        }
        return v.trim();
    }

    private void toast(String m) { Toast.makeText(this, m, Toast.LENGTH_LONG).show(); }

    private TextView pill(String text, int bg, int fg, int h) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(fg);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        t.setGravity(Gravity.CENTER);
        t.setPadding(dp(18), 0, dp(18), 0);
        t.setBackground(round(bg, dp(h / 2)));
        return t;
    }

    private GradientDrawable round(int color, int radius) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radius);
        return g;
    }

    private static String esc(String s) {
        return s == null ? "" : s.replace("\\", "\\\\").replace("\"", "\\\"");
    }
    private static String shortUrl(String u) {
        return u.length() > 52 ? u.substring(0, 51) + "…" : u;
    }
    private int dp(float v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }
}
