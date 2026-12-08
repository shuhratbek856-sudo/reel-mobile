package com.reel.mobile;

import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.animation.AccelerateDecelerateInterpolator;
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
 * A polished floating mini-window shown over the app the user shared from.
 * Talks straight to the on-device server (127.0.0.1:PORT). It has clear visual
 * STAGES - choose -> progress (ring %) -> success (check) / error - all drawn
 * inside the card (Android suppresses toasts for background apps). Draggable,
 * scale-in animated.
 */
public class ShareOverlayService extends Service {

    private static final int STAGE_CHOOSE = 0, STAGE_WORK = 1, STAGE_DONE = 2, STAGE_ERR = 3;

    private WindowManager wm;
    private View card;
    private WindowManager.LayoutParams lp;
    private String baseUrl = "http://127.0.0.1:8787";
    private String link = "";

    private LinearLayout chooseBox, workBox, resultBox;
    private Ring ring;
    private TextView workLabel, resultTitle, resultSub;
    private Button actRetry, actOpen;
    private int stage = STAGE_CHOOSE;
    private volatile boolean cancelled = false;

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
    private int sp(float v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, v,
                getResources().getDisplayMetrics());
    }

    private void show() {
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        if (wm == null) { stopSelf(); return; }
        cancelled = false;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{Color.parseColor("#262833"), Color.parseColor("#171821")});
        bg.setCornerRadius(dp(26));
        bg.setStroke(dp(2), Color.parseColor("#3b3d4a"));
        root.setBackground(bg);
        root.setPadding(dp(20), dp(16), dp(20), dp(18));
        root.setElevation(dp(14));

        // header (drag handle)
        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView mark = new TextView(this);
        mark.setText("R");
        mark.setTextColor(Color.WHITE);
        mark.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        mark.setTypeface(null, android.graphics.Typeface.BOLD);
        mark.setGravity(Gravity.CENTER);
        GradientDrawable markBg = new GradientDrawable(
                GradientDrawable.Orientation.BL_TR,
                new int[]{Color.parseColor("#ff4d6d"), Color.parseColor("#ff8a5b")});
        markBg.setCornerRadius(dp(11));
        mark.setBackground(markBg);
        head.addView(mark, new LinearLayout.LayoutParams(dp(32), dp(32)));
        TextView title = new TextView(this);
        title.setText("Reel — yuklab olish");
        title.setTextColor(Color.parseColor("#f5f5f8"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        LinearLayout.LayoutParams tl = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        tl.leftMargin = dp(10);
        head.addView(title, tl);
        Button x = pillButton("✕", Color.parseColor("#2b2d38"), Color.parseColor("#a2a3b1"));
        x.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { stopSelf(); } });
        head.addView(x);
        root.addView(head);
        makeDraggable(head, root);

        TextView linkView = new TextView(this);
        linkView.setText(link);
        linkView.setTextColor(Color.parseColor("#8c8e9b"));
        linkView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        linkView.setMaxLines(1);
        linkView.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        LinearLayout.LayoutParams llp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        llp.topMargin = dp(8);
        root.addView(linkView, llp);

        // CHOOSE stage
        chooseBox = new LinearLayout(this);
        chooseBox.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams cblp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cblp.topMargin = dp(16);
        addPick(chooseBox, "Video", "video");
        addPick(chooseBox, "Audio", "audio");
        addPick(chooseBox, "Rasm", "photos");
        addPick(chooseBox, "Hikoya", "stories");
        root.addView(chooseBox, cblp);

        // WORK stage
        workBox = new LinearLayout(this);
        workBox.setOrientation(LinearLayout.VERTICAL);
        workBox.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout.LayoutParams wlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        wlp.topMargin = dp(16);
        ring = new Ring(this);
        ring.setId(0);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(dp(128), dp(128));
        rlp.gravity = Gravity.CENTER_HORIZONTAL;
        workBox.addView(ring, rlp);
        workLabel = new TextView(this);
        workLabel.setText("Yuklanmoqda…");
        workLabel.setTextColor(Color.parseColor("#f5f5f8"));
        workLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        LinearLayout.LayoutParams wllp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        wllp.topMargin = dp(12); wllp.gravity = Gravity.CENTER_HORIZONTAL;
        workBox.addView(workLabel, wllp);
        Button cancel = pillButton("Bekor qilish", Color.parseColor("#2b2d38"), Color.parseColor("#a2a3b1"));
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { cancelled = true; stopSelf(); } });
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        clp.topMargin = dp(12); clp.gravity = Gravity.CENTER_HORIZONTAL;
        workBox.addView(cancel, clp);
        workBox.setVisibility(View.GONE);
        root.addView(workBox, wlp);

        // RESULT stage (done / error)
        resultBox = new LinearLayout(this);
        resultBox.setOrientation(LinearLayout.VERTICAL);
        resultBox.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout.LayoutParams rblp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rblp.topMargin = dp(16);
        resultTitle = new TextView(this);
        resultTitle.setTextColor(Color.parseColor("#f5f5f8"));
        resultTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        resultTitle.setTypeface(null, android.graphics.Typeface.BOLD);
        resultTitle.setGravity(Gravity.CENTER);
        resultBox.addView(resultTitle, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        resultSub = new TextView(this);
        resultSub.setTextColor(Color.parseColor("#a2a3b1"));
        resultSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        resultSub.setGravity(Gravity.CENTER);
        resultSub.setMaxLines(3);
        LinearLayout.LayoutParams rslp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rslp.topMargin = dp(6);
        resultBox.addView(resultSub, rslp);
        LinearLayout rrow = new LinearLayout(this);
        rrow.setOrientation(LinearLayout.HORIZONTAL);
        rrow.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams rrlp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        rrlp.topMargin = dp(14);
        actOpen = pillButton("Kutubxona", Color.parseColor("#ececf1"), Color.parseColor("#17171d"));
        actOpen.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { openApp(); } });
        rrow.addView(actOpen);
        actRetry = pillButton("Qayta urinish", Color.parseColor("#2b2d38"), Color.parseColor("#a2a3b1"));
        actRetry.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { toStage(STAGE_CHOOSE); }
        });
        actRetry.setVisibility(View.GONE);
        rrow.addView(actRetry, ml(dp(10), 0, 0, 0));
        resultBox.addView(rrow, rrlp);
        resultBox.setVisibility(View.GONE);
        root.addView(resultBox, rblp);

        lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        int sbh = 0;
        int sbid = getResources().getIdentifier("status_bar_height", "dimen", "android");
        if (sbid > 0) sbh = getResources().getDimensionPixelSize(sbid);
        lp.y = sbh + dp(12);
        lp.width = Math.min(dp(420), Math.max(dp(300),
                getResources().getDisplayMetrics().widthPixels - dp(28)));

        card = root;
        try {
            wm.addView(card, lp);
            // scale-in "wow"
            card.setScaleX(0.85f); card.setScaleY(0.85f); card.setAlpha(0f);
            card.animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(260)
                    .setInterpolator(new AccelerateDecelerateInterpolator()).start();
        } catch (Exception e) { card = null; stopSelf(); }
    }

    private LinearLayout.LayoutParams ml(int l, int t, int r, int b) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        p.setMargins(l, t, r, b); return p;
    }

    private Button pillButton(String text, int bgc, int tc) {
        Button b = new Button(this);
        b.setText(text); b.setAllCaps(false); b.setTextColor(tc);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        b.setPadding(dp(16), dp(10), dp(16), dp(10));
        GradientDrawable bb = new GradientDrawable();
        bb.setColor(bgc); bb.setCornerRadius(dp(20));
        b.setBackground(bb);
        return b;
    }

    private void addPick(LinearLayout row, final String label, final String mode) {
        Button b = new Button(this);
        b.setText(label); b.setAllCaps(false);
        b.setTextColor(Color.parseColor("#f5f5f8"));
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        b.setPadding(dp(2), dp(12), dp(2), dp(12));
        GradientDrawable bb = new GradientDrawable();
        bb.setColor(Color.parseColor("#2b2d38")); bb.setCornerRadius(dp(14));
        b.setBackground(bb);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        lp.leftMargin = dp(4); lp.rightMargin = dp(4);
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onPick(mode); } });
        row.addView(b, lp);
    }

    // ---- stage switching -----------------------------------------------------

    private void toStage(int s) {
        stage = s;
        chooseBox.setVisibility(s == STAGE_CHOOSE ? View.VISIBLE : View.GONE);
        workBox.setVisibility(s == STAGE_WORK ? View.VISIBLE : View.GONE);
        resultBox.setVisibility((s == STAGE_DONE || s == STAGE_ERR) ? View.VISIBLE : View.GONE);
        if (card != null) {
            card.animate().cancel();
            card.setAlpha(0.6f);
            card.animate().alpha(1f).setDuration(160).start();
            relayout();
        }
    }

    private void relayout() {
        if (wm != null && card != null && lp != null) {
            try { wm.updateViewLayout(card, lp); } catch (Exception ignored) {}
        }
    }

    private void setWork(String text) {
        main.post(new Runnable() {
            @Override public void run() { if (workLabel != null) workLabel.setText(text); }
        });
    }

    private void setRing(final int pct) {
        main.post(new Runnable() {
            @Override public void run() { if (ring != null) ring.animateTo(pct); }
        });
    }

    private void onPick(final String mode) {
        final String url = link;
        cancelled = false;
        toStage(STAGE_WORK);
        setRing(0);
        setWork("Boshlanmoqda…");
        new Thread(new Runnable() {
            @Override public void run() {
                if ("photos".equals(mode) || "stories".equals(mode)) {
                    setWork("Izlanmoqda…");
                    ring.setIndeterminate(true);
                    String msg = firePhotos(url, mode);
                    if (msg.startsWith("✓")) {
                        int n = msg.replaceAll("[^0-9]", "").isEmpty() ? 0
                                : Integer.parseInt(msg.replaceAll("[^0-9]", ""));
                        main.post(resultRunnable(true, "✓ Tayyor", n + " ta saqlandi", false));
                    } else {
                        main.post(resultRunnable(false, "Xato", stripLead(msg), true));
                    }
                    return;
                }
                JSONObject j = enqueue(url, mode);
                if (j == null) { main.post(resultRunnable(false, "Xato", "Server javob bermadi — ilovani oching", true)); return; }
                String jobId = j.optString("jobId", null);
                if (jobId == null) { main.post(resultRunnable(false, "Xato", describe(j), true)); return; }
                pollJob(jobId);
            }
        }).start();
    }

    private Runnable resultRunnable(final boolean ok, final String title, final String sub, final boolean retry) {
        return new Runnable() {
            @Override public void run() {
                toStage(ok ? STAGE_DONE : STAGE_ERR);
                resultTitle.setText(title);
                resultTitle.setTextColor(ok ? Color.parseColor("#57d9a3") : Color.parseColor("#ff7e89"));
                resultSub.setText(sub);
                actRetry.setVisibility(retry ? View.VISIBLE : View.GONE);
                actOpen.setText(ok ? "Kutubxona" : "Ilovada ochish");
                if (ok) main.postDelayed(closeRunnable, 3200);
            }
        };
    }

    private final Runnable closeRunnable = new Runnable() {
        @Override public void run() { stopSelf(); }
    };

    private static String stripLead(String s) {
        if (s == null) return "";
        return s.replaceFirst("^[✓✕●↓○\\s]+", "").trim();
    }

    private void openApp() {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse("reel://library"));
            i.setPackage(getPackageName());
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            try {
                Intent i = new Intent(this, MainActivity.class);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            } catch (Exception ignored) {}
        }
        stopSelf();
    }

    /** Turn a server error response into a clear Uzbek line. */
    private static String describe(JSONObject j) {
        String err = j.optString("error", "");
        if (j.optBoolean("duplicate")) return "Bu allaqachon kutubxonada";
        if (err.isEmpty()) return "Yuklab bo'lmadi";
        String low = err.toLowerCase();
        if (low.contains("login") || low.contains("cookie") || low.contains("private")
                || low.contains("403") || low.contains("account")) {
            return err + " — Instagram bo'lsa, avval ilovada 'Kirish' qiling";
        }
        return err;
    }

    // ---- HTTP ----------------------------------------------------------------

    private void pollJob(String jobId) {
        ring.setIndeterminate(false);
        for (int i = 0; i < 900; i++) {
            if (cancelled) return;
            JSONObject p = getJson("/api/progress?job=" + jobId);
            if (p == null) { main.post(resultRunnable(false, "Xato", "Holat olinmadi", true)); return; }
            String st = p.optString("status", "");
            if ("downloading".equals(st) || "queued".equals(st) || "processing".equals(st)) {
                double pct = p.optDouble("percent", -1);
                if (pct >= 0) setRing((int) pct);
                setWork("processing".equals(st) ? "Birlashtirilmoqda…" : "Yuklanmoqda…");
            } else if ("done".equals(st)) {
                setRing(100);
                final String f = shortName(p.optString("file", p.optString("title", "")));
                main.post(resultRunnable(true, "✓ Tayyor", f, false));
                return;
            } else if ("cancelled".equals(st)) {
                main.post(resultRunnable(false, "Bekor qilindi", "", true)); return;
            } else if ("error".equals(st)) {
                main.post(resultRunnable(false, "Xato", p.optString("error", "yuklab bo'lmadi"), true)); return;
            }
            try { Thread.sleep(700); } catch (InterruptedException e) { return; }
        }
    }

    private JSONObject enqueue(String url, String mode) {
        String preset = "audio".equals(mode) ? "mp3" : "best";
        String body = "{\"url\":\"" + esc(url) + "\",\"preset\":\"" + preset + "\",\"opts\":{}}";
        return postJson("/api/download", body);
    }

    private String firePhotos(String url, String mode) {
        String body = "{\"url\":\"" + esc(url) + "\",\"kind\":\"" + mode + "\"}";
        JSONObject j = postJson("/api/photos", body);
        if (j == null) return "✕ Server javob bermadi";
        if (j.optBoolean("ok")) return "✓ " + j.optInt("count") + " saqlandi";
        return "✕ " + j.optString("error", "topilmadi");
    }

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
    private static String shortName(String s) {
        if (s == null) return "";
        int slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        if (slash >= 0) s = s.substring(slash + 1);
        return s.length() > 34 ? s.substring(0, 33) + "…" : s;
    }

    // ---- drag ----------------------------------------------------------------

    private void makeDraggable(final View handle, final View whole) {
        handle.setOnTouchListener(new View.OnTouchListener() {
            float dx, dy; boolean moved;
            @Override public boolean onTouch(View v, MotionEvent e) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        dx = e.getRawX() - lp.x; dy = e.getRawY() - lp.y; moved = false; return true;
                    case MotionEvent.ACTION_MOVE:
                        lp.x = (int) (e.getRawX() - dx);
                        lp.y = (int) (e.getRawY() - dy);
                        moved = true;
                        relayout();
                        return true;
                    case MotionEvent.ACTION_UP:
                        return moved; // swallow click if we dragged
                    default: return false;
                }
            }
        });
    }

    @Override public void onDestroy() {
        if (wm != null && card != null) { try { wm.removeView(card); } catch (Exception ignored) {} }
        card = null;
        super.onDestroy();
    }

    /** A determinate progress ring with a big % in the middle. */
    static class Ring extends View {
        private final Paint track = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint arc = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
        private int pct = 0, shown = 0;
        private boolean indeterminate = false;
        private float spin = 0f;
        private ValueAnimator anim;

        Ring(Context c) {
            super(c);
            track.setStyle(Paint.Style.STROKE); track.setStrokeWidth(dp(c, 10));
            track.setColor(Color.parseColor("#2b2d38"));
            arc.setStyle(Paint.Style.STROKE); arc.setStrokeWidth(dp(c, 10));
            arc.setStrokeCap(Paint.Cap.ROUND); arc.setColor(Color.parseColor("#ff4d6d"));
            text.setColor(Color.parseColor("#f5f5f8")); text.setTextAlign(Paint.Align.CENTER);
            text.setTextSize(sp(c, 30)); text.setFakeBoldText(true);
        }
        private static float dp(Context c, float v) {
            return TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, c.getResources().getDisplayMetrics());
        }
        private static float sp(Context c, float v) {
            return TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, v, c.getResources().getDisplayMetrics());
        }
        void setIndeterminate(boolean b) {
            indeterminate = b;
            if (b) {
                if (spinAnim == null) {
                    spinAnim = ObjectAnimator.ofFloat(this, "spin", 0f, 360f);
                    spinAnim.setDuration(1000); spinAnim.setRepeatCount(ValueAnimator.INFINITE);
                    spinAnim.setInterpolator(new android.view.animation.LinearInterpolator());
                }
                spinAnim.start();
            } else if (spinAnim != null) { spinAnim.cancel(); }
            invalidate();
        }
        private ObjectAnimator spinAnim;
        public void setSpin(float s) { spin = s; invalidate(); }
        void animateTo(int target) {
            pct = target;
            if (anim != null) anim.cancel();
            anim = ValueAnimator.ofInt(shown, target).setDuration(300);
            anim.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
                @Override public void onAnimationUpdate(ValueAnimator a) {
                    shown = (int) a.getAnimatedValue(); invalidate();
                }
            });
            anim.start();
        }
        @Override protected void onDraw(Canvas cv) {
            float cx = getWidth() / 2f, cy = getHeight() / 2f;
            float r = Math.min(cx, cy) - dp(getContext(), 8);
            RectF box = new RectF(cx - r, cy - r, cx + r, cy + r);
            cv.drawArc(box, 0, 360, false, track);
            if (indeterminate) {
                cv.drawArc(box, spin, 90, false, arc);
            } else {
                float sweep = 360f * shown / 100f;
                cv.drawArc(box, -90, sweep, false, arc);
                cv.drawText(shown + "%", cx, cy + dp(getContext(), 11), text);
            }
        }
    }
}
