package com.reel.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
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
 * Persistent foreground service that keeps the process — and therefore the
 * embedded Python download server — ALIVE while the app is in the background,
 * so reopening Reel is instant instead of paying the ~15-25 s Chaquopy cold-start
 * every time. It also owns the "Reel yuklanmoqda" progress notification and posts
 * a "done" notification even when the UI is closed. Started from MainActivity on
 * launch; runs until the app is force-stopped or the phone reboots.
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
                        notifyDone(o.optString("title", o.optString("file", "Yuklandi")),
                                o.optString("file", ""));
                    }
                }
            } catch (Exception ignored) { /* server not ready yet */ }
            // Always keep polling while the service lives, so finished downloads are
            // announced even when the UI is closed, and the process stays warm.
            poll.postDelayed(this, activeCount > 0 ? 3000 : 15000);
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
        // Do NOT stop the service on idle: staying alive is the whole point (keeps
        // the download server warm). The ongoing notification reverts to "ready".
        if (activeCount == 0) ready(c);
    }

    /** Start (or keep) the persistent service. Safe to call every launch. */
    public static void keepAlive(Context c) {
        Intent i = new Intent(c, KeepAliveService.class);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
        else c.startService(i);
    }

    private static void ready(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        Notification n = new NotificationCompat.Builder(c, CHANNEL)
                .setContentTitle("Reel")
                .setContentText("Tayyor — bosib oching")
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setOngoing(true)
                .build();
        try { nm.notify(NOTIF_ID, n); } catch (Exception ignored) {}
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
                .setContentText("Tayyor — bosib oching")
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setOngoing(true)
                .build();
        startForeground(NOTIF_ID, n);
        poll.postDelayed(pollTick, 3000);
    }

    /** A one-shot "download finished" system notification with Open /
        Share / Delete actions (handled by NotifyActionReceiver). */
    private void notifyDone(String title, String file) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("Tayyor")
                    .setContentText(title)
                    .setAutoCancel(true);
            int code = (file == null ? title : file).hashCode() & 0x3FFFFF;
            Intent open = new Intent(this, MainActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            b.setContentIntent(PendingIntent.getActivity(this, code, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
            if (file != null && !file.isEmpty()) {
                Intent share = new Intent(this, NotifyActionReceiver.class);
                share.setAction(NotifyActionReceiver.ACTION_SHARE);
                share.putExtra(NotifyActionReceiver.EXTRA_FILE, file);
                b.addAction(android.R.drawable.ic_menu_share, "Ulashish",
                        PendingIntent.getBroadcast(this, code + 1, share,
                                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
                Intent del = new Intent(this, NotifyActionReceiver.class);
                del.setAction(NotifyActionReceiver.ACTION_DELETE);
                del.putExtra(NotifyActionReceiver.EXTRA_FILE, file);
                b.addAction(android.R.drawable.ic_delete, "O'chirish",
                        PendingIntent.getBroadcast(this, code + 2, del,
                                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
            }
            nm.notify((int) (System.currentTimeMillis() % 100000), b.build());
        } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        return START_STICKY;
    }

    @Override public void onDestroy() {
        activeCount = 0;
        poll.removeCallbacks(pollTick);
        notified.clear();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
