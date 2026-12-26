package dev.venule.services;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import dev.venule.Call;
import dev.venule.Hidden;
import dev.venule.VenuleActivity;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Finding the phone, without Google Play services, foreground or background. Wire formats: framework/core/location.blood. */
public final class Location {
    private static final long RECENT_NS = 15_000_000_000L;
    private static final String BG_CHANNEL = "venule_location";
    private static final int BG_NOTIFICATION_ID = 4101;
    private static final String EXTRA_TITLE = "dev.venule.LOC_TITLE";
    private static final String EXTRA_TEXT = "dev.venule.LOC_TEXT";

    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final List<BackgroundWatcher> bgWatchers = new ArrayList<>();
    private static String bgTitle = "Location active";
    private static String bgText = "Tracking location in the background";
    private static TrackingService activeService;
    private static final String FOLLOWING = "following"; // What Android has to go on with if it ends the app during a run.
    private static final long MOST_KEPT_BYTES = 8_000_000; // More than a day of fixes, one a second.
    private static LocationListener recorder;

    private Location() {}

    public static void current(Call call) { asking(call, () -> find(call)); }

    private static void find(Call call) {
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
    public static void watch(Call call) { asking(call, () -> follow(call)); }

    private static void follow(Call call) {
        LocationManager manager = manager(call);
        if (manager == null) return;
        LocationListener listener = new Listener(fix -> call.send(describe(fix)));
        call.onCancel(() -> manager.removeUpdates(listener));
        listen(manager, listener, 1000, call.number(0));
    }

    /** Follows location in the background inside a visible foreground service until cancelled. */
    public static void watchBackground(Call call) { asking(call, () -> followInBackground(call)); }

    private static void followInBackground(Call call) {
        LocationManager manager = manager(call);
        if (manager == null) return;
        Context app = VenuleActivity.context().getApplicationContext();
        String missing = checkBackgroundManifest(app);
        if (missing != null) { call.fail(missing); return; }

        long meters = Math.max(0L, call.number(0));
        String title = call.arg(1).isEmpty() ? "Location active" : call.arg(1);
        String text = call.arg(2).isEmpty() ? "Tracking location in the background" : call.arg(2);

        LocationListener listener = new Listener(fix -> call.send(describe(fix)));
        BackgroundWatcher watcher = new BackgroundWatcher(manager, listener);
        bgTitle = title;
        bgText = text;
        bgWatchers.add(watcher);

        try {
            // Started again without a screen, the app may not start the service, but Android already has.
            if (activeService != null) activeService.show(title, text);
            else app.startForegroundService(new Intent(app, TrackingService.class).putExtra(EXTRA_TITLE, title).putExtra(EXTRA_TEXT, text));
        } catch (SecurityException e) {
            bgWatchers.remove(watcher);
            call.fail("permission denied");
            return;
        } catch (IllegalStateException e) {
            bgWatchers.remove(watcher);
            call.fail("background start not allowed");
            return;
        }

        call.onCancel(() -> main.post(() -> stopBackgroundWatcher(watcher)));
        following(app).edit().putBoolean(FOLLOWING, true).putLong("meters", meters)
            .putString("title", title).putString("text", text).apply();
        Hidden.keep("location", true);
        stopRecording(app);
        if (!keptFixes(app).isFile()) { listen(manager, listener, 1000, meters); return; }
        call.inBackground(() -> {
            sendKept(call, app);
            main.post(() -> { if (bgWatchers.contains(watcher)) listen(manager, listener, 1000, meters); });
        });
    }

    private static void stopBackgroundWatcher(BackgroundWatcher watcher) {
        if (!bgWatchers.remove(watcher)) return;
        try { watcher.manager.removeUpdates(watcher.listener); } catch (Exception ignored) {}
        if (!Hidden.offScreen()) { stopUnlessFollowed(); return; }
        // An app that failed is opened again at once and asks to go on. Out of sight it couldn't start the service again.
        main.postDelayed(Location::stopUnlessFollowed, 5000);
    }

    private static void stopUnlessFollowed() { if (bgWatchers.isEmpty()) stopFollowing(VenuleActivity.context()); }

    private static SharedPreferences following(Context app) { return app.getSharedPreferences("venule-location", Context.MODE_PRIVATE); }

    private static void stopFollowing(Context app) {
        following(app).edit().clear().apply();
        stopRecording(app);
        stopTrackingService();
        Hidden.release("location");
    }

    // ---- For a run that goes on although the app can't be opened: see Hidden.run ----

    private static File keptFixes(Context app) { return new File(app.getFilesDir(), "venule-fixes"); }

    private static void record(Context app) {
        LocationManager manager = app.getSystemService(LocationManager.class);
        if (recorder != null || manager == null || !Permissions.granted(app, "location")) return;
        recorder = new Listener(fix -> {
            File file = keptFixes(app);
            if (file.length() > MOST_KEPT_BYTES) return;
            try (FileOutputStream out = new FileOutputStream(file, true)) {
                out.write((String.join(" ", describe(fix)) + "\n").getBytes(StandardCharsets.UTF_8));
            } catch (IOException ignored) {} // The next one may fit.
        });
        listen(manager, recorder, 1000, following(app).getLong("meters", 0));
    }

    private static void stopRecording(Context app) {
        if (recorder == null) return;
        app.getSystemService(LocationManager.class).removeUpdates(recorder);
        recorder = null;
    }

    private static void sendKept(Call call, Context app) {
        File file = keptFixes(app);
        if (!file.isFile()) return;
        try (BufferedReader in = new BufferedReader(new InputStreamReader(new FileInputStream(file), StandardCharsets.UTF_8))) {
            for (String line = in.readLine(); line != null; line = in.readLine()) {
                String[] fix = line.split(" ");
                if (fix.length == 4) call.send(fix); // The last can be cut short.
            }
        } catch (IOException ignored) {}
        file.delete();
    }

    private static void stopAllBackgroundWatchers() {
        for (BackgroundWatcher watcher : new ArrayList<>(bgWatchers)) {
            try { watcher.manager.removeUpdates(watcher.listener); } catch (Exception ignored) {}
        }
        bgWatchers.clear();
        stopFollowing(VenuleActivity.context());
        Hidden.end();
    }

    private static void stopTrackingService() {
        // Android ends an app that stops a service before it showed its notification. One still starting stops itself then.
        if (activeService != null) activeService.stopTracking();
    }

    private static String checkBackgroundManifest(Context app) {
        PackageManager pm = app.getPackageManager();
        ServiceInfo info;
        try {
            info = pm.getServiceInfo(new ComponentName(app, TrackingService.class), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return "manifest missing service dev.venule.services.Location$TrackingService";
        }
        if (app.checkSelfPermission(Manifest.permission.FOREGROUND_SERVICE) != PackageManager.PERMISSION_GRANTED) {
            return "manifest missing permission android.permission.FOREGROUND_SERVICE";
        }
        if (Build.VERSION.SDK_INT >= 34 &&
            app.checkSelfPermission(Manifest.permission.FOREGROUND_SERVICE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            return "manifest missing permission android.permission.FOREGROUND_SERVICE_LOCATION";
        }
        if (Build.VERSION.SDK_INT >= 29 &&
            (info.getForegroundServiceType() & ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION) == 0) {
            return "manifest service dev.venule.services.Location$TrackingService missing foregroundServiceType location";
        }
        return null;
    }

    private static final class BackgroundWatcher {
        final LocationManager manager;
        final LocationListener listener;
        BackgroundWatcher(LocationManager manager, LocationListener listener) {
            this.manager = manager;
            this.listener = listener;
        }
    }

    /** Foreground service keeping GPS updates active in the background with a visible indicator. */
    public static final class TrackingService extends Service {
        @Override
        public int onStartCommand(Intent intent, int flags, int startId) {
            String title = intent != null && intent.getStringExtra(EXTRA_TITLE) != null
                ? intent.getStringExtra(EXTRA_TITLE) : bgTitle;
            String text = intent != null && intent.getStringExtra(EXTRA_TEXT) != null
                ? intent.getStringExtra(EXTRA_TEXT) : bgText;
            boolean again = intent == null && bgWatchers.isEmpty() && following(this).getBoolean(FOLLOWING, false);
            if (again) {
                title = following(this).getString("title", title);
                text = following(this).getString("text", text);
            }
            Notification notification = buildNotification(title, text);
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(BG_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
                } else {
                    startForeground(BG_NOTIFICATION_ID, notification);
                }
            } catch (IllegalStateException | SecurityException e) {
                if (!again) throw e;
                stopSelf(); // Android won't have it without a screen. The app goes on when it is opened.
                return START_NOT_STICKY;
            }
            activeService = this;
            if (again) goOn();
            else if (bgWatchers.isEmpty()) stopTracking();
            return START_STICKY;
        }

        /** Android ended the app during a run, and has started this service again. */
        private void goOn() {
            Context app = getApplicationContext();
            boolean opened = Hidden.run(app, () -> {
                // It didn't ask to go on, unless it is only just being opened.
                if (bgWatchers.isEmpty() && VenuleActivity.current() == null) stopFollowing(app);
            });
            if (!opened) record(app);
            // Once its user has opened it and left again without it asking to go on, it isn't going to.
            VenuleActivity.addLifecycle(new VenuleActivity.Lifecycle() {
                @Override public void onBackground() {
                    VenuleActivity.removeLifecycle(this);
                    stopUnlessFollowed();
                }
            });
        }

        void show(String title, String text) {
            getSystemService(NotificationManager.class).notify(BG_NOTIFICATION_ID, buildNotification(title, text));
        }

        void stopTracking() {
            if (activeService == this) activeService = null;
            try { stopForeground(STOP_FOREGROUND_REMOVE); } catch (Exception ignored) {}
            stopSelf();
        }

        @Override
        public void onTaskRemoved(Intent rootIntent) {
            Location.stopAllBackgroundWatchers();
            super.onTaskRemoved(rootIntent);
        }

        @Override
        public void onDestroy() {
            if (activeService == this) activeService = null;
            super.onDestroy();
        }

        @Override
        public IBinder onBind(Intent intent) { return null; }

        private Notification buildNotification(String title, String text) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                NotificationChannel ch = new NotificationChannel(BG_CHANNEL, "Location tracking", NotificationManager.IMPORTANCE_LOW);
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
            Intent launch = new Intent(this, VenuleActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pi = PendingIntent.getActivity(this, 0, launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            int icon = getApplicationInfo().icon != 0 ? getApplicationInfo().icon : android.R.drawable.ic_menu_mylocation;
            return new Notification.Builder(this, BG_CHANNEL)
                .setSmallIcon(icon)
                .setContentTitle(title)
                .setContentText(text)
                .setOngoing(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setContentIntent(pi)
                .build();
        }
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
    /** Asks for the permission first, unless there is one or nobody to ask. {@code then} finds out what the answer was. */
    private static void asking(Call call, Runnable then) {
        VenuleActivity activity = VenuleActivity.current();
        if (activity == null || Hidden.offScreen() || Permissions.granted(activity, "location")) { then.run(); return; }
        boolean[] cancelled = {false};
        call.onCancel(() -> cancelled[0] = true);
        Permissions.ask(activity, "location", () -> { if (!cancelled[0]) then.run(); });
    }

    private static LocationManager manager(Call call) {
        Context context = VenuleActivity.context();
        if (!Permissions.granted(context, "location")) { call.fail("permission denied"); return null; }
        LocationManager manager = context.getSystemService(LocationManager.class);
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
