package com.reel.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashSet;
import java.util.Set;

import androidx.core.app.NotificationCompat;

/**
 * Foreground service that keeps the process (and its embedded download server)
 * alive while a download runs, so Android's doze/background limits cannot kill it
 * mid-file. It also owns the "Reel yuklanmoqda" notification. Started from the
 * web layer when a job becomes active and stopped once the queue empties.
 */
public final class KeepAliveService extends Service {
    public static final String CHANNEL = "reel_download";
    private static final int NOTIF_ID = 4815;
    private static volatile int activeCount = 0;
    private final Handler poll = new Handler(Looper.getMainLooper());
    private final Set<String> notified = new HashSet<>();
    private final Runnable pollTick = new Runnable() {
        @Override public void run() {
            try {
                HttpURLConnection c = (HttpURLConnection)
                        new URL("http://127.0.0.1:8787/api/jobs").openConnection();
                c.setConnectTimeout(3000); c.setReadTimeout(3000);
                InputStream in = c.getInputStream();
                ByteArrayOutputStream b = new ByteArrayOutputStream();
                byte[] buf = new byte[4096]; int n;
                while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
                in.close();
                JSONObject j = new JSONObject(new String(b.toByteArray(), "UTF-8"));
                JSONArray arr = j.optJSONArray("jobs");
                if (arr != null) for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.getJSONObject(i);
                    String id = o.optString("id");
                    if ("done".equals(o.optString("status")) && !notified.contains(id)) {
                        notified.add(id);
                        notifyDone(o.optString("title", o.optString("file", "Yuklandi")));
                    }
                }
            } catch (Exception ignored) { /* server not ready yet */ }
            if (activeCount > 0) poll.postDelayed(this, 3000);
        }
    };

    public static void begin(Context c) {
        activeCount++;
        Intent i = new Intent(c, KeepAliveService.class);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
        else c.startService(i);
    }

    public static void end(Context c) {
        activeCount = Math.max(0, activeCount - 1);
        if (activeCount == 0) c.stopService(new Intent(c, KeepAliveService.class));
    }

    /** Update the ongoing notification text/progress from the web layer. */
    public static void progress(Context c, String title, int pct) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        Notification n = new NotificationCompat.Builder(c, CHANNEL)
                .setContentTitle("Reel")
                .setContentText(title)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setOngoing(true)
                .setProgress(100, Math.max(0, Math.min(100, pct)), pct <= 0)
                .build();
        nm.notify(NOTIF_ID, n);
    }

    @Override public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Yuklashlar",
                    NotificationManager.IMPORTANCE_LOW);
            ((NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE)).createNotificationChannel(ch);
        }
        Notification n = new NotificationCompat.Builder(this, CHANNEL)
                .setContentTitle("Reel")
                .setContentText("Yuklash ketmoqda…")
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setOngoing(true)
                .build();
        startForeground(NOTIF_ID, n);
        poll.postDelayed(pollTick, 3000);
    }

    /** A one-shot "download finished" system notification. */
    private void notifyDone(String title) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            Notification d = new NotificationCompat.Builder(this, CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("Tayyor")
                    .setContentText(title)
                    .setAutoCancel(true)
                    .build();
            nm.notify((int) (System.currentTimeMillis() % 100000), d);
        } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        activeCount = 0;
        poll.removeCallbacks(pollTick);
        notified.clear();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
