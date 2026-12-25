package dev.venule;

import android.content.Context;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import dev.venule.services.Crashes;
import dev.venule.services.Database;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Lets the app go on while it isn't on the screen, and starts it without one. What that means for an app is in
 * examples/host/background.blood; app_host.c hands it the events. UI thread only.
 */
public final class Hidden {
    private static final long QUIET_MS = 500, LONGEST_MS = 25_000, SAVE_EVERY_MS = 1000;

    private static final Handler main = new Handler(Looper.getMainLooper());
    /** What the app goes on for, and whether its timers do too. */
    private static final Map<String, Boolean> reasons = new HashMap<>();
    private static final List<Runnable> unfinished = new ArrayList<>();
    private static long lastHeard, busySince, lastSave;
    private static boolean busy, saveDue, goOnAfterFailure;

    private static final Runnable tick = () -> { if (offScreen()) Native.tick(); };
    private static final Runnable save = Hidden::saveNow;
    private static final Runnable check = Hidden::restWhenQuiet;

    private Hidden() {}

    /** Whether nobody can see the app. */
    public static boolean offScreen() { return !VenuleActivity.isSeen(); }

    /**
     * Says that the app should go on out of sight, for something its user can see or hear going on, until
     * {@link #release}. Its timers go on too if {@code timers} is true.
     */
    public static void keep(String reason, boolean timers) {
        boolean ticked = reasons.containsValue(true);
        reasons.put(reason, timers);
        if (!ticked && timers && offScreen() && Native.isRunning()) tick.run(); // Those that came due meanwhile, and when the next is.
    }

    public static void release(String reason) {
        if (reasons.remove(reason) != null && offScreen() && Native.isRunning()) goOn();
    }

    /** Whether the app has to outlive its activity. */
    static boolean isWanted() { return !reasons.isEmpty() || !unfinished.isEmpty(); }

    /**
     * For work Android started or woke the process for: opens the app without a screen unless it is running, and
     * calls {@code done} once it has been quiet for a moment and is saved, or has had 25 seconds. If it is on the
     * screen, {@code done} is called at once. Returns false when it can't be opened now, and then only that.
     */
    public static boolean run(Context context, Runnable done) {
        VenuleActivity.remember(context);
        // An activity that isn't seen yet is about to open the app.
        boolean starting = VenuleActivity.current() != null && !Native.isRunning();
        if (!offScreen() || starting) { done.run(); return true; }
        if (!Native.isRunning() && !open()) return false;
        unfinished.add(done);
        goOn();
        return true;
    }

    private static boolean open() {
        Context app = VenuleActivity.context();
        try {
            ActivityInfo info = app.getPackageManager().getActivityInfo(
                new android.content.ComponentName(app, VenuleActivity.class), PackageManager.GET_META_DATA);
            Thread.currentThread().setContextClassLoader(Hidden.class.getClassLoader()); // Where the library looks for us.
            System.loadLibrary(info.metaData.getString("android.app.lib_name"));
            return Native.open(app.getFilesDir().getAbsolutePath());
        } catch (PackageManager.NameNotFoundException | UnsatisfiedLinkError | RuntimeException e) {
            // Before Android 12, and under `venule dev`, the library can't find Java. The app hears of it when it is opened.
            Log.i("VenulePhone", "the app can't run without a screen here");
            return false;
        }
    }

    /** The app has heard something. Called from C after each time. */
    static void heard(boolean changed, int wakeMs) {
        long now = SystemClock.uptimeMillis();
        main.removeCallbacks(tick);
        if (wakeMs > 0) main.postDelayed(tick, wakeMs); // Until the app rests, or for as long as it has a reason to go on.
        if (changed && !saveDue) {
            saveDue = true;
            main.postDelayed(save, Math.max(0, lastSave + SAVE_EVERY_MS - now));
        }
        goOn();
    }

    private static void saveNow() {
        main.removeCallbacks(save);
        saveDue = false;
        lastSave = SystemClock.uptimeMillis();
        Native.save();
    }

    private static void goOn() {
        lastHeard = SystemClock.uptimeMillis();
        if (busy) return;
        busy = true;
        busySince = lastHeard;
        main.postDelayed(check, QUIET_MS);
    }

    private static void restWhenQuiet() {
        long now = SystemClock.uptimeMillis();
        boolean quiet = now - lastHeard >= QUIET_MS && !saveDue && !Native.busy();
        if (!quiet && offScreen() && now - busySince < LONGEST_MS) { main.postDelayed(check, QUIET_MS / 2); return; }
        busy = false;
        if (saveDue && offScreen()) saveNow();
        List<Runnable> finished = new ArrayList<>(unfinished);
        unfinished.clear();
        for (Runnable done : finished) done.run();
        if (offScreen() && !reasons.containsValue(true)) main.removeCallbacks(tick);
        if (!isWanted() && VenuleActivity.current() == null) close();
    }

    /** Someone swiped the app away: nothing goes on. */
    public static void end() {
        reasons.clear();
        if (VenuleActivity.current() != null) return; // Its own end takes care of the rest.
        if (Native.isRunning()) saveNow();
        restNow();
        close();
    }

    private static void restNow() {
        busy = false;
        main.removeCallbacks(check);
        main.removeCallbacks(tick);
        List<Runnable> finished = new ArrayList<>(unfinished);
        unfinished.clear();
        for (Runnable done : finished) done.run();
    }

    private static void close() {
        if (!Native.isLoaded()) return;
        Native.close();
        main.removeCallbacks(save);
        main.removeCallbacks(tick);
        saveDue = false;
        Database.closeAll();
    }

    // ---- Failures in the app's own code. See examples/host/crashes.blood. ----

    /** The app failed while it had no activity. Called from C, in the middle of an event. */
    static void failed(String message) {
        Context app = VenuleActivity.context();
        Crashes.record(app, message);
        boolean again = VenuleActivity.countFailure() == 1 && !reasons.isEmpty();
        main.post(() -> {
            if (VenuleActivity.current() != null) return; // It has just been opened.
            restNow();
            close();
            reasons.clear();
            // Out of sight it gets one more chance. Starting it empty, or asking, can wait for its user.
            if (again && open()) goOn();
        });
    }

    /** The app failed out of sight and is about to get a new activity, which stays out of sight too. */
    static void failedWithActivity() { goOnAfterFailure = !reasons.isEmpty(); }

    /** The activity went out of sight. */
    static void left() {
        if (!goOnAfterFailure) return;
        goOnAfterFailure = false;
        if (!Native.isRunning() && open()) goOn();
    }

    /** The app is on the screen again, where C and the pinned host look after all this. */
    static void seen() {
        main.removeCallbacks(tick);
        main.removeCallbacks(save);
        saveDue = false;
    }
}
