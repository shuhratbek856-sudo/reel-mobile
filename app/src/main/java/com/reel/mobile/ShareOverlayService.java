package com.reel.mobile;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * A tiny floating card shown over the app the user shared from (Instagram...).
 * It talks straight to the on-device server (127.0.0.1:PORT) - no WebView needed.
 * Feedback is drawn INSIDE the card (a status line), because Android suppresses
 * Toasts from a background app - the card is already on screen, so it is always
 * visible. Video/Audio jobs are polled so the user sees real progress.
 */
public class ShareOverlayService extends Service {

    private WindowManager wm;
    private View card;
    private TextView statusView;
    private String baseUrl = "http://127.0.0.1:8787";
    private String link = "";
    private final Handler main = new Handler(Looper.getMainLooper());

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.hasExtra("url")) {
            link = intent.getStringExtra("url");
            int port = intent.getIntExtra("port", 8787);
            baseUrl = "http://127.0.0.1:" + port;
            if (link == null) link = "";
            if (card != null) { try { wm.removeView(card); } catch (Exception ignored) {} card = null; }
            show();
        }
        return START_STICKY;
    }

    private int dp(float v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v,
                getResources().getDisplayMetrics());
    }

    private void show() {
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        if (wm == null) { stopSelf(); return; }

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#1c1e28"));
        bg.setCornerRadius(dp(18));
        bg.setStroke(dp(1), Color.parseColor("#2b2c36"));
        root.setBackground(bg);
        root.setPadding(dp(14), dp(12), dp(14), dp(12));

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(this);
        title.setText("Reel — yuklab olish");
        title.setTextColor(Color.parseColor("#f5f5f8"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        head.addView(title, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        Button x = new Button(this);
        x.setText("✕");
        x.setTextColor(Color.parseColor("#a2a3b1"));
        x.setBackgroundColor(Color.TRANSPARENT);
        x.setMinWidth(dp(36)); x.setMinimumWidth(dp(36)); x.setMinHeight(dp(36));
        x.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { stopSelf(); } });
        head.addView(x);
        root.addView(head);

        TextView linkView = new TextView(this);
        linkView.setText(link);
        linkView.setTextColor(Color.parseColor("#8c8e9b"));
        linkView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        linkView.setMaxLines(1);
        linkView.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        root.addView(linkView);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(10), 0, 0);
        addPick(row, "Video", "video");
        addPick(row, "Audio", "audio");
        addPick(row, "Rasm", "photos");
        addPick(row, "Hikoya", "stories");
        root.addView(row);

        statusView = new TextView(this);
        statusView.setText("Turini tanlang");
        statusView.setTextColor(Color.parseColor("#a2a3b1"));
        statusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        sp.topMargin = dp(10);
        root.addView(statusView, sp);

        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        lp.y = dp(64);
        lp.width = Math.min(dp(360), Math.max(dp(240),
                getResources().getDisplayMetrics().widthPixels - dp(24)));

        card = root;
        try {
            wm.addView(card, lp);
        } catch (Exception e) {
            card = null;
            stopSelf();
        }
    }

    private void addPick(LinearLayout row, final String label, final String mode) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(Color.parseColor("#f5f5f8"));
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        b.setPadding(dp(4), 0, dp(4), 0);
        GradientDrawable bb = new GradientDrawable();
        bb.setColor(Color.parseColor("#2b2d38"));
        bb.setCornerRadius(dp(10));
        b.setBackground(bb);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        lp.leftMargin = dp(4); lp.rightMargin = dp(4);
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onPick(mode); } });
        row.addView(b, lp);
    }

    private void setStatus(final String text) {
        main.post(new Runnable() {
            @Override public void run() { if (statusView != null) statusView.setText(text); }
        });
    }

    private void onPick(final String mode) {
        final String url = link;
        setStatus("Boshlanmoqda…");
        new Thread(new Runnable() {
            @Override public void run() {
                if ("photos".equals(mode) || "stories".equals(mode)) {
                    String msg = firePhotos(url, mode);
                    setStatus(msg);
                    if (msg.startsWith("✓")) main.postDelayed(closeRunnable, 2500);
                    return;
                }
                // video / audio: enqueue, then poll the job so progress shows in the card
                JSONObject j = enqueue(url, mode);
                if (j == null) { setStatus("✕ Server javob bermadi — ilovani bir marta oching"); return; }
                String jobId = j.optString("jobId", null);
                if (jobId == null) {
                    setStatus(describe(j));   // show the REAL reason, not a generic failure
                    return;
                }
                pollJob(jobId);
            }
        }).start();
    }

    /** Turn a server error response into a clear Uzbek line. */
    private static String describe(JSONObject j) {
        String err = j.optString("error", "");
        if (j.optBoolean("duplicate")) return "● Bu allaqachon kutubxonada";
        if (err.isEmpty()) return "✕ Yuklab bo'lmadi";
        String low = err.toLowerCase();
        if (low.contains("login") || low.contains("cookie") || low.contains("private")
                || low.contains("403") || low.contains("account")) {
            return "✕ " + err + " — Instagram bo'lsa, avval ilovada 'Kirish' qiling";
        }
        return "✕ " + err;
    }

    private final Runnable closeRunnable = new Runnable() {
        @Override public void run() { stopSelf(); }
    };

    /** Poll /api/progress until the job settles; render status in the card. */
    private void pollJob(String jobId) {
        for (int i = 0; i < 600; i++) {
            JSONObject p = getJson("/api/progress?job=" + jobId);
            if (p == null) { setStatus("✕ Holat olinmadi"); return; }
            String st = p.optString("status", "");
            if ("downloading".equals(st) || "queued".equals(st) || "processing".equals(st)) {
                double pct = p.optDouble("percent", -1);
                setStatus(pct >= 0 ? ("● " + Math.round(pct) + "%") : "● Yuklanmoqda…");
            } else if ("done".equals(st)) {
                setStatus("✓ Tayyor: " + shortName(p.optString("file", p.optString("title", ""))));
                main.postDelayed(closeRunnable, 2500);
                return;
            } else if ("cancelled".equals(st)) {
                setStatus("○ Bekor qilindi"); return;
            } else if ("error".equals(st)) {
                setStatus("✕ " + p.optString("error", "xato")); return;
            }
            try { Thread.sleep(1000); } catch (InterruptedException e) { return; }
        }
    }

    private static String shortName(String s) {
        if (s == null) return "";
        int slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        if (slash >= 0) s = s.substring(slash + 1);
        return s.length() > 26 ? s.substring(0, 25) + "…" : s;
    }

    /** POST /api/download; returns the parsed server response (or null if unreachable). */
    private JSONObject enqueue(String url, String mode) {
        String preset = "audio".equals(mode) ? "mp3" : "best";
        String body = "{\"url\":\"" + esc(url) + "\",\"preset\":\"" + preset + "\",\"opts\":{}}";
        return postJson("/api/download", body);
    }

    /** photos/stories are synchronous; returns a short Uzbek result line. */
    private String firePhotos(String url, String mode) {
        String body = "{\"url\":\"" + esc(url) + "\",\"kind\":\"" + mode + "\"}";
        JSONObject j = postJson("/api/photos", body);
        if (j == null) return "✕ Server javob bermadi — ilovani bir marta oching";
        if (j.optBoolean("ok")) return "✓ " + j.optInt("count") + " ta saqlandi";
        return "✕ " + j.optString("error", "topilmadi");
    }

    // ---- tiny HTTP helpers ---------------------------------------------------

    private JSONObject getJson(String path) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(baseUrl + path).openConnection();
            c.setConnectTimeout(8000); c.setReadTimeout(8000);
            return new JSONObject(readAll(c.getInputStream()));
        } catch (Exception e) { return null; }
    }

    private JSONObject postJson(String path, String body) {
        try {
            HttpURLConnection c = (HttpURLConnection) new URL(baseUrl + path).openConnection();
            c.setRequestMethod("POST");
            c.setRequestProperty("Content-Type", "application/json");
            c.setConnectTimeout(8000);
            c.setReadTimeout(path.equals("/api/photos") ? 120000 : 20000);
            c.setDoOutput(true);
            OutputStream os = c.getOutputStream();
            os.write(body.getBytes("UTF-8")); os.close();
            InputStream in = c.getResponseCode() >= 400 ? c.getErrorStream() : c.getInputStream();
            String resp = readAll(in);
            return new JSONObject(resp == null || resp.isEmpty() ? "{}" : resp);
        } catch (Exception e) { return null; }
    }

    private static String esc(String s) {
        return s == null ? "" : s.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] buf = new byte[4096]; int n;
        while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
        in.close();
        return o.toString("UTF-8");
    }

    @Override public void onDestroy() {
        if (wm != null && card != null) { try { wm.removeView(card); } catch (Exception ignored) {} }
        card = null;
        super.onDestroy();
    }
}
