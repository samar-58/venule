package dev.venule.services;

import android.app.Activity;
import android.app.Application;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.verify.domain.DomainVerificationManager;
import android.content.pm.verify.domain.DomainVerificationUserState;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.security.SecureRandom;
import java.util.List;

/**
 * The page for signing in, in the browser. Wire formats, and what an app has to set up: framework/core/signin.blood.
 * Nothing here may log an address.
 */
public final class SignIn {
    /** A tab that closes to answer lets the app show for a moment before the answer arrives. */
    private static final long ANSWER_MS = 700;

    private static final Handler main = new Handler(Looper.getMainLooper());
    private static Page open;
    /** An answer that came when the app wasn't there to take it: Android had ended it behind the browser. */
    private static String unread;

    private SignIn() {}

    public static void prepare(Call call) {
        call.reply("android", randomText(), randomText(), randomText(), now());
    }

    private static String randomText() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    private static String now() { return String.valueOf(System.currentTimeMillis()); }

    public static void web(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        if (open != null) { call.fail("already open"); return; }
        Uri url = Uri.parse(call.arg(0));
        if (!safeWebUrl(url)) { call.fail("invalid url"); return; }
        Uri redirect = Uri.parse(call.arg(1));
        if ("http".equalsIgnoreCase(redirect.getScheme())) { call.fail("invalid url"); return; }
        String missing = missing(activity, redirect);
        if (missing != null) { call.fail(missing); return; }

        // Only a browser may show it, not an app that opens this site's links. A browser with Custom Tabs shows one, over
        // the app, because of the session, which may be empty. Any other opens it as a page.
        Bundle session = new Bundle();
        session.putBinder("android.support.customtabs.extra.SESSION", null);
        Intent page = new Intent(Intent.ACTION_VIEW, url).putExtras(session);
        page.setSelector(new Intent(Intent.ACTION_VIEW, Uri.fromParts("https", "", null)).addCategory(Intent.CATEGORY_BROWSABLE));
        unread = null;
        Page opened = new Page(call, activity.getApplication());
        try {
            activity.startActivity(page);
        } catch (ActivityNotFoundException | SecurityException e) {
            call.fail("unavailable");
            return;
        }
        open = opened;
        opened.app.registerActivityLifecycleCallbacks(opened);
        call.onCancel(() -> main.post(opened::forget)); // Android has no way to close the page.
    }

    /** Clear-text authorization is only safe for a loopback test server on this phone. */
    private static boolean safeWebUrl(Uri url) {
        String host = url.getHost();
        if ("https".equalsIgnoreCase(url.getScheme())) return host != null && !host.isEmpty() && url.getUserInfo() == null;
        if (!"http".equalsIgnoreCase(url.getScheme())) return false;
        return url.getUserInfo() == null && ("localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host) || "::1".equals(host) || "[::1]".equals(host));
    }

    /** What the manifest lacks to be sent {@code redirect}, or null. */
    private static String missing(Context app, Uri redirect) {
        Intent answer = new Intent(Intent.ACTION_VIEW, redirect).addCategory(Intent.CATEGORY_BROWSABLE).setPackage(app.getPackageName());
        List<ResolveInfo> takers = app.getPackageManager().queryIntentActivities(answer, PackageManager.MATCH_DEFAULT_ONLY);
        ResolveInfo found = takers.isEmpty() ? null : takers.get(0);
        // With a second one, Android asks the person which to use.
        if (takers.size() != 1 || !SignInActivity.class.getName().equals(found.activityInfo.name)) {
            return "manifest needs an intent filter for " + redirect + " on dev.venule.services.SignInActivity, and on no other activity";
        }
        if (!found.activityInfo.exported) return "manifest activity dev.venule.services.SignInActivity must be exported";
        if (Build.VERSION.SDK_INT >= 31 && "https".equals(redirect.getScheme())) {
            try {
                DomainVerificationUserState links = app.getSystemService(DomainVerificationManager.class)
                    .getDomainVerificationUserState(app.getPackageName());
                Integer state = links == null ? null : links.getHostToStateMap().get(redirect.getHost());
                if (state == null || state == DomainVerificationUserState.DOMAIN_STATE_NONE || !links.isLinkHandlingAllowed()) {
                    return "Android has not verified that this app may open links to " + redirect.getHost();
                }
            } catch (PackageManager.NameNotFoundException e) {
                return "unavailable";
            }
        }
        return null;
    }

    public static void resume(Call call) {
        String answer = unread;
        unread = null;
        if (answer == null) call.fail("cancelled");
        else call.reply(answer, now());
    }

    /** The browser was sent to the redirect address. The app checks that it really is the answer. */
    static void answered(String address) {
        Page page = open;
        if (page != null) page.forget();
        if (page != null && VenuleActivity.current() != null) page.call.reply(address, now());
        else unread = address;
    }

    public static void apple(Call call) { call.fail("unavailable"); }
    public static void appleState(Call call) { call.fail("unavailable"); }

    /** Notices when the person comes back without an answer. */
    private static final class Page implements Application.ActivityLifecycleCallbacks {
        final Call call;
        final Application app;
        private final Runnable closed = () -> { forget(); call().fail("cancelled"); };
        private boolean left;

        Page(Call call, Application app) { this.call = call; this.app = app; }

        private Call call() { return call; }

        void forget() {
            main.removeCallbacks(closed);
            app.unregisterActivityLifecycleCallbacks(this);
            if (open == this) open = null;
        }

        @Override public void onActivityPaused(Activity activity) {
            if (!(activity instanceof VenuleActivity)) return;
            left = true;
            main.removeCallbacks(closed);
        }

        @Override public void onActivityResumed(Activity activity) {
            if (left && activity instanceof VenuleActivity) main.postDelayed(closed, ANSWER_MS);
        }

        @Override public void onActivityCreated(Activity activity, Bundle saved) {}
        @Override public void onActivityStarted(Activity activity) {}
        @Override public void onActivityStopped(Activity activity) {}
        @Override public void onActivitySaveInstanceState(Activity activity, Bundle saved) {}
        @Override public void onActivityDestroyed(Activity activity) {}
    }
}
