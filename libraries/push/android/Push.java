package dev.venule.services;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.messaging.FirebaseMessaging;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import dev.venule.Call;
import dev.venule.Hidden;
import dev.venule.R;
import dev.venule.VenuleActivity;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONException;

/** Pushes from Firebase Cloud Messaging. Wire formats: push.blood. */
public final class Push {
    private static final String TAG = "VenulePush", CHANNEL = "venule_push", MESSAGE_ID = "google.message_id";
    private static final int MOST_KEPT = 50;

    private static final Handler main = new Handler(Looper.getMainLooper());
    // All on the main thread.
    private static final List<Call> watchers = new ArrayList<>(), addressWatchers = new ArrayList<>();
    private static boolean listening;
    private static String address;
    private static volatile boolean showsWhileOpen;

    private Push() {}

    public static void watch(Call call) {
        showsWhileOpen = call.arg(0).equals("show");
        add(watchers, call);
        for (String[] values : takeKept(VenuleActivity.context())) call.send(values);
        if (listening) return;
        listening = true;
        VenuleActivity.addIntents(intent -> {
            Bundle extras = intent.getExtras();
            if (extras == null || !extras.containsKey(MESSAGE_ID)) return;
            tellApp(VenuleActivity.context(), describe("tapped", new RemoteMessage(extras)));
        });
    }

    public static void watchAddress(Call call) {
        add(addressWatchers, call);
        if (address != null) call.send(address, "fcm");
        FirebaseMessaging messaging = FirebaseMessaging.getInstance();
        messaging.setAutoInitEnabled(true); // Also goes on trying without a network, and hears of new addresses.
        messaging.register().addOnCompleteListener(done -> { // onRegistered has the address.
            if (done.isSuccessful()) return;
            Log.w(TAG, "no address", done.getException());
            if (isOffline(done.getException())) return;
            addressWatchers.remove(call);
            call.fail("unavailable");
        });
    }

    public static void stop(Call call) {
        FirebaseMessaging messaging = FirebaseMessaging.getInstance();
        messaging.setAutoInitEnabled(false);
        messaging.unregister().addOnCompleteListener(done -> {
            address = null;
            if (done.isSuccessful()) call.reply(); else call.fail(isOffline(done.getException()) ? "unreachable" : "unavailable");
        });
    }

    public static void clear(Call call) {
        VenuleActivity.context().getSystemService(NotificationManager.class).cancelAll();
        call.reply();
    }

    public static void badge(Call call) { call.fail("unavailable"); }

    /** Whether trying again may help. */
    private static boolean isOffline(Throwable error) {
        for (; error != null; error = error.getCause()) {
            if (error instanceof java.net.UnknownHostException || error instanceof java.net.SocketTimeoutException) return true;
            String said = String.valueOf(error.getMessage());
            // Firebase's own words, also for a server that didn't answer.
            if (said.contains("SERVICE_NOT_AVAILABLE") || said.contains("INTERNAL_SERVER_ERROR") || said.contains("InternalServerError")
                || said.contains("Firebase Installations Service is unavailable")) return true;
        }
        return false;
    }

    private static void add(List<Call> calls, Call call) {
        calls.add(call);
        call.onCancel(() -> calls.remove(call));
    }

    private static String[] describe(String how, RemoteMessage message) {
        RemoteMessage.Notification shown = message.getNotification();
        List<String> values = new ArrayList<>();
        values.add(how);
        values.add(shown == null || shown.getTitle() == null ? "" : shown.getTitle());
        values.add(shown == null || shown.getBody() == null ? "" : shown.getBody());
        for (Map.Entry<String, String> one : new TreeMap<>(message.getData()).entrySet()) {
            values.add(one.getKey());
            values.add(one.getValue());
        }
        return values.toArray(new String[0]);
    }

    private static void tellApp(Context context, String[] values) {
        watchers.removeIf(call -> !call.isOpen());
        if (watchers.isEmpty()) keep(context, values);
        for (Call call : new ArrayList<>(watchers)) call.send(values);
    }

    // ---- What came while the app wasn't there. On Android 9 to 11 it can't be opened out of sight, and has it later. ----

    private static SharedPreferences kept(Context context) { return context.getSharedPreferences("venule_push", Context.MODE_PRIVATE); }

    private static List<String[]> readKept(Context context) {
        List<String[]> all = new ArrayList<>();
        try {
            JSONArray saved = new JSONArray(kept(context).getString("kept", "[]"));
            for (int i = 0; i < saved.length(); i++) {
                String[] values = new String[saved.getJSONArray(i).length()];
                for (int j = 0; j < values.length; j++) values[j] = saved.getJSONArray(i).getString(j);
                all.add(values);
            }
        } catch (JSONException e) {
            all.clear(); // Not something this class wrote.
        }
        return all;
    }

    private static void keep(Context context, String[] values) {
        List<String[]> all = readKept(context);
        all.add(values);
        JSONArray saved = new JSONArray();
        for (String[] one : all.subList(Math.max(0, all.size() - MOST_KEPT), all.size())) {
            JSONArray line = new JSONArray();
            for (String value : one) line.put(value);
            saved.put(line);
        }
        kept(context).edit().putString("kept", saved.toString()).apply();
    }

    private static List<String[]> takeKept(Context context) {
        List<String[]> all = readKept(context);
        if (!all.isEmpty()) kept(context).edit().remove("kept").apply();
        return all;
    }

    // ---- What Android starts ----

    /** Tells Firebase which project the app belongs to, before anything else runs. */
    public static final class Start extends ContentProvider {
        @Override
        public boolean onCreate() {
            Context app = getContext();
            app.getSystemService(NotificationManager.class).createNotificationChannel(
                // High is what shows it over other apps for a moment, as iPhones do.
                new NotificationChannel(CHANNEL, app.getString(R.string.venule_push_channel), NotificationManager.IMPORTANCE_HIGH));
            if (!FirebaseApp.getApps(app).isEmpty()) return true; // The app has set it up itself.
            try {
                Bundle about = app.getPackageManager().getApplicationInfo(app.getPackageName(), PackageManager.GET_META_DATA).metaData;
                String id = about.getString("dev.venule.push.app_id");
                FirebaseApp.initializeApp(app, new FirebaseOptions.Builder().setApplicationId(id).setGcmSenderId(id.split(":")[1])
                    .setApiKey(about.getString("dev.venule.push.api_key")).setProjectId(about.getString("dev.venule.push.project_id")).build());
            } catch (PackageManager.NameNotFoundException | RuntimeException e) {
                Log.e(TAG, "the Firebase values can't be used", e); // The app itself still works.
            }
            return true;
        }

        @Override public Cursor query(Uri uri, String[] columns, String where, String[] values, String order) { return null; }
        @Override public String getType(Uri uri) { return null; }
        @Override public Uri insert(Uri uri, ContentValues values) { return null; }
        @Override public int delete(Uri uri, String where, String[] values) { return 0; }
        @Override public int update(Uri uri, ContentValues values, String where, String[] others) { return 0; }
    }

    /**
     * Hears data, and notifications while the app is on the screen. Google shows the others by itself. Not on the main
     * thread, and Android may stop the app when these return.
     */
    public static final class Messages extends FirebaseMessagingService {
        @Override
        public void onRegistered(String id) {
            main.post(() -> {
                if (id.equals(address)) return;
                address = id;
                for (Call call : new ArrayList<>(addressWatchers)) call.send(id, "fcm");
            });
        }

        @Override
        public void onMessageReceived(RemoteMessage message) {
            Context app = getApplicationContext();
            boolean silent = message.getNotification() == null;
            CountDownLatch done = new CountDownLatch(1);
            boolean[] seen = {false};
            main.post(() -> {
                if (silent) {
                    tellApp(app, describe("silent", message));
                    if (!Hidden.run(app, done::countDown)) done.countDown();
                    return;
                }
                seen[0] = !Hidden.offScreen();
                if (seen[0]) tellApp(app, describe("arrived", message));
                done.countDown();
            });
            try {
                if (!done.await(20, TimeUnit.SECONDS)) return;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            if (!silent && (showsWhileOpen || !seen[0])) show(app, message); // Not seen: the app was left just as it came.
        }

        private static void show(Context app, RemoteMessage message) {
            RemoteMessage.Notification sent = message.getNotification();
            // The same as in the ones Google shows, so that a tap reads the same.
            Intent open = new Intent(app, VenuleActivity.class).putExtras(message.toIntent())
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int number = (int) SystemClock.uptimeMillis();
            NotificationManager manager = app.getSystemService(NotificationManager.class);
            String channel = sent.getChannelId();
            Notification.Builder made = new Notification.Builder(app, channel != null && manager.getNotificationChannel(channel) != null ? channel : CHANNEL)
                .setSmallIcon(R.drawable.venule_push).setContentTitle(sent.getTitle()).setContentText(sent.getBody())
                .setStyle(new Notification.BigTextStyle().bigText(sent.getBody())).setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(app, number, open, PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_IMMUTABLE));
            if (sent.getNotificationCount() != null) made.setNumber(sent.getNotificationCount());
            Bitmap picture = sent.getImageUrl() == null ? null : load(sent.getImageUrl().toString());
            if (picture != null) made.setLargeIcon(picture).setStyle(new Notification.BigPictureStyle().bigPicture(picture).bigLargeIcon((Bitmap) null));
            String tag = sent.getTag();
            manager.notify(tag != null ? tag : "push:" + number, 0, made.build());
        }

        /** Null if it doesn't come soon, or isn't a picture. */
        private static Bitmap load(String url) {
            try {
                HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(4000);
                connection.setReadTimeout(4000);
                try (InputStream in = connection.getInputStream()) {
                    return BitmapFactory.decodeStream(in);
                } finally {
                    connection.disconnect();
                }
            } catch (IOException | RuntimeException e) {
                Log.w(TAG, "no picture for a notification", e);
                return null;
            }
        }
    }
}
