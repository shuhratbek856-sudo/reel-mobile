package com.reel.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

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
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        activeCount = 0;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
