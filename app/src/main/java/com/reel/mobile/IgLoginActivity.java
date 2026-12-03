package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.io.Writer;

/**
 * A throwaway full-screen browser pointed at the Instagram login page. The user
 * signs in exactly as they would in the Instagram app - they never touch a
 * cookie file. Once a sessionid cookie appears, we persist every .instagram.com
 * cookie in Netscape format to <files>/reel/cookies.txt, which the Python engine
 * feeds to yt-dlp, and close ourselves.
 */
public class IgLoginActivity extends Activity {

    private static final String LOGIN = "https://www.instagram.com/accounts/login/";
    private WebView web;
    private TextView hint;
    private boolean saved = false;

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().setStatusBarColor(Color.parseColor("#0b0b0f"));

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0b0b0f"));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        // Desktop UA: Instagram's mobile-web page pushes "Create account"/app install;
        // the desktop login page shows the plain username + password form instead.
        s.setUserAgentString("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36");
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        cm.setAcceptThirdPartyCookies(web, true);

        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                String u = req.getUrl().toString();
                // Keep ALL http(s) inside this WebView. Instagram's page offers an
                // "Open in the Instagram app" button (intent:// or market://) - we
                // ignore those so the user never gets bounced to the app and back.
                if (u.startsWith("http://") || u.startsWith("https://")) {
                    view.loadUrl(u);
                    return true;
                }
                return true; // swallow intent://, market://, etc.
            }
            @Override public void onPageFinished(WebView view, String url) {
                maybeCapture();
            }
        });
        web.setWebChromeClient(new WebChromeClient());

        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        hint = new TextView(this);
        hint.setText("Instagram'ga kiring. Kirganingizda o'zi yopiladi.");
        hint.setTextColor(Color.parseColor("#c9c9d4"));
        hint.setTextSize(13f);
        hint.setPadding(40, 40, 40, 40);
        FrameLayout.LayoutParams hp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        hp.gravity = android.view.Gravity.TOP;
        root.addView(hint, hp);

        setContentView(root);
        web.loadUrl(LOGIN);
    }

    /** Called after every navigation: if Instagram has issued a session, grab it. */
    private void maybeCapture() {
        if (saved) return;
        String cookie = CookieManager.getInstance().getCookie("https://www.instagram.com");
        if (cookie == null || !cookie.contains("sessionid=")) return;
        saved = true;
        try {
            CookieManager.getInstance().flush();
            File out = new File(new File(getFilesDir(), "reel"), "cookies.txt");
            out.getParentFile().mkdirs();
            writeNetscape(cookie, out);
            Toast.makeText(this, "Instagram ulandi", Toast.LENGTH_SHORT).show();
            finish();
        } catch (Exception e) {
            Toast.makeText(this, "Cookie saqlanmadi: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    /** "a=1; b=2" -> Netscape cookie lines scoped to .instagram.com. */
    private static void writeNetscape(String cookieHeader, File out) throws Exception {
        Writer w = new OutputStreamWriter(new FileOutputStream(out), "UTF-8");
        try {
            w.write("# Netscape HTTP Cookie File\n");
            w.write("# Reel Mobile - Instagram session\n");
            for (String part : cookieHeader.split(";")) {
                String kv = part.trim();
                if (kv.isEmpty()) continue;
                int eq = kv.indexOf('=');
                if (eq <= 0) continue;
                String name = kv.substring(0, eq);
                String value = kv.substring(eq + 1);
                // domain  includeSub  path  secure  expiry  name  value
                w.write(".instagram.com\tTRUE\t/\tTRUE\t2147483647\t" + name + "\t" + value + "\n");
            }
        } finally {
            w.close();
        }
    }

    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }
}
