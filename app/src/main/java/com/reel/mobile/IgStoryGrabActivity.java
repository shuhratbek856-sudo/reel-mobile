package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import org.json.JSONArray;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Last-resort Instagram story grabber. When yt-dlp and the IG web APIs both
 * reject the session, this loads the story URL in a real (already logged-in)
 * WebView — the same session IgLoginActivity captured — and sniffs the CDN
 * media URLs the page itself requests, plus DOM video/img sources. URLs are
 * handed back via files/reel/story_urls.json; MainActivity imports them
 * through the embedded server (POST /api/igimport).
 *
 * v4.48.1: hardened against the "kicked out of the app" crash — the WebView is
 * created BEFORE setAcceptThirdPartyCookies (was passing null -> NPE killed the
 * whole process), onCreate is wrapped so any failure returns to the app instead
 * of crashing, and shouldOverrideUrlLoading keeps in-app navigation to http(s)
 * only so an instagram:// or intent:// redirect can never launch another app.
 */
public class IgStoryGrabActivity extends Activity {

    private WebView web;
    private final Set<String> found = new LinkedHashSet<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean finished = false;
    private TextView status;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        try {
            String url = getIntent() != null ? getIntent().getStringExtra("url") : null;
            if (url == null || url.isEmpty()) { setResult(RESULT_CANCELED); finish(); return; }

            // Build a simple header + webview so the user is never staring at a
            // black void and always knows the app is still working.
            LinearLayout root = new LinearLayout(this);
            root.setOrientation(LinearLayout.VERTICAL);
            root.setBackgroundColor(Color.parseColor("#0b0b0d"));
            int pad = dp(14);
            status = new TextView(this);
            status.setText("Hikoya olinmoqda…");
            status.setTextColor(Color.parseColor("#e6e6e6"));
            status.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            status.setPadding(pad, dp(12), pad, dp(6));
            ProgressBar pb = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
            pb.setIndeterminate(true);
            pb.setPadding(pad, 0, pad, dp(6));
            root.addView(status);
            root.addView(pb);

            // Create the WebView FIRST, then hand it to the cookie manager.
            web = new WebView(this);
            try {
                CookieManager cm = CookieManager.getInstance();
                cm.setAcceptCookie(true);
                cm.setAcceptThirdPartyCookies(web, true);
            } catch (Throwable ignored) { /* older engines: best effort */ }

            WebSettings s = web.getSettings();
            s.setJavaScriptEnabled(true);
            s.setDomStorageEnabled(true);
            s.setMediaPlaybackRequiresUserGesture(false);
            s.setUserAgentString("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36");
            s.setUseWideViewPort(true);
            s.setLoadWithOverviewMode(true);

            web.setWebChromeClient(new WebChromeClient());
            web.setWebViewClient(new WebViewClient() {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                    sniff(req.getUrl());
                    return super.shouldInterceptRequest(view, req);
                }

                // Keep navigation inside the WebView: only http(s) loads. Any
                // instagram://, intent://, market://, fb:// … is swallowed so the
                // OS never launches another app (the "kicked out" symptom).
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                    Uri u = req.getUrl();
                    String scheme = u == null || u.getScheme() == null ? "" : u.getScheme().toLowerCase();
                    if ("http".equals(scheme) || "https".equals(scheme)) return false;
                    return true; // consume everything else
                }

                @Override
                public void onReceivedError(WebView view, int code, String desc, String failingUrl) {
                    main.post(() -> finishWithResult());
                }

                @Override
                public void onPageFinished(WebView view, String u) {
                    // Two DOM passes: the story viewer hydrates async.
                    main.postDelayed(() -> collectFromDom(view, false), 2500);
                    main.postDelayed(() -> collectFromDom(view, true), 7000);
                }
            });
            LinearLayout.LayoutParams wlp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f);
            root.addView(web, wlp);
            setContentView(root);
            web.loadUrl(url);
            main.postDelayed(() -> finishWithResult(), 16000);
        } catch (Throwable t) {
            // Never let a grabber failure take down the whole app.
            try { setResult(RESULT_CANCELED); } catch (Throwable ignored) {}
            finish();
        }
    }

    private int dp(float v) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private void sniff(Uri uri) {
        if (uri == null) return;
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();
        if (!(host.endsWith("cdninstagram.com") || host.endsWith("fbcdn.net"))) return;
        String p = uri.getPath() == null ? "" : uri.getPath().toLowerCase();
        if (p.endsWith(".mp4") || p.endsWith(".jpg") || p.endsWith(".jpeg")
                || p.endsWith(".png") || p.endsWith(".webp")
                || p.endsWith(".mpd") || p.endsWith(".m3u8")) {
            synchronized (found) { found.add(uri.toString()); }
        }
    }

    private void collectFromDom(final WebView view, final boolean last) {
        if (finished || view == null) return;
        try {
            view.evaluateJavascript(
                    "(function(){var out=[];var push=function(u){if(u&&/cdninstagram|fbcdn/.test(u))out.push(u);};"
                    + "document.querySelectorAll('video').forEach(function(v){push(v.currentSrc||v.src);push(v.poster);});"
                    + "document.querySelectorAll('img').forEach(function(i){push(i.currentSrc||i.src);});"
                    + "try{performance.getEntriesByType('resource').forEach(function(r){push(r.name);});}catch(e){}"
                    + "return JSON.stringify(out);})()",
                    result -> {
                        try {
                            if (result != null && !result.equals("null")) {
                                JSONArray arr = new JSONArray(result);
                                synchronized (found) {
                                    for (int i = 0; i < arr.length() && found.size() < 50; i++) {
                                        String u = arr.optString(i, "");
                                        if (!u.isEmpty()) found.add(u);
                                    }
                                }
                            }
                        } catch (Exception ignored) {}
                        int n;
                        synchronized (found) { n = found.size(); }
                        if (last || n > 0) finishWithResult();
                    });
        } catch (Throwable ignored) {
            if (last) finishWithResult();
        }
    }

    private void finishWithResult() {
        if (finished) return;
        finished = true;
        List<String> urls;
        synchronized (found) { urls = new ArrayList<>(found); }
        try {
            File dir = new File(getFilesDir(), "reel");
            dir.mkdirs();
            File out = new File(dir, "story_urls.json");
            OutputStreamWriter w = new OutputStreamWriter(new FileOutputStream(out), "UTF-8");
            w.write(new JSONArray(urls).toString());
            w.close();
        } catch (Exception ignored) {}
        setResult(urls.isEmpty() ? RESULT_CANCELED : RESULT_OK);
        finish();
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        if (web != null) {
            try { web.destroy(); } catch (Throwable ignored) {}
            web = null;
        }
        super.onDestroy();
    }
}
