package dev.bloodmobile.services;

import android.app.Activity;
import android.app.Application;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Bundle;
import android.os.SystemClock;
import dev.bloodmobile.BloodActivity;
import dev.bloodmobile.Call;
import java.util.Locale;

/** Accelerometer, gyroscope and magnetic heading sensors. Wire format: examples/host/motion.blood. */
public final class Motion {
    private Motion() {}

    public static void watch(Call call) {
        BloodActivity activity = BloodActivity.current();
        SensorManager manager = activity.getSystemService(SensorManager.class);
        if (manager == null) { call.fail("unavailable"); return; }

        String kind = call.arg(0);
        long intervalMs = call.number(1);
        if (intervalMs <= 0) intervalMs = 100;
        if (intervalMs < 16) intervalMs = 16;
        int periodUs = (int) Math.min(intervalMs * 1000L, Integer.MAX_VALUE);

        Sensor primary;
        Sensor secondary = null;
        switch (kind) {
            case "accelerometer":
                primary = manager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
                break;
            case "gyroscope":
                primary = manager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
                break;
            case "heading":
                primary = manager.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
                if (primary == null) {
                    primary = manager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
                    secondary = manager.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD);
                    if (secondary == null) primary = null;
                }
                break;
            default:
                call.fail("unknown motion kind");
                return;
        }
        if (primary == null) { call.fail("unavailable"); return; }

        final long minStepMs = intervalMs;
        final Sensor firstSensor = primary;
        final Sensor secondSensor = secondary;
        final float[] rot = new float[9];
        final float[] orient = new float[3];
        final float[] lastAccel = new float[3];
        final float[] lastMag = new float[3];
        final boolean[] have = new boolean[2];
        final long[] lastSent = { 0L };

        SensorEventListener listener = new SensorEventListener() {
            @Override public void onSensorChanged(SensorEvent event) {
                int type = event.sensor.getType();
                if (kind.equals("heading") && secondSensor != null) {
                    if (type == Sensor.TYPE_ACCELEROMETER) {
                        System.arraycopy(event.values, 0, lastAccel, 0, 3);
                        have[0] = true;
                    } else if (type == Sensor.TYPE_MAGNETIC_FIELD) {
                        System.arraycopy(event.values, 0, lastMag, 0, 3);
                        have[1] = true;
                    }
                    if (!have[0] || !have[1]) return;
                }
                long now = SystemClock.elapsedRealtime();
                if (now - lastSent[0] < minStepMs) return;

                long ts = System.currentTimeMillis();
                if (kind.equals("accelerometer")) {
                    lastSent[0] = now;
                    // Negate and divide by g to match iOS CoreMotion axes and sign.
                    call.send(
                        "accelerometer",
                        String.format(Locale.ROOT, "%.4f", -event.values[0] / SensorManager.STANDARD_GRAVITY),
                        String.format(Locale.ROOT, "%.4f", -event.values[1] / SensorManager.STANDARD_GRAVITY),
                        String.format(Locale.ROOT, "%.4f", -event.values[2] / SensorManager.STANDARD_GRAVITY),
                        String.valueOf(ts));
                } else if (kind.equals("gyroscope")) {
                    lastSent[0] = now;
                    call.send(
                        "gyroscope",
                        String.format(Locale.ROOT, "%.4f", event.values[0]),
                        String.format(Locale.ROOT, "%.4f", event.values[1]),
                        String.format(Locale.ROOT, "%.4f", event.values[2]),
                        String.valueOf(ts));
                } else {
                    boolean ok = secondSensor == null
                        ? rotationFromVector(event.values, rot)
                        : SensorManager.getRotationMatrix(rot, null, lastAccel, lastMag);
                    if (!ok) return;
                    lastSent[0] = now;
                    SensorManager.getOrientation(rot, orient);
                    double deg = Math.toDegrees(orient[0]);
                    if (deg < 0.0) deg += 360.0;
                    if (deg >= 360.0) deg = 0.0;
                    call.send("heading", String.format(Locale.ROOT, "%.2f", deg), String.valueOf(ts));
                }
            }
            @Override public void onAccuracyChanged(Sensor sensor, int accuracy) {}
        };

        boolean[] stopped = { false };
        Runnable register = () -> {
            manager.registerListener(listener, firstSensor, periodUs);
            if (secondSensor != null) manager.registerListener(listener, secondSensor, periodUs);
        };
        Application app = activity.getApplication();
        Application.ActivityLifecycleCallbacks lifecycle = new Application.ActivityLifecycleCallbacks() {
            @Override public void onActivityPaused(Activity a) {
                if (a == activity) manager.unregisterListener(listener);
            }
            @Override public void onActivityResumed(Activity a) {
                if (a == activity && !stopped[0]) register.run();
            }
            @Override public void onActivityDestroyed(Activity a) {
                if (a == activity) manager.unregisterListener(listener);
            }
            @Override public void onActivityCreated(Activity a, Bundle s) {}
            @Override public void onActivityStarted(Activity a) {}
            @Override public void onActivityStopped(Activity a) {}
            @Override public void onActivitySaveInstanceState(Activity a, Bundle o) {}
        };

        call.onCancel(() -> {
            stopped[0] = true;
            manager.unregisterListener(listener);
            if (app != null) app.unregisterActivityLifecycleCallbacks(lifecycle);
        });
        if (app != null) app.registerActivityLifecycleCallbacks(lifecycle);
        register.run();
    }

    private static boolean rotationFromVector(float[] values, float[] rot) {
        SensorManager.getRotationMatrixFromVector(rot, values);
        return true;
    }
}
