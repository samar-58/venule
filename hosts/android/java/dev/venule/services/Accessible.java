package dev.venule.services;

import android.content.ComponentCallbacks;
import android.content.Context;
import android.content.res.Configuration;
import android.database.ContentObserver;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.accessibility.AccessibilityManager;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.util.Arrays;

/** Speaking up, and what the phone's owner has switched on. Wire formats are in framework/core/accessible.blood. */
public final class Accessible {
    private Accessible() {}

    public static void announce(Call call) {
        VenuleActivity.current().announce(call.arg(0));
        call.reply();
    }

    /** Whether "Remove animations" is on, or its slower and older way of saying so. */
    public static boolean reducedMotion(Context context) {
        return Settings.Global.getFloat(context.getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1) == 0;
    }

    public static void watch(Call call) {
        Context app = VenuleActivity.current().getApplicationContext();
        AccessibilityManager manager = app.getSystemService(AccessibilityManager.class);
        String[] last = new String[3];
        Runnable emit = () -> {
            Configuration look = app.getResources().getConfiguration();
            boolean bold = Build.VERSION.SDK_INT >= 31 && look.fontWeightAdjustment != Configuration.FONT_WEIGHT_ADJUSTMENT_UNDEFINED
                && look.fontWeightAdjustment > 0;
            String[] now = { String.valueOf(manager.isTouchExplorationEnabled()), String.valueOf(reducedMotion(app)), String.valueOf(bold) };
            if (Arrays.equals(now, last)) return;
            System.arraycopy(now, 0, last, 0, now.length);
            call.send(now);
        };
        AccessibilityManager.TouchExplorationStateChangeListener reader = on -> emit.run();
        ContentObserver motion = new ContentObserver(new Handler(Looper.getMainLooper())) {
            @Override public void onChange(boolean self) { emit.run(); }
        };
        ComponentCallbacks look = new ComponentCallbacks() {
            @Override public void onConfigurationChanged(Configuration now) { emit.run(); }
            @Override public void onLowMemory() {}
        };
        call.onCancel(() -> {
            manager.removeTouchExplorationStateChangeListener(reader);
            app.getContentResolver().unregisterContentObserver(motion);
            app.unregisterComponentCallbacks(look);
        });
        manager.addTouchExplorationStateChangeListener(reader);
        app.getContentResolver().registerContentObserver(Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), false, motion);
        app.registerComponentCallbacks(look);
        emit.run();
    }
}
