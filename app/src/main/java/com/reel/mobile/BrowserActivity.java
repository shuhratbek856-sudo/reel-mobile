package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.LinkedHashSet;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * A tiny in-app browser. It watches the page's network traffic and collects
 * media URLs (video/audio/HLS), so the user can open ANY site and grab what it
 * plays - not only paste links. Tapping a found item hands it to the on-device
 * server (/api/download), which is the same engine the rest of the app uses.
 */
public class BrowserActivity extends Activity {

    private static final Pattern MEDIA = Pattern.compile(
            "\\.(mp4|webm|mkv|m4v|mov|mp3|m4a|aac|flac|ogg|opus|wav|ts|m3u8)([?#]|$)",
            Pattern.CASE_INSENSITIVE);

    private WebView web;
    private EditText urlBar;
    private LinearLayout list;
    private TextView countView;
    private final Set<String> found = new LinkedHashSet<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private int serverPort = 8787;

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().setStatusBarColor(Color.parseColor("#14161f"));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#14161f"));

        // URL bar row
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setPadding(dp(10), dp(8), dp(10), dp(4));
        urlBar = new EditText(this);
        urlBar.setHint("Sayt yoki qidiruv…");
        urlBar.setTextColor(Color.parseColor("#f5f5f8"));
        urlBar.setHintTextColor(Color.parseColor("#8c8e9b"));
        urlBar.setSingleLine(true);
        urlBar.setBackgroundColor(Color.parseColor("#1c1e28"));
        bar.addView(urlBar, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button go = mkBtn("Borish");
        go.setOnClickListener(v -> navigate(urlBar.getText().toString()));
        bar.addView(go);
        root.addView(bar);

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
            @Override public void onLoadResource(WebView view, String url) {
                if (url != null && MEDIA.matcher(url).find() && !found.contains(url)) {
                    found.add(url);
                    main.post(BrowserActivity.this::renderFound);
                }
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String u = req.getUrl().toString();
                if (u.startsWith("http")) { view.loadUrl(u); return true; }
                return true;
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // found-media drawer
        LinearLayout drawer = new LinearLayout(this);
        drawer.setOrientation(LinearLayout.VERTICAL);
        drawer.setBackgroundColor(Color.parseColor("#1c1e28"));
        drawer.setPadding(dp(12), dp(8), dp(12), dp(8));
        LinearLayout dh = new LinearLayout(this);
        dh.setOrientation(LinearLayout.HORIZONTAL);
        dh.setGravity(Gravity.CENTER_VERTICAL);
        countView = new TextView(this);
        countView.setText("Topilgan media: 0");
        countView.setTextColor(Color.parseColor("#f5f5f8"));
        dh.addView(countView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button close = mkBtn("Yopish");
        close.setOnClickListener(v -> finish());
        dh.addView(close);
        drawer.addView(dh);
        ScrollView sc = new ScrollView(this);
        list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        sc.addView(list);
        drawer.addView(sc, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(150)));
        root.addView(drawer);

        setContentView(root);
        String first = getIntent() != null ? getIntent().getStringExtra("url") : null;
        navigate(first != null && !first.isEmpty() ? first : "https://www.google.com");
    }

    private void navigate(String raw) {
        String u = raw == null ? "" : raw.trim();
        if (u.isEmpty()) return;
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            if (u.contains(".") && !u.contains(" ")) u = "https://" + u;
            else u = "https://www.google.com/search?q=" + android.net.Uri.encode(u);
        }
        urlBar.setText(u);
        web.loadUrl(u);
    }

    private void renderFound() {
        countView.setText("Topilgan media: " + found.size());
        list.removeAllViews();
        int i = 0;
        for (final String url : found) {
            i++;
            final int idx = i;
            Button row = new Button(this);
            row.setText(idx + ".  " + shortUrl(url));
            row.setAllCaps(false);
            row.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
            row.setTextColor(Color.parseColor("#f5f5f8"));
            row.setBackgroundColor(Color.TRANSPARENT);
            row.setOnClickListener(v -> grab(url));
            list.addView(row, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        }
    }

    private void grab(String url) {
        Toast.makeText(this, "Yuklashga yuborilmoqda…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                        new java.net.URL("http://127.0.0.1:" + serverPort + "/api/download").openConnection();
                c.setRequestMethod("POST");
                c.setRequestProperty("Content-Type", "application/json");
                c.setDoOutput(true);
                String body = "{\"url\":\"" + url.replace("\\", "\\\\").replace("\"", "\\\"")
                        + "\",\"preset\":\"best\",\"opts\":{}}";
                c.getOutputStream().write(body.getBytes("UTF-8"));
                int code = c.getResponseCode();
                java.io.InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
                java.io.ByteArrayOutputStream o = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096]; int n;
                while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
                String resp = o.toString("UTF-8");
                final String msg = (code == 409) ? "● Allaqachon navbatda"
                        : resp.contains("jobId") ? "✓ Yuklash boshlandi — ilovani oching"
                        : "✕ " + resp;
                main.post(() -> Toast.makeText(BrowserActivity.this, msg, Toast.LENGTH_LONG).show());
            } catch (Exception e) {
                main.post(() -> Toast.makeText(BrowserActivity.this,
                        "✕ Ilovani ochib qayta urinib ko'ring", Toast.LENGTH_LONG).show());
            }
        }).start();
    }

    private Button mkBtn(String t) {
        Button b = new Button(this);
        b.setText(t); b.setAllCaps(false);
        b.setTextColor(Color.parseColor("#f5f5f8"));
        b.setBackgroundColor(Color.parseColor("#2b2d38"));
        return b;
    }

    private static String shortUrl(String u) {
        return u.length() > 60 ? u.substring(0, 59) + "…" : u;
    }

    private int dp(float v) {
        return (int) android.util.TypedValue.applyDimension(
                android.util.TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }
}
