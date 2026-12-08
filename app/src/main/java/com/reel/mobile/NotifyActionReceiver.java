package com.reel.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import java.io.File;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Actions on the "download finished" notification: share the file with
    another app, or move it to the trash — without opening Reel. */
public class NotifyActionReceiver extends BroadcastReceiver {

    public static final String ACTION_SHARE = "com.reel.mobile.NOTIF_SHARE";
    public static final String ACTION_DELETE = "com.reel.mobile.NOTIF_DELETE";
    public static final String EXTRA_FILE = "file";

    @Override
    public void onReceive(final Context ctx, Intent intent) {
        if (intent == null) return;
        final String file = intent.getStringExtra(EXTRA_FILE);
        if (file == null || file.isEmpty()) return;
        if (ACTION_DELETE.equals(intent.getAction())) {
            new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        HttpURLConnection c = (HttpURLConnection)
                                new URL("http://127.0.0.1:8787/api/delete").openConnection();
                        c.setRequestMethod("POST");
                        c.setDoOutput(true);
                        c.setConnectTimeout(4000);
                        c.setReadTimeout(4000);
                        OutputStream os = c.getOutputStream();
                        os.write(("{\"file\":\"" + escapeJson(file) + "\"}").getBytes("UTF-8"));
                        os.close();
                        c.getResponseCode();
                        c.disconnect();
                    } catch (Exception ignored) { /* server down: nothing to delete server-side */ }
                }
            }, "reel-notif-del").start();
            Toast.makeText(ctx, "Korzinaga ko'chirildi", Toast.LENGTH_SHORT).show();
        } else if (ACTION_SHARE.equals(intent.getAction())) {
            File f = findFile(ctx, file);
            if (f == null) {
                Toast.makeText(ctx, "Fayl topilmadi", Toast.LENGTH_SHORT).show();
                return;
            }
            try {
                Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", f);
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("*/*");
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                ctx.startActivity(Intent.createChooser(send, "Ulashish")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } catch (Exception e) {
                Toast.makeText(ctx, "Ulab bo'lmadi", Toast.LENGTH_SHORT).show();
            }
        }
    }

    static File findFile(Context ctx, String name) {
        String clean = name.replace("\\", "/");
        while (clean.startsWith("/")) clean = clean.substring(1);
        clean = clean.replace("..", "");
        File dir = new File(ctx.getExternalFilesDir(Environment.DIRECTORY_MOVIES), "Reel");
        File direct = new File(dir, clean);
        if (direct.isFile()) return direct;
        String base = new File(clean).getName();
        File[] subs = dir.listFiles();
        if (subs != null) {
            for (File s : subs) {
                if (s.isDirectory()) {
                    File c = new File(s, base);
                    if (c.isFile()) return c;
                }
            }
        }
        return null;
    }

    static String escapeJson(String s) {
        return s.replace("\\", "\\\\").replace("\"", "\\\"");
    }
}
