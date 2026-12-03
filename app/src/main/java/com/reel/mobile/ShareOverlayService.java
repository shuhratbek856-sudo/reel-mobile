package com.reel.mobile;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.IBinder;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.LayoutInflater;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * A tiny floating card shown over the app the user shared from (Instagram...).
 * It talks straight to the on-device server (127.0.0.1:PORT) so no WebView or
 * full activity is needed. The user taps Video / Audio / Rasm / Hikoya and the
 * download starts; the card can be dismissed with X.
 */
public class ShareOverlayService extends Service {

    private WindowManager wm;
    private View card;
    private String baseUrl = "http://127.0.0.1:8787";

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || card != null) return START_NOT_STICKY;
        String url = intent.getStringExtra("url");
        int port = intent.getIntExtra("port", 8787);
        if (url == null) url = "";
        baseUrl = "http://127.0.0.1:" + port;
        show(url);
        return START_NOT_STICKY;
    }

    private int dp(float v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v,
                getResources().getDisplayMetrics());
    }

    private void show(final String url) {
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor("#15161c"));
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
        LinearLayout.LayoutParams tpl = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        head.addView(title, tpl);
        Button x = new Button(this);
        x.setText("✕");
        x.setTextColor(Color.parseColor("#a2a3b1"));
        x.setBackgroundColor(Color.TRANSPARENT);
        x.setMinWidth(dp(36)); x.setMinimumWidth(dp(36)); x.setMinHeight(dp(36));
        x.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { stopSelf(); } });
        head.addView(x);
        root.addView(head);

        TextView link = new TextView(this);
        link.setText(url);
        link.setTextColor(Color.parseColor("#8c8e9b"));
        link.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        link.setMaxLines(1);
        link.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        root.addView(link);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(10), 0, 0);
        addPick(row, "Video",  new String[]{"video"});
        addPick(row, "Audio",  new String[]{"audio"});
        addPick(row, "Rasm",   new String[]{"photos"});
        addPick(row, "Hikoya", new String[]{"stories"});
        root.addView(row);

        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        lp.y = dp(64);
        lp.x = dp(12);
        lp.width = Math.min(dp(360), wm.getDefaultDisplay().getWidth() - dp(24));

        card = root;
        try { wm.addView(card, lp); }
        catch (Exception e) { Toast.makeText(this, "Overlay ochilmadi", Toast.LENGTH_SHORT).show(); stopSelf(); }
    }

    private void addPick(LinearLayout row, final String label, final String[] mode) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(Color.parseColor("#f5f5f8"));
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        b.setPadding(dp(4), 0, dp(4), 0);
        GradientDrawable bb = new GradientDrawable();
        bb.setColor(Color.parseColor("#23242c"));
        bb.setCornerRadius(dp(10));
        b.setBackground(bb);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        lp.leftMargin = dp(4); lp.rightMargin = dp(4);
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onPick(mode[0]); } });
        row.addView(b, lp);
    }

    private void onPick(final String mode) {
        final String url = ((TextView) ((LinearLayout) card).getChildAt(1)).getText().toString();
        Toast.makeText(this, "Boshlanmoqda…", Toast.LENGTH_SHORT).show();
        new Thread(new Runnable() {
            @Override public void run() {
                final String msg = fire(url, mode);
                mainHandler.post(new Runnable() {
                    @Override public void run() {
                        Toast.makeText(ShareOverlayService.this, msg, Toast.LENGTH_LONG).show();
                        if (msg.startsWith("✓")) stopSelf();
                    }
                });
            }
        }).start();
    }

    private final android.os.Handler mainHandler = new android.os.Handler(getMainLooper());

    /** One POST to the local engine. Returns a short Uzbek result line. */
    private String fire(String url, String mode) {
        try {
            String path, body;
            if ("photos".equals(mode) || "stories".equals(mode)) {
                path = "/api/photos";
                body = "{\"url\":\"" + esc(url) + "\",\"kind\":\"" + mode + "\"}";
            } else {
                path = "/api/download";
                String preset = "audio".equals(mode) ? "mp3" : "best";
                body = "{\"url\":\"" + esc(url) + "\",\"preset\":\"" + preset + "\",\"opts\":{}}";
            }
            HttpURLConnection c = (HttpURLConnection) new URL(baseUrl + path).openConnection();
            c.setRequestMethod("POST");
            c.setRequestProperty("Content-Type", "application/json");
            c.setConnectTimeout(8000); c.setReadTimeout(mode.equals("photos") || mode.equals("stories") ? 120000 : 15000);
            c.setDoOutput(true);
            OutputStream os = c.getOutputStream();
            os.write(body.getBytes("UTF-8")); os.close();
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String resp = readAll(in);
            JSONObject j = new JSONObject(resp == null || resp.isEmpty() ? "{}" : resp);
            if (code == 409) return "● Bu allaqachon navbatda";
            if ("video".equals(mode) || "audio".equals(mode)) {
                if (j.has("jobId")) return "✓ Yuklash boshlandi";
                return "✕ " + j.optString("error", "xato");
            }
            if (j.optBoolean("ok")) return "✓ " + j.optInt("count") + " ta saqlandi";
            return "✕ " + j.optString("error", "topilmadi");
        } catch (Exception e) {
            return "✕ Server javob bermadi (ilovani oching)";
        }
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
