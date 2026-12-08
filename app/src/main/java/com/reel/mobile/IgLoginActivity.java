package com.reel.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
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
        /* Fresh capture: drop any pre-existing jar session first, otherwise
           a DEAD sessionid from a previous account/profile is re-captured
           instantly and reported as a successful login. */
        cm.removeAllCookies(null);
        cm.flush();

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
            // Belt-and-suspenders: getCookie() normally returns the HttpOnly
            // sessionid, but if a timing issue hides it, pull Set-Cookie straight
            // off the login response and inject it so maybeCapture() sees it.
            @Override public WebResourceResponse shouldInterceptRequest(
                    WebView view, WebResourceRequest request) {
                WebResourceResponse resp = super.shouldInterceptRequest(view, request);
                try {
                    if (resp != null && request.getUrl().getHost() != null
                            && request.getUrl().getHost().endsWith("instagram.com")) {
                        java.util.Map<String, String> hs = resp.getResponseHeaders();
                        if (hs != null) {
                            for (java.util.Map.Entry<String, String> e : hs.entrySet()) {
                                if (e.getKey() != null
                                        && e.getKey().equalsIgnoreCase("Set-Cookie")) {
                                    CookieManager.getInstance().setCookie(
                                            request.getUrl().toString(), e.getValue());
                                }
                            }
                        }
                    }
                } catch (Throwable ignored) {}
                return resp;
            }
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
                if (!saved) {
                    web.postDelayed(new Runnable() {
                        @Override public void run() { maybeCapture(); }
                    }, 1200);
                }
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

    /** Hosts whose cookies we must union. sessionid lives on .instagram.com, but
     *  host-only cookies sit on www / i, and getCookie() returns only what would be
     *  sent to the URL you ask for — so one host is not enough. */
    private static final String[] CK_HOSTS = {
            "https://www.instagram.com",
            "https://i.instagram.com",
            "https://instagram.com"
    };

    /** Called after every navigation: if Instagram has issued a session, grab it. */
    private void maybeCapture() {
        if (saved) return;
        CookieManager cm = CookieManager.getInstance();
        cm.flush(); // persist the jar so getCookie reflects every Set-Cookie seen
        String joined = null;
        for (String host : CK_HOSTS) {
            String c = cm.getCookie(host);
            if (c == null) continue;
            joined = (joined == null) ? c : joined + "; " + c;
        }
        if (joined == null || !hasRealSessionid(joined) || !hasCookieNamed(joined, "ds_user_id")) return;
        saved = true;
        try {
            String cf = getSharedPreferences("reel", MODE_PRIVATE)
                    .getString("ig_profile_file", "cookies.txt");
            if (!"cookies2.txt".equals(cf)) cf = "cookies.txt";
            File out = new File(new File(getFilesDir(), "reel"), cf);
            out.getParentFile().mkdirs();
            writeNetscape(joined, out);
            notifyResult(RESULT_OK);
            Toast.makeText(this, "Instagram ulandi", Toast.LENGTH_SHORT).show();
            finish();
        } catch (Exception e) {
            saved = false; // let the next navigation retry; do not claim success
            Toast.makeText(this, "Cookie saqlanmadi: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private void notifyResult(int code) {
        Intent data = new Intent();
        data.putExtra("loggedIn", code == RESULT_OK);
        setResult(code, data);
    }

    /** True only if the cookie header carries a NON-empty sessionid value.
     *  Instagram briefly sets "sessionid=" (empty) during redirects/logout; the
     *  old contains("sessionid=") check accepted it, wrote a cookies.txt without a
     *  usable session, and lied that we were logged in — then Hikoya failed with
     *  "sessiyasi topilmadi". */
    private static boolean hasCookieNamed(String cookieHeader, String name) {
        for (String part : cookieHeader.split(";")) {
            String kv = part.trim();
            int eq = kv.indexOf('=');
            if (eq > 0 && kv.substring(0, eq).trim().equals(name)
                    && !kv.substring(eq + 1).trim().isEmpty()) {
                return true;
            }
        }
        return false;
    }

    private static boolean hasRealSessionid(String cookieHeader) {
        for (String part : cookieHeader.split(";")) {
            String kv = part.trim();
            int eq = kv.indexOf('=');
            if (eq <= 0) continue;
            if (kv.substring(0, eq).trim().equals("sessionid")
                    && !kv.substring(eq + 1).trim().isEmpty()) {
                return true;
            }
        }
        return false;
    }

    /** Cookies Instagram marks HttpOnly. Netscape flags them with a "#HttpOnly_"
     *  prefix on the domain field; yt-dlp strips it when loading. */
    private static final String[] HTTP_ONLY = {
            "sessionid", "mid", "shbid", "shbts", "ds_user_id", "ig_did", "rur", "csrftoken"
    };

    /** "a=1; b=2" -> Netscape cookie lines scoped to .instagram.com. */
    private static void writeNetscape(String cookieHeader, File out) throws Exception {
        Writer w = new OutputStreamWriter(new FileOutputStream(out), "UTF-8");
        try {
            w.write("# Netscape HTTP Cookie File\n");
            w.write("# Reel Mobile - Instagram session\n");
            java.util.HashSet<String> seen = new java.util.HashSet<String>();
            for (String part : cookieHeader.split(";")) {
                String kv = part.trim();
                if (kv.isEmpty()) continue;
                int eq = kv.indexOf('=');
                if (eq <= 0) continue;
                String name = kv.substring(0, eq).trim();
                String value = kv.substring(eq + 1).trim();
                if (name.isEmpty() || value.isEmpty()) continue;
                if (!seen.add(name)) continue;                 // union of 3 hosts: first wins, no dup
                value = value.replace("\t", " ").replace("\n", " ").replace("\r", " ");
                boolean httpOnly = false;
                for (String h : HTTP_ONLY) {
                    if (h.equals(name)) { httpOnly = true; break; }
                }
                // domain  includeSub  path  secure  expiry  name  value
                w.write((httpOnly ? "#HttpOnly_" : "")
                        + ".instagram.com\tTRUE\t/\tTRUE\t2147483647\t"
                        + name + "\t" + value + "\n");
            }
        } finally {
            w.close();
        }
    }

    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        if (!saved) notifyResult(RESULT_CANCELED); // never write a partial cookies.txt
        super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (!saved) notifyResult(RESULT_CANCELED);
        if (web != null) {
            web.stopLoading();
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
