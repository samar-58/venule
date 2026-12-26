package dev.venule;

import android.app.AlertDialog;
import android.app.NativeActivity;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.SparseArray;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.window.SplashScreenView;
import dev.venule.services.Answers;
import dev.venule.services.Crashes;
import dev.venule.services.Languages;
import dev.venule.services.Typing;
import java.io.IOException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * NativeActivity plus the callbacks Android only delivers to Java. Blood draws and handles input in
 * native code, so nothing here runs while an app is scrolling or animating.
 */
public final class VenuleActivity extends NativeActivity {
    public interface Permissions { void done(); }
    public interface Links { void opened(String url); }
    public interface Intents { void opened(Intent intent); }
    public interface Lifecycle { void onBackground(); }
    public interface Visibility { void changed(boolean on); }

    private static VenuleActivity current;
    private static Context app;
    private static boolean seen;
    private static String unread;
    /** What opened the app so far, for whoever listens later. */
    private static final List<Intent> received = new ArrayList<>();
    private static final int MOST_KEPT = 50;
    private static final List<Links> links = new ArrayList<>();
    private static final List<Intents> intents = new ArrayList<>();
    private static final List<Lifecycle> lifecycle = new ArrayList<>();
    private static final List<Visibility> visibility = new ArrayList<>();
    private static final List<Runnable> close = new ArrayList<>();

    private final SparseArray<Screen> screens = new SparseArray<>();
    private final SparseArray<Permissions> permissions = new SparseArray<>();
    private final ArrayDeque<Runnable> askNext = new ArrayDeque<>();
    private int lastRequest;
    private Accessibility accessibility;

    /** The app's activity, or null while it has none. UI thread only. */
    public static VenuleActivity current() { return current; }

    /** For services that work without a screen too: the activity, or else the application. */
    public static Context context() { return current != null ? current : app; }
    static void remember(Context context) { app = context.getApplicationContext(); }
    static boolean isSeen() { return seen; }

    @Override
    protected void onCreate(Bundle saved) {
        // The old activity of an app opened again at once is only destroyed later, and must then leave this one's alone.
        if (current != null && !current.appGoesOn()) endApp();
        remember(this);
        current = this;
        Window window = getWindow();
        window.requestFeature(Window.FEATURE_NO_TITLE);
        super.onCreate(saved); // Loads the app.
        Answers.reopened(saved != null);
        if (saved != null) takeOver(saved.getBundle(SCREENS));
        // Opened from the recent apps, it comes with the link or notification it was first opened by, long since dealt with.
        boolean again = (getIntent().getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        if (saved == null && !again) receive(getIntent()); // Now that an app closed just before no longer listens.
        // NativeActivity draws on the window itself, where Android then can't show views such as text fields.
        // Blood draws on a view of its own instead, behind all others.
        // The manifest turns off hardwareAccelerated, which is only about those views: it would start a second
        // graphics engine beside Blood's for one text field. Web pages, videos and dialogs turn it on for theirs.
        window.takeSurface(null);
        window.setFormat(PixelFormat.TRANSLUCENT);
        window.setNavigationBarColor(0);
        if (Build.VERSION.SDK_INT >= 29) window.setNavigationBarContrastEnforced(false);
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
        } else {
            window.getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        SurfaceView screen = new SurfaceView(this);
        screen.getHolder().addCallback(this);
        screen.setOnApplyWindowInsetsListener((view, insets) -> {
            view.post(Native::insetsChanged); // Not now: Android is in the middle of laying out its views.
            return insets;
        });
        addContentView(screen, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // An activity made again keeps its window, and with it the room that was left for the system bars.
        View around = (View) findViewById(android.R.id.content).getParent();
        around.setFitsSystemWindows(false);
        around.setPadding(0, 0, 0, 0);
        // The first frame is ready long before Android's splash screen has faded out over it.
        if (Build.VERSION.SDK_INT >= 31) getSplashScreen().setOnExitAnimationListener(SplashScreenView::remove);
        accessibility = new Accessibility(this);
        addContentView(accessibility, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    @Override
    protected void onStart() {
        super.onStart();
        seen = true;
        Hidden.seen();
        if (recoverWhenSeen) recover();
        for (Visibility listener : visibility) listener.changed(true);
    }

    @Override
    protected void onStop() {
        if (current == this) seen = false;
        super.onStop();
        if (current != this) return; // The app was already opened again.
        Hidden.left();
        for (Visibility listener : visibility) listener.changed(false);
        for (Lifecycle listener : new ArrayList<>(lifecycle)) listener.onBackground();
    }

    @Override
    protected void onDestroy() {
        boolean goesOn = appGoesOn();
        if (!isFinishing()) screens.clear(); // Another activity takes over, and closing the app must not close them.
        super.onDestroy();
        if (current == this) {
            current = null;
            seen = false;
            if (goesOn) Typing.forget(); else endApp();
        }
        for (int i = 0; i < screens.size(); i++) Native.done(screens.valueAt(i).call, screens.valueAt(i).keep, RESULT_CANCELED, null);
        for (int i = 0; i < permissions.size(); i++) permissions.valueAt(i).done();
    }

    /**
     * Whether the app outlives this activity. Also called from C. Made again, it is a new app: after a failure, or
     * for a new build under `venule dev`.
     */
    boolean appGoesOn() { return !isChangingConfigurations() && Native.isRunning() && Hidden.isWanted(); }

    private static void endApp() {
        Typing.forget();
        received.clear();
        closeAll();
    }

    /** What a service has to let go of when the app closes, or its library is loaded again. */
    public static void addClose(Runnable listener) { close.add(listener); }

    static void closeAll() { for (Runnable listener : close) listener.run(); }

    /** For views on top of the app that should rest while it isn't on the screen. Hears at once if it is. */
    public static void addVisibility(Visibility listener) {
        visibility.add(listener);
        if (seen) listener.changed(true);
    }

    /** The elements on screen changed. Called from C while a screen reader or test tool is on. */
    void elementsChanged() { if (accessibility != null) accessibility.changed(); }
    public void announce(String text) { if (accessibility != null) accessibility.announceForAccessibility(text); }

    // The other side of these is in app_host.c.

    /** What is on the screen: see pack_elements in framework/core/accessible.blood. */
    static native byte[] elements();
    /** Does {@code what} a screen reader's user asked for with an element. */
    static native void assist(int what, long element);

    /** Called from C when the app starts and when its user comes back to it. */
    boolean reducedMotion() { return dev.venule.services.Accessible.reducedMotion(this); }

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

    private Object backGesture; // An OnBackInvokedCallback, which older Androids don't have.

    /** Whether the app has something to go back from. Called from C when that changes. */
    void handlesBack(boolean on) {
        if (Build.VERSION.SDK_INT < 33 || on == (backGesture != null)) return;
        if (!on) BackGesture.stop(this, backGesture);
        backGesture = on ? BackGesture.listen(this) : null;
    }

    /** Does what the Back button does, for a window of ours that has the focus instead. */
    public void goBack() { if (!Native.back()) finish(); }

    // ---- Failures in the app's own code. See framework/core/crashes.blood. ----

    private static int failures;
    private static long lastFailure;
    private static boolean reopening;
    private boolean recoverWhenSeen;
    private boolean opening;

    /** Whether to open the app from its file, not from what Android kept for the last activity. Called from C, once per activity. */
    boolean reopening() {
        boolean now = reopening;
        reopening = false;
        return now;
    }

    /** The app can't go on. {@code opening} if it never got as far as a drawing from its saved data. Called from C, in the middle of an event. */
    void failed(String message, boolean opening) {
        Crashes.record(this, message);
        this.opening = opening;
        // Out of sight it gets one more chance. Starting it empty, or asking, can wait for its user.
        if (countFailure() > 1 && !seen) { recoverWhenSeen = true; return; }
        if (!seen) Hidden.failedWithActivity();
        recover();
    }

    /** Returns how often the app has failed in a row. */
    static int countFailure() {
        long now = SystemClock.elapsedRealtime();
        failures = now - lastFailure < 10_000 ? failures + 1 : 1;
        lastFailure = now;
        return failures;
    }

    private void recover() {
        recoverWhenSeen = false;
        getWindow().getDecorView().post(() -> {
            if (isFinishing()) return;
            reopening = true;
            if (failures > 2) { askToTryAgain(); return; }
            if (failures == 2 && opening) Crashes.setAside(this);
            recreate();
        });
    }

    private void askToTryAgain() {
        new AlertDialog.Builder(this).setMessage(Languages.word("something_wrong", "Something went wrong.")).setCancelable(false)
            .setPositiveButton(Languages.word("try_again", "Try again"), (dialog, which) -> {
                failures = 0;
                recreate();
            }).show();
    }

    // ---- Typing. See services/Typing.java. ----

    /** Where touches go to views instead of the app, in pixels. */
    public static void setTypingArea(int left, int top, int right, int bottom) { Native.typingArea(left, top, right, bottom); }
    /** Gives the app the rest of a touch that a view has had until now. */
    public static void giveUpTouch() { Native.giveUpTouch(); }
    /** Gives the app a finger that is on a view in a window of its own: down (0), moving (1), up (2) or cancelled (3), in pixels. */
    public static void dragged(int phase, float x, float y) { Native.dragged(phase, x, y); }
    /** Sends the app everything now in the field, as UTF-8, the caret's top and bottom and the text's height, in pixels. */
    public static void typed(byte[] text, int caretTop, int caretBottom, int height) { Native.typed(text, caretTop, caretBottom, height); }
    public static void typedReturn() { Native.typedReturn(); }

    /** The app's own font for {@code face}, or null. */
    public Typeface font(int face) {
        try { return Native.font(face); } catch (IOException e) { return null; }
    }

    // ---- Other apps' screens ----

    /** Another app's screen, and what the service that opened it has to remember. */
    private static final class Screen {
        final Call call;
        final String keep;

        Screen(Call call, String keep) { this.call = call; this.keep = keep; }
    }

    /**
     * Opens another app's screen for {@code call}, and closes it when the call is cancelled. For a call of
     * {@code camera.take}, {@code services.Camera.takeDone(call, keep, code, data)} then gets the answer. It is found by
     * name because Android may end the app behind that screen: the call then goes on in the app opened after it, with
     * nothing left of this one. See services/Answers.java.
     */
    public void startForResult(Intent intent, Call call, String keep) {
        int request = ++lastRequest;
        startActivityForResult(intent, request);
        screens.put(request, new Screen(call, keep));
        call.onCancel(() -> { if (screens.get(request) != null) finishActivity(request); });
    }

    @Override
    protected void onActivityResult(int request, int code, Intent data) {
        Screen screen = screens.get(request);
        screens.remove(request);
        if (screen != null) Native.done(screen.call, screen.keep, code, data);
    }

    private static final String SCREENS = "venule.screens";

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        Bundle all = new Bundle();
        for (int i = 0; i < screens.size(); i++) {
            Bundle one = screens.valueAt(i).call.save();
            one.putString("keep", screens.valueAt(i).keep);
            all.putBundle(String.valueOf(screens.keyAt(i)), one);
        }
        out.putBundle(SCREENS, all);
    }

    /** Takes over the screens the last activity left open. Their answers come right after this. */
    private void takeOver(Bundle all) {
        if (all == null) return;
        for (String key : all.keySet()) {
            int request = Integer.parseInt(key);
            Bundle one = all.getBundle(key);
            // An app that went on without its activity still waits for the answer itself.
            Call waiting = Native.isRunning() ? Call.waiting(one) : null;
            if (waiting != null) waiting.onCancel(() -> { if (screens.get(request) != null) finishActivity(request); });
            screens.put(request, new Screen(waiting != null ? waiting : Call.late(one), one.getString("keep")));
            lastRequest = Math.max(lastRequest, request);
        }
    }

    /** Asks for permissions. {@code done} runs once there is an answer; check what was granted then. */
    public void askFor(String[] names, Permissions done) {
        int request = ++lastRequest;
        Runnable ask = () -> requestPermissions(names, request);
        // Android shows one question at a time, and answers no to another meanwhile without showing it.
        boolean busy = permissions.size() > 0;
        permissions.put(request, done);
        if (busy) askNext.add(ask); else ask.run();
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] names, int[] granted) {
        Permissions done = permissions.get(request);
        permissions.remove(request);
        if (done != null) done.done();
        if (!askNext.isEmpty()) askNext.remove().run();
    }

    // ---- Links that open the app ----

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        receive(intent);
    }

    private static void receive(Intent intent) {
        if (intent == null) return;
        if (received.size() == MOST_KEPT) received.remove(0);
        received.add(intent);
        for (Intents listener : new ArrayList<>(intents)) listener.opened(intent);
        if (!Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) return;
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

    /** For libraries: every intent that opens the app, starting with the one that launched it. */
    public static void addIntents(Intents listener) {
        intents.add(listener);
        for (Intent intent : new ArrayList<>(received)) listener.opened(intent);
    }

    public static void addLifecycle(Lifecycle listener) { lifecycle.add(listener); }
    public static void removeLifecycle(Lifecycle listener) { lifecycle.remove(listener); }
}
