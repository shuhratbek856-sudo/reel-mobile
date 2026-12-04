package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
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

import java.util.LinkedHashSet;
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
        s.setUserAgentString("Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36");
        web.setWebChromeClient(new WebChromeClient());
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
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String u = req.getUrl().toString();
                if (u.startsWith("http")) { view.loadUrl(u); return true; }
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
            fire("/api/download", "{\"url\":\"" + esc(page) + "\",\"preset\":\"best\",\"opts\":{}}");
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

    private void addMedia(String url) {
        if (url == null) return;
        String u = url.toLowerCase();
        // only direct downloadable files; skip DASH single streams (they break without merge)
        boolean hit = u.matches(".*\\.(mp4|webm|mkv|m4v|mov|mp3|m4a|aac|flac|ogg|opus|wav)([?#].*)?$")
                || u.contains(".m3u8") || u.contains(".mpd");
        if (hit && !found.contains(url)) {
            found.add(url);
            main.post(this::renderFound);
        }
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
        for (final String url : found) {
            i++;
            final int idx = i;
            TextView row = new TextView(this);
            row.setText(idx + ".  " + shortUrl(url));
            row.setTextColor(TXT);
            row.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            row.setPadding(dp(6), dp(10), dp(6), dp(10));
            row.setOnClickListener(v -> fire("/api/download",
                    "{\"url\":\"" + esc(url) + "\",\"preset\":\"best\",\"opts\":{}}"));
            list.addView(row, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }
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
                byte[] buf = new byte[4096]; int n;
                while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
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
