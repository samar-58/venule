package dev.bloodmobile;

import android.app.NativeActivity;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.util.SparseArray;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsetsController;
import android.window.SplashScreenView;
import java.util.ArrayList;
import java.util.List;

/**
 * NativeActivity plus the callbacks Android only delivers to Java. Blood draws and handles input in
 * native code, so nothing here runs while an app is scrolling or animating.
 */
public final class BloodActivity extends NativeActivity {
    public interface Result { void done(int code, Intent data); }
    public interface Permissions { void done(); }
    public interface Links { void opened(String url); }
    public interface Lifecycle { void onBackground(); }

    private static BloodActivity current;
    private static String unread;
    private static final List<Links> links = new ArrayList<>();
    private static final List<Lifecycle> lifecycle = new ArrayList<>();

    private final SparseArray<Result> results = new SparseArray<>();
    private final SparseArray<Permissions> permissions = new SparseArray<>();
    private int lastRequest;
    private Accessibility accessibility;

    /** The app's activity, or null while it has none. UI thread only. */
    public static BloodActivity current() { return current; }

    @Override
    protected void onCreate(Bundle saved) {
        current = this;
        if (saved == null) receive(getIntent());
        super.onCreate(saved); // Loads the app.
        // The first frame is ready long before Android's splash screen has faded out over it.
        if (Build.VERSION.SDK_INT >= 31) getSplashScreen().setOnExitAnimationListener(SplashScreenView::remove);
        accessibility = new Accessibility(this);
        addContentView(accessibility, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    @Override
    protected void onStop() {
        super.onStop();
        for (Lifecycle listener : new ArrayList<>(lifecycle)) listener.onBackground();
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (current == this) current = null;
        if (isFinishing()) dev.bloodmobile.services.Database.closeAll();
        for (int i = 0; i < results.size(); i++) results.valueAt(i).done(RESULT_CANCELED, null);
        for (int i = 0; i < permissions.size(); i++) permissions.valueAt(i).done();
    }

    /** The elements on screen changed. Called from C while a screen reader or test tool is on. */
    void elementsChanged() { if (accessibility != null) accessibility.changed(); }
    void announce(String text) { if (accessibility != null) accessibility.announceForAccessibility(text); }

    // ---- Light, dark and text size. Called from C. ----

    /** The phone's text size in percent, negative when it is in dark mode. */
    int appearance() {
        Configuration now = getResources().getConfiguration();
        int percent = Math.round(now.fontScale * 100);
        return (now.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES ? -percent : percent;
    }

    /** Makes the status bar's icons dark, to be seen on a light app. */
    void setLight(boolean light) {
        View window = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= 30) {
            int bars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            // The window may not be up yet, and forgets what it was told before that.
            window.post(() -> window.getWindowInsetsController().setSystemBarsAppearance(light ? bars : 0, bars));
        } else {
            int bars = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            int flags = window.getSystemUiVisibility();
            window.setSystemUiVisibility(light ? flags | bars : flags & ~bars);
        }
    }

    /** Does what the Back button does, for a window of ours that has the focus instead. */
    public void goBack() { if (!Native.back()) finish(); }

    // ---- Other apps' screens ----

    /** Opens another app's screen. {@code done} gets RESULT_CANCELED if this activity goes away first. */
    public void startForResult(Intent intent, Result done) {
        int request = ++lastRequest;
        startActivityForResult(intent, request);
        results.put(request, done);
    }

    @Override
    protected void onActivityResult(int request, int code, Intent data) {
        Result done = results.get(request);
        results.remove(request);
        if (done != null) done.done(code, data);
    }

    /** Asks for permissions. {@code done} runs once there is an answer; check what was granted then. */
    public void askFor(String[] names, Permissions done) {
        int request = ++lastRequest;
        permissions.put(request, done);
        requestPermissions(names, request);
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] names, int[] granted) {
        Permissions done = permissions.get(request);
        permissions.remove(request);
        if (done != null) done.done();
    }

    // ---- Links that open the app ----

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        receive(intent);
    }

    private static void receive(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) return;
        String url = intent.getData().toString();
        if (links.isEmpty()) unread = url;
        for (Links listener : new ArrayList<>(links)) listener.opened(url);
    }

    /** Reports every link that opens the app, starting with the one that launched it. */
    public static void addLinks(Links listener) {
        links.add(listener);
        if (unread != null) listener.opened(unread);
        unread = null;
    }

    public static void removeLinks(Links listener) { links.remove(listener); }

    public static void addLifecycle(Lifecycle listener) { lifecycle.add(listener); }
    public static void removeLifecycle(Lifecycle listener) { lifecycle.remove(listener); }
}
