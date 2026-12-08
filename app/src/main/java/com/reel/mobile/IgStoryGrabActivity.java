package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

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
 */
public class IgStoryGrabActivity extends Activity {

    private WebView web;
    private final Set<String> found = new LinkedHashSet<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean finished = false;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        String url = getIntent() != null ? getIntent().getStringExtra("url") : null;
        if (url == null || url.isEmpty()) { finish(); return; }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(null, true);

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString("Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 "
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

            @Override
            public void onPageFinished(WebView view, String u) {
                // Two DOM passes: the story viewer hydrates async.
                main.postDelayed(() -> collectFromDom(view, false), 2500);
                main.postDelayed(() -> collectFromDom(view, true), 7000);
            }
        });
        setContentView(web);
        web.loadUrl(url);
        main.postDelayed(() -> finishWithResult(), 16000);
    }

    private void sniff(Uri uri) {
        if (uri == null) return;
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();
        if (!(host.endsWith("cdninstagram.com") || host.endsWith("fbcdn.net"))) return;
        String p = uri.getPath() == null ? "" : uri.getPath().toLowerCase();
        if (p.endsWith(".mp4") || p.endsWith(".jpg") || p.endsWith(".jpeg")
                || p.endsWith(".png") || p.endsWith(".webp")) {
            synchronized (found) { found.add(uri.toString()); }
        }
    }

    private void collectFromDom(final WebView view, final boolean last) {
        if (finished || web == null) return;
        try {
            view.evaluateJavascript(
                    "(function(){var out=[];var push=function(u){if(u&&/cdninstagram|fbcdn/.test(u))out.push(u);};"
                    + "document.querySelectorAll('video').forEach(function(v){push(v.currentSrc||v.src);push(v.poster);});"
                    + "document.querySelectorAll('img').forEach(function(i){push(i.currentSrc||i.src);});"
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
