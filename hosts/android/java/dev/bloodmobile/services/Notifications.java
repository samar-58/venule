package dev.bloodmobile.services;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import dev.bloodmobile.BloodActivity;
import dev.bloodmobile.Call;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Local notifications. Wire formats are in examples/host/notifications.blood.
 *
 * <p>Scheduled ones are kept in a file until they are shown, because Android forgets alarms when the
 * phone restarts. The app doesn't run for any of this.
 */
public final class Notifications {
    private static final String CHANNEL = "blood_mobile_default";

    private Notifications() {}

    public static void schedule(Call call) throws JSONException {
        Context context = BloodActivity.current();
        String id = call.arg(0);
        if (id.isEmpty()) { call.fail("notification id is required"); return; }
        if (!context.getSystemService(NotificationManager.class).areNotificationsEnabled()) {
            call.fail("permission denied");
            return;
        }
        remove(context, id);
        long at = System.currentTimeMillis() + call.number(3) * 1000;
        JSONObject notification = new JSONObject().put("title", call.arg(1)).put("body", call.arg(2)).put("at", at);
        if (call.number(3) <= 0) {
            show(context, id, notification);
        } else {
            scheduled(context).edit().putString(id, notification.toString()).apply();
            setAlarm(context, id, at);
        }
        call.reply();
    }

    public static void cancel(Call call) {
        if (call.arg(0).isEmpty()) { call.fail("notification id is required"); return; }
        remove(BloodActivity.current(), call.arg(0));
        call.reply();
    }

    public static void cancelAll(Call call) {
        Context context = BloodActivity.current();
        for (String id : scheduled(context).getAll().keySet()) remove(context, id);
        context.getSystemService(NotificationManager.class).cancelAll();
        call.reply();
    }

    /** Shows a scheduled notification when its alarm goes off, and sets the alarms again after a restart. */
    public static final class Receiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            SharedPreferences scheduled = scheduled(context);
            try {
                if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())
                        || Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) {
                    for (String id : scheduled.getAll().keySet()) {
                        setAlarm(context, id, new JSONObject(scheduled.getString(id, "")).getLong("at"));
                    }
                } else if (intent.getData() != null) {
                    String id = intent.getData().getSchemeSpecificPart();
                    String notification = scheduled.getString(id, null);
                    if (notification == null) return;
                    scheduled.edit().remove(id).apply();
                    show(context, id, new JSONObject(notification));
                }
            } catch (JSONException e) {
                scheduled.edit().clear().apply(); // Not something this class wrote.
            }
        }
    }

    private static SharedPreferences scheduled(Context context) {
        return context.getSharedPreferences("blood_notifications", Context.MODE_PRIVATE);
    }

    private static void setAlarm(Context context, String id, long at) {
        // Exact alarms need a permission users must grant in Settings. This one can be a little late.
        context.getSystemService(AlarmManager.class)
            .setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm(context, id));
    }

    /** The data URI makes each id's alarm distinct. */
    private static PendingIntent alarm(Context context, String id) {
        Intent intent = new Intent(context, Receiver.class).setData(Uri.fromParts("notification", id, null));
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE);
    }

    private static void remove(Context context, String id) {
        context.getSystemService(AlarmManager.class).cancel(alarm(context, id));
        scheduled(context).edit().remove(id).apply();
        context.getSystemService(NotificationManager.class).cancel(id, 0);
    }

    private static void show(Context context, String id, JSONObject notification) throws JSONException {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(
            new NotificationChannel(CHANNEL, "Notifications", NotificationManager.IMPORTANCE_DEFAULT));
        // Opens the app, or brings it back as it was.
        Intent open = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        manager.notify(id, 0, new Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(notification.getString("title"))
            .setContentText(notification.getString("body"))
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
            .build());
    }
}
