package dev.bloodmobile.services;

import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import dev.bloodmobile.BloodActivity;
import dev.bloodmobile.Call;
import java.util.List;
import java.util.Locale;

/** Finding the phone, without Google Play services. Wire formats are in examples/host/location.blood. */
public final class Location {
    private static final long RECENT_NS = 15_000_000_000L;

    private Location() {}

    public static void current(Call call) {
        LocationManager manager = manager(call);
        if (manager == null) return;
        Handler handler = new Handler(Looper.getMainLooper());
        LocationListener[] listener = new LocationListener[1];
        listener[0] = new Listener(fix -> {
            handler.removeCallbacksAndMessages(null);
            manager.removeUpdates(listener[0]);
            call.reply(describe(fix));
        });
        call.onCancel(() -> {
            handler.removeCallbacksAndMessages(null);
            manager.removeUpdates(listener[0]);
        });
        listen(manager, listener[0], 0, 0);
        // Indoors a new fix can take long. One from a moment ago is as good.
        handler.postDelayed(() -> {
            android.location.Location last = newest(manager);
            if (last != null && SystemClock.elapsedRealtimeNanos() - last.getElapsedRealtimeNanos() < RECENT_NS) {
                listener[0].onLocationChanged(last);
            }
        }, 1500);
        handler.postDelayed(() -> {
            manager.removeUpdates(listener[0]);
            call.fail("timeout");
        }, call.number(0) > 0 ? call.number(0) : 10_000);
    }

    /** One partial reply for every move of at least the given meters, until cancelled. */
    public static void watch(Call call) {
        LocationManager manager = manager(call);
        if (manager == null) return;
        LocationListener listener = new Listener(fix -> call.send(describe(fix)));
        call.onCancel(() -> manager.removeUpdates(listener));
        listen(manager, listener, 1000, call.number(0));
    }

    private interface Fix { void found(android.location.Location fix); }

    /** Before Android 11 the other three methods have no default and must be written out. */
    private static final class Listener implements LocationListener {
        private final Fix fix;
        Listener(Fix fix) { this.fix = fix; }
        @Override public void onLocationChanged(android.location.Location location) { fix.found(location); }
        @Override public void onStatusChanged(String provider, int status, Bundle extras) {}
        @Override public void onProviderEnabled(String provider) {}
        @Override public void onProviderDisabled(String provider) {}
    }

    /** Fails the call and returns null when location can't be used. */
    private static LocationManager manager(Call call) {
        BloodActivity activity = BloodActivity.current();
        if (!Permissions.granted(activity, "location")) { call.fail("permission denied"); return null; }
        LocationManager manager = activity.getSystemService(LocationManager.class);
        if (manager == null || !manager.isLocationEnabled()) { call.fail("location disabled"); return null; }
        return manager;
    }

    private static List<String> providers(LocationManager manager) {
        List<String> providers = manager.getProviders(true);
        // Fused already combines the others, and passive only repeats what other apps ask for.
        if (providers.contains("fused")) return List.of("fused");
        providers.remove(LocationManager.PASSIVE_PROVIDER);
        return providers;
    }

    private static void listen(LocationManager manager, LocationListener listener, long everyMs, long meters) {
        for (String provider : providers(manager)) {
            manager.requestLocationUpdates(provider, everyMs, meters, listener, Looper.getMainLooper());
        }
    }

    private static android.location.Location newest(LocationManager manager) {
        android.location.Location newest = null;
        for (String provider : providers(manager)) {
            android.location.Location fix = manager.getLastKnownLocation(provider);
            if (fix != null && (newest == null || fix.getElapsedRealtimeNanos() > newest.getElapsedRealtimeNanos())) newest = fix;
        }
        return newest;
    }

    private static String[] describe(android.location.Location fix) {
        return new String[] {
            String.format(Locale.ROOT, "%.8f", fix.getLatitude()),
            String.format(Locale.ROOT, "%.8f", fix.getLongitude()),
            String.format(Locale.ROOT, "%.2f", fix.getAccuracy()),
            String.valueOf(fix.getTime()),
        };
    }
}
