package dev.venule.services;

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
import android.os.Build;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.zone.ZoneOffsetTransition;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Local notifications: delay, calendar date/time, repeating daily/weekly, listing and tap delivery.
 * Wire formats are in framework/core/notifications.blood.
 *
 * <p>Scheduled notifications are stored in SharedPreferences until fired or cancelled so they
 * survive phone restarts. Android shows them within ten minutes, or on time in an app that may set exact
 * alarms. While the phone lies unused it can hold them back for longer.
 */
public final class Notifications {
    private static final String CHANNEL = "venule_default";
    private static final String ACTION_TAP = "dev.venule.ACTION_NOTIFICATION_TAP";
    private static final String EXTRA_ID = "dev.venule.NOTIFICATION_ID";
    private static final String EXTRA_TITLE = "dev.venule.NOTIFICATION_TITLE";
    private static final String EXTRA_BODY = "dev.venule.NOTIFICATION_BODY";

    private static final Object tapLock = new Object();
    private static final List<Call> tapCalls = new ArrayList<>();
    private static final List<String[]> unreadTaps = new ArrayList<>();
    private static boolean intentRegistered;

    private Notifications() {}

    private static void onIntent(Intent intent) {
        if (intent == null || !ACTION_TAP.equals(intent.getAction())) return;
        String id = intent.getStringExtra(EXTRA_ID);
        if (id == null || id.isEmpty()) return;
        String title = intent.getStringExtra(EXTRA_TITLE);
        String body = intent.getStringExtra(EXTRA_BODY);
        intent.setAction(null); // Avoid redelivery if the launch intent is inspected again.
        String[] values = new String[] { id, title == null ? "" : title, body == null ? "" : body };
        synchronized (tapLock) {
            if (tapCalls.isEmpty()) {
                unreadTaps.add(values);
            } else {
                for (Call call : new ArrayList<>(tapCalls)) call.send(values);
            }
        }
    }

    private static Long parseStrictLong(String text) {
        if (text == null || text.isEmpty()) return null;
        try {
            return Long.valueOf(Long.parseLong(text));
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static boolean checkReady(Call call, Context context, String id) {
        if (id.isEmpty()) { call.fail("notification id is required"); return false; }
        if (!context.getSystemService(NotificationManager.class).areNotificationsEnabled()) {
            call.fail("permission denied");
            return false;
        }
        return true;
    }

    /**
     * Resolves local wall-clock time in {@code zone}: spring-forward gap shifts forward by the gap
     * duration; fall-back overlap picks the earlier occurrence. Matches iOS and Clock.fromLocal.
     */
    private static ZonedDateTime resolveLocal(LocalDateTime ldt, ZoneId zone) {
        ZoneOffsetTransition trans = zone.getRules().getTransition(ldt);
        if (trans != null && trans.isOverlap()) {
            return ZonedDateTime.ofLocal(ldt, zone, trans.getOffsetBefore());
        }
        return ldt.atZone(zone);
    }

    private static long nextDailyMs(int hour, int minute, LocalDate minDate, long nowMs, ZoneId zone) {
        LocalDate date = minDate;
        long at = resolveLocal(date.atTime(hour, minute, 0), zone).toInstant().toEpochMilli();
        if (at <= nowMs) {
            at = resolveLocal(date.plusDays(1).atTime(hour, minute, 0), zone).toInstant().toEpochMilli();
        }
        return at;
    }

    private static long nextWeeklyMs(int isoWeekday, int hour, int minute, LocalDate minDate, long nowMs, ZoneId zone) {
        int diff = (isoWeekday - minDate.getDayOfWeek().getValue() + 7) % 7;
        LocalDate date = minDate.plusDays(diff);
        long at = resolveLocal(date.atTime(hour, minute, 0), zone).toInstant().toEpochMilli();
        if (at <= nowMs) {
            at = resolveLocal(date.plusWeeks(1).atTime(hour, minute, 0), zone).toInstant().toEpochMilli();
        }
        return at;
    }

    public static void schedule(Call call) throws JSONException {
        call.answersSoon();
        Context context = VenuleActivity.context();
        String id = call.arg(0);
        if (!checkReady(call, context, id)) return;
        remove(context, id);
        long delaySec = call.number(3);
        long at = System.currentTimeMillis() + delaySec * 1000L;
        JSONObject notification = new JSONObject()
            .put("kind", "after")
            .put("title", call.arg(1))
            .put("body", call.arg(2))
            .put("delay", delaySec)
            .put("at", at);
        if (delaySec <= 0L) {
            show(context, id, notification);
        } else {
            scheduled(context).edit().putString(id, notification.toString()).apply();
            setAlarm(context, id, at);
        }
        call.reply();
    }

    public static void scheduleAt(Call call) throws JSONException {
        call.answersSoon();
        Context context = VenuleActivity.context();
        String id = call.arg(0);
        if (!checkReady(call, context, id)) return;
        Long yearL = parseStrictLong(call.arg(3));
        Long monthL = parseStrictLong(call.arg(4));
        Long dayL = parseStrictLong(call.arg(5));
        Long hourL = parseStrictLong(call.arg(6));
        Long minuteL = parseStrictLong(call.arg(7));
        Long secondL = parseStrictLong(call.arg(8));
        if (yearL == null || monthL == null || dayL == null || hourL == null || minuteL == null || secondL == null) {
            call.fail("invalid date or time");
            return;
        }
        LocalDateTime ldt;
        try {
            int year = Math.toIntExact(yearL.longValue());
            if (year < 1970 || year > 9999) { call.fail("invalid date or time"); return; }
            ldt = LocalDateTime.of(
                year,
                Math.toIntExact(monthL.longValue()),
                Math.toIntExact(dayL.longValue()),
                Math.toIntExact(hourL.longValue()),
                Math.toIntExact(minuteL.longValue()),
                Math.toIntExact(secondL.longValue())
            );
        } catch (DateTimeException | ArithmeticException e) {
            call.fail("invalid date or time");
            return;
        }
        ZoneId zone = ZoneId.systemDefault();
        ZonedDateTime resolved = resolveLocal(ldt, zone);
        long at = resolved.toInstant().toEpochMilli();
        if (at <= System.currentTimeMillis()) {
            call.fail("time is in the past");
            return;
        }
        remove(context, id);
        JSONObject notification = new JSONObject()
            .put("kind", "at")
            .put("title", call.arg(1))
            .put("body", call.arg(2))
            .put("year", resolved.getYear())
            .put("month", resolved.getMonthValue())
            .put("day", resolved.getDayOfMonth())
            .put("hour", resolved.getHour())
            .put("minute", resolved.getMinute())
            .put("second", resolved.getSecond())
            .put("at", at);
        scheduled(context).edit().putString(id, notification.toString()).apply();
        setAlarm(context, id, at);
        call.reply();
    }

    public static void scheduleDaily(Call call) throws JSONException {
        call.answersSoon();
        Context context = VenuleActivity.context();
        String id = call.arg(0);
        if (!checkReady(call, context, id)) return;
        Long hourL = parseStrictLong(call.arg(3));
        Long minuteL = parseStrictLong(call.arg(4));
        if (hourL == null || minuteL == null ||
                hourL.longValue() < 0L || hourL.longValue() > 23L ||
                minuteL.longValue() < 0L || minuteL.longValue() > 59L) {
            call.fail("invalid time");
            return;
        }
        int hour = hourL.intValue();
        int minute = minuteL.intValue();
        ZoneId zone = ZoneId.systemDefault();
        long nowMs = System.currentTimeMillis();
        LocalDate today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate();
        long at = nextDailyMs(hour, minute, today, nowMs, zone);
        remove(context, id);
        JSONObject notification = new JSONObject()
            .put("kind", "daily")
            .put("title", call.arg(1))
            .put("body", call.arg(2))
            .put("hour", hour)
            .put("minute", minute)
            .put("at", at);
        scheduled(context).edit().putString(id, notification.toString()).apply();
        setAlarm(context, id, at);
        call.reply();
    }

    public static void scheduleWeekly(Call call) throws JSONException {
        call.answersSoon();
        Context context = VenuleActivity.context();
        String id = call.arg(0);
        if (!checkReady(call, context, id)) return;
        Long weekdayL = parseStrictLong(call.arg(3));
        if (weekdayL == null || weekdayL.longValue() < 1L || weekdayL.longValue() > 7L) {
            call.fail("invalid weekday");
            return;
        }
        Long hourL = parseStrictLong(call.arg(4));
        Long minuteL = parseStrictLong(call.arg(5));
        if (hourL == null || minuteL == null ||
                hourL.longValue() < 0L || hourL.longValue() > 23L ||
                minuteL.longValue() < 0L || minuteL.longValue() > 59L) {
            call.fail("invalid time");
            return;
        }
        int isoWeekday = weekdayL.intValue();
        int hour = hourL.intValue();
        int minute = minuteL.intValue();
        ZoneId zone = ZoneId.systemDefault();
        long nowMs = System.currentTimeMillis();
        LocalDate today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate();
        long at = nextWeeklyMs(isoWeekday, hour, minute, today, nowMs, zone);
        remove(context, id);
        JSONObject notification = new JSONObject()
            .put("kind", "weekly")
            .put("title", call.arg(1))
            .put("body", call.arg(2))
            .put("weekday", isoWeekday)
            .put("hour", hour)
            .put("minute", minute)
            .put("at", at);
        scheduled(context).edit().putString(id, notification.toString()).apply();
        setAlarm(context, id, at);
        call.reply();
    }

    public static void list(Call call) {
        call.answersSoon();
        Context context = VenuleActivity.context();
        Map<String, ?> all = scheduled(context).getAll();
        List<String> ids = new ArrayList<>(all.keySet());
        Collections.sort(ids);
        List<String> values = new ArrayList<>(ids.size() * 10);
        for (String id : ids) {
            Object raw = all.get(id);
            if (!(raw instanceof String)) continue;
            try {
                JSONObject obj = new JSONObject((String) raw);
                String title = obj.optString("title", "");
                String body = obj.optString("body", "");
                String kind = obj.optString("kind", "after");
                String a = "", b = "", c = "", d = "", e = "", f = "";
                switch (kind) {
                    case "after":
                        a = String.valueOf(obj.optLong("delay", 0L));
                        break;
                    case "at":
                        a = String.valueOf(obj.getInt("year"));
                        b = String.valueOf(obj.getInt("month"));
                        c = String.valueOf(obj.getInt("day"));
                        d = String.valueOf(obj.getInt("hour"));
                        e = String.valueOf(obj.getInt("minute"));
                        f = String.valueOf(obj.optInt("second", 0));
                        break;
                    case "daily":
                        a = String.valueOf(obj.getInt("hour"));
                        b = String.valueOf(obj.getInt("minute"));
                        break;
                    case "weekly":
                        a = String.valueOf(obj.getInt("weekday"));
                        b = String.valueOf(obj.getInt("hour"));
                        c = String.valueOf(obj.getInt("minute"));
                        break;
                    default:
                        continue;
                }
                values.add(id);
                values.add(title);
                values.add(body);
                values.add(kind);
                values.add(a);
                values.add(b);
                values.add(c);
                values.add(d);
                values.add(e);
                values.add(f);
            } catch (JSONException ignored) {}
        }
        call.reply(values.toArray(new String[0]));
    }

    public static void watchTaps(Call call) {
        if (!intentRegistered) {
            intentRegistered = true;
            VenuleActivity.addIntents(Notifications::onIntent);
        }
        List<String[]> pending;
        synchronized (tapLock) {
            tapCalls.add(call);
            pending = new ArrayList<>(unreadTaps);
            unreadTaps.clear();
        }
        call.onCancel(() -> {
            synchronized (tapLock) { tapCalls.remove(call); }
        });
        for (String[] values : pending) call.send(values);
    }

    public static void cancel(Call call) {
        call.answersSoon();
        if (call.arg(0).isEmpty()) { call.fail("notification id is required"); return; }
        remove(VenuleActivity.context(), call.arg(0));
        call.reply();
    }

    public static void cancelAll(Call call) {
        call.answersSoon();
        Context context = VenuleActivity.context();
        for (String id : new ArrayList<>(scheduled(context).getAll().keySet())) remove(context, id);
        context.getSystemService(NotificationManager.class).cancelAll();
        call.reply();
    }

    /** Shows scheduled notifications when alarms fire, and restores alarms after a restart or clock change. */
    public static final class Receiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            SharedPreferences prefs = scheduled(context);
            try {
                String action = intent.getAction();
                if (Intent.ACTION_BOOT_COMPLETED.equals(action)
                        || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
                        || Intent.ACTION_TIMEZONE_CHANGED.equals(action)
                        || Intent.ACTION_TIME_CHANGED.equals(action)) {
                    rescheduleAll(context, prefs);
                } else if (intent.getData() != null) {
                    String id = intent.getData().getSchemeSpecificPart();
                    String raw = prefs.getString(id, null);
                    if (raw == null) return;
                    JSONObject obj = new JSONObject(raw);
                    String kind = obj.optString("kind", "after");
                    if ("daily".equals(kind) || "weekly".equals(kind)) {
                        ZoneId zone = ZoneId.systemDefault();
                        long nowMs = System.currentTimeMillis();
                        long scheduledAt = obj.optLong("at", nowMs);
                        LocalDate firedDate = Instant.ofEpochMilli(scheduledAt).atZone(zone).toLocalDate();
                        LocalDate nowDate = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate();
                        LocalDate minDate = firedDate.plusDays(1);
                        if (nowDate.isAfter(minDate)) minDate = nowDate;
                        long nextAt = "daily".equals(kind)
                            ? nextDailyMs(obj.getInt("hour"), obj.getInt("minute"), minDate, nowMs, zone)
                            : nextWeeklyMs(obj.getInt("weekday"), obj.getInt("hour"), obj.getInt("minute"), minDate, nowMs, zone);
                        obj.put("at", nextAt);
                        prefs.edit().putString(id, obj.toString()).apply();
                        setAlarm(context, id, nextAt);
                    } else {
                        prefs.edit().remove(id).apply();
                        cancelAlarms(context, id);
                    }
                    show(context, id, obj);
                }
            } catch (JSONException e) {
                prefs.edit().clear().apply(); // Not something this class wrote.
            }
        }

        private static void rescheduleAll(Context context, SharedPreferences prefs) throws JSONException {
            ZoneId zone = ZoneId.systemDefault();
            long nowMs = System.currentTimeMillis();
            LocalDate today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate();
            SharedPreferences.Editor editor = prefs.edit();
            boolean changed = false;
            for (String id : new ArrayList<>(prefs.getAll().keySet())) {
                String raw = prefs.getString(id, null);
                if (raw == null) continue;
                JSONObject obj = new JSONObject(raw);
                String kind = obj.optString("kind", "after");
                long at;
                if ("daily".equals(kind)) {
                    at = nextDailyMs(obj.getInt("hour"), obj.getInt("minute"), today, nowMs, zone);
                    obj.put("at", at);
                    editor.putString(id, obj.toString());
                    changed = true;
                } else if ("weekly".equals(kind)) {
                    at = nextWeeklyMs(obj.getInt("weekday"), obj.getInt("hour"), obj.getInt("minute"), today, nowMs, zone);
                    obj.put("at", at);
                    editor.putString(id, obj.toString());
                    changed = true;
                } else if ("at".equals(kind) && obj.has("year")) {
                    LocalDateTime ldt = LocalDateTime.of(
                        obj.getInt("year"), obj.getInt("month"), obj.getInt("day"),
                        obj.getInt("hour"), obj.getInt("minute"), obj.optInt("second", 0));
                    at = resolveLocal(ldt, zone).toInstant().toEpochMilli();
                    obj.put("at", at);
                    editor.putString(id, obj.toString());
                    changed = true;
                } else {
                    at = obj.getLong("at");
                }
                setAlarm(context, id, at);
            }
            if (changed) editor.apply();
        }
    }

    private static SharedPreferences scheduled(Context context) {
        return context.getSharedPreferences("venule_notifications", Context.MODE_PRIVATE);
    }

    private static void setAlarm(Context context, String id, long at) {
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms()) {
            alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm(context, id, false));
            return;
        }
        // Without that permission, an alarm in a window comes soonest, but waits while the phone is dozing. The
        // other kind doesn't, and can be an hour late. Whichever is first ends or renews both.
        alarms.setWindow(AlarmManager.RTC_WAKEUP, at, 10 * 60 * 1000, alarm(context, id, false));
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, alarm(context, id, true));
    }

    /** The data URI makes each id's alarm distinct. */
    private static PendingIntent alarm(Context context, String id, boolean dozing) {
        Intent intent = new Intent(context, Receiver.class).setData(Uri.fromParts("notification", id, null));
        return PendingIntent.getBroadcast(context, dozing ? 1 : 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void cancelAlarms(Context context, String id) {
        for (boolean dozing : new boolean[] {false, true}) {
            context.getSystemService(AlarmManager.class).cancel(alarm(context, id, dozing));
        }
    }

    private static void remove(Context context, String id) {
        cancelAlarms(context, id);
        scheduled(context).edit().remove(id).apply();
        context.getSystemService(NotificationManager.class).cancel(id, 0);
    }

    private static void show(Context context, String id, JSONObject notification) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(
            new NotificationChannel(CHANNEL, "Notifications", NotificationManager.IMPORTANCE_DEFAULT));
        String title = notification.optString("title", "");
        String body = notification.optString("body", "");
        // Opens VenuleActivity directly (Android 12+ forbids BroadcastReceiver trampolines) with the tapped id.
        Intent open = new Intent(context, VenuleActivity.class)
            .setAction(ACTION_TAP)
            .setData(Uri.fromParts("venule-notification", id, null))
            .putExtra(EXTRA_ID, id)
            .putExtra(EXTRA_TITLE, title)
            .putExtra(EXTRA_BODY, body)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent tap = PendingIntent.getActivity(
            context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        manager.notify(id, 0, new Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .build());
    }
}
