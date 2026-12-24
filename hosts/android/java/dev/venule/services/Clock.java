package dev.venule.services;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.icu.text.DateFormat;
import android.icu.text.RelativeDateTimeFormatter;
import android.icu.util.TimeZone;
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
import java.time.zone.ZoneRules;
import java.util.Date;
import java.util.Locale;

/** Date, time, time zones, localized formatting and clock-change notifications. Wire formats: examples/host/clock.blood. */
public final class Clock {
    private Clock() {}

    private static Long parseStrictLong(String text) {
        if (text == null || text.isEmpty()) return null;
        try {
            return Long.valueOf(Long.parseLong(text));
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static ZoneId resolveZone(String name) {
        if (name == null || name.isEmpty()) return ZoneId.systemDefault();
        try {
            return ZoneId.of(name);
        } catch (DateTimeException e) {
            return null;
        }
    }

    private static String[] infoValues(Context context, String[] outState) {
        long nowMs = System.currentTimeMillis();
        ZoneId zone = ZoneId.systemDefault();
        ZonedDateTime zdt = Instant.ofEpochMilli(nowMs).atZone(zone);
        int offset = zdt.getOffset().getTotalSeconds();
        boolean uses24 = android.text.format.DateFormat.is24HourFormat(context);
        if (outState != null && outState.length >= 3) {
            outState[0] = zdt.toLocalDate().toString();
            outState[1] = zone.getId();
            outState[2] = uses24 ? "true" : "false";
        }
        return new String[] {
            String.valueOf(nowMs),
            zone.getId(),
            String.valueOf(offset),
            uses24 ? "true" : "false",
        };
    }

    public static void info(Call call) {
        Context context = VenuleActivity.current();
        call.reply(infoValues(context, null));
    }

    public static void watch(Call call) {
        Context app = VenuleActivity.current().getApplicationContext();
        String[] last = new String[3]; // [day, tz, uses24]
        Object lock = new Object();

        java.util.function.Consumer<String> emit = kind -> {
            String[] values;
            synchronized (lock) {
                String[] info = infoValues(app, last);
                values = new String[] { kind, info[0], info[1], info[2], info[3] };
            }
            call.send(values);
        };

        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null || intent.getAction() == null) return;
                String action = intent.getAction();
                if (Intent.ACTION_TIMEZONE_CHANGED.equals(action)) {
                    emit.accept("time_zone");
                } else if (Intent.ACTION_DATE_CHANGED.equals(action)) {
                    synchronized (lock) {
                        String day = LocalDate.now(ZoneId.systemDefault()).toString();
                        if (day.equals(last[0])) return;
                    }
                    emit.accept("day");
                } else if (Intent.ACTION_TIME_CHANGED.equals(action)) {
                    emit.accept("clock");
                } else if (Intent.ACTION_TIME_TICK.equals(action) || Intent.ACTION_LOCALE_CHANGED.equals(action)) {
                    String nextKind = null;
                    synchronized (lock) {
                        ZoneId zone = ZoneId.systemDefault();
                        String day = LocalDate.now(zone).toString();
                        String tz = zone.getId();
                        String uses24 = android.text.format.DateFormat.is24HourFormat(app) ? "true" : "false";
                        if (!tz.equals(last[1])) nextKind = "time_zone";
                        else if (!day.equals(last[0])) nextKind = "day";
                        else if (!uses24.equals(last[2])) nextKind = "clock";
                    }
                    if (nextKind != null) emit.accept(nextKind);
                }
            }
        };

        call.onCancel(() -> {
            try { app.unregisterReceiver(receiver); } catch (IllegalArgumentException ignored) {}
        });

        IntentFilter filter = new IntentFilter();
        filter.addAction(Intent.ACTION_DATE_CHANGED);
        filter.addAction(Intent.ACTION_TIMEZONE_CHANGED);
        filter.addAction(Intent.ACTION_TIME_CHANGED);
        filter.addAction(Intent.ACTION_TIME_TICK);
        filter.addAction(Intent.ACTION_LOCALE_CHANGED);
        if (Build.VERSION.SDK_INT >= 33) {
            app.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            app.registerReceiver(receiver, filter);
        }
        emit.accept("initial");
    }

    public static void toLocal(Call call) {
        Long epochMs = parseStrictLong(call.arg(0));
        if (epochMs == null) { call.fail("invalid epoch_ms"); return; }
        ZoneId zone = resolveZone(call.arg(1));
        if (zone == null) { call.fail("unknown time zone"); return; }
        ZonedDateTime zdt = Instant.ofEpochMilli(epochMs.longValue()).atZone(zone);
        call.reply(
            String.valueOf(zdt.getYear()),
            String.valueOf(zdt.getMonthValue()),
            String.valueOf(zdt.getDayOfMonth()),
            String.valueOf(zdt.getDayOfWeek().getValue()),
            String.valueOf(zdt.getHour()),
            String.valueOf(zdt.getMinute()),
            String.valueOf(zdt.getSecond()),
            String.valueOf(zdt.getOffset().getTotalSeconds())
        );
    }

    public static void fromLocal(Call call) {
        Long yearL = parseStrictLong(call.arg(0));
        Long monthL = parseStrictLong(call.arg(1));
        Long dayL = parseStrictLong(call.arg(2));
        Long hourL = parseStrictLong(call.arg(3));
        Long minuteL = parseStrictLong(call.arg(4));
        Long secondL = parseStrictLong(call.arg(5));
        if (yearL == null || monthL == null || dayL == null || hourL == null || minuteL == null || secondL == null) {
            call.fail("invalid date or time");
            return;
        }
        long y = yearL.longValue();
        if (y < -999999L || y > 999999L) { call.fail("invalid date or time"); return; }
        LocalDateTime ldt;
        try {
            ldt = LocalDateTime.of(
                (int) y,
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
        ZoneId zone = resolveZone(call.arg(6));
        if (zone == null) { call.fail("unknown time zone"); return; }

        ZoneRules rules = zone.getRules();
        ZoneOffsetTransition trans = rules.getTransition(ldt);
        if (trans != null && trans.isGap()) {
            ZonedDateTime shifted = ldt.atZone(zone);
            call.reply(
                "gap",
                String.valueOf(shifted.toInstant().toEpochMilli()),
                String.valueOf(shifted.getOffset().getTotalSeconds()),
                String.valueOf(shifted.getYear()),
                String.valueOf(shifted.getMonthValue()),
                String.valueOf(shifted.getDayOfMonth()),
                String.valueOf(shifted.getDayOfWeek().getValue()),
                String.valueOf(shifted.getHour()),
                String.valueOf(shifted.getMinute()),
                String.valueOf(shifted.getSecond())
            );
        } else if (trans != null && trans.isOverlap()) {
            ZonedDateTime earlier = ZonedDateTime.ofLocal(ldt, zone, trans.getOffsetBefore());
            ZonedDateTime later = ZonedDateTime.ofLocal(ldt, zone, trans.getOffsetAfter());
            call.reply(
                "ambiguous",
                String.valueOf(earlier.toInstant().toEpochMilli()),
                String.valueOf(earlier.getOffset().getTotalSeconds()),
                String.valueOf(earlier.getYear()),
                String.valueOf(earlier.getMonthValue()),
                String.valueOf(earlier.getDayOfMonth()),
                String.valueOf(earlier.getDayOfWeek().getValue()),
                String.valueOf(earlier.getHour()),
                String.valueOf(earlier.getMinute()),
                String.valueOf(earlier.getSecond()),
                String.valueOf(later.toInstant().toEpochMilli()),
                String.valueOf(later.getOffset().getTotalSeconds())
            );
        } else {
            ZonedDateTime exact = ldt.atZone(zone);
            call.reply(
                "exact",
                String.valueOf(exact.toInstant().toEpochMilli()),
                String.valueOf(exact.getOffset().getTotalSeconds()),
                String.valueOf(exact.getYear()),
                String.valueOf(exact.getMonthValue()),
                String.valueOf(exact.getDayOfMonth()),
                String.valueOf(exact.getDayOfWeek().getValue()),
                String.valueOf(exact.getHour()),
                String.valueOf(exact.getMinute()),
                String.valueOf(exact.getSecond())
            );
        }
    }

    public static void format(Call call) {
        Long epochMs = parseStrictLong(call.arg(0));
        if (epochMs == null) { call.fail("invalid epoch_ms"); return; }
        String style = call.arg(1);
        ZoneId zone = resolveZone(call.arg(2));
        if (zone == null) { call.fail("unknown time zone"); return; }

        Context context = VenuleActivity.current();
        boolean is24 = android.text.format.DateFormat.is24HourFormat(context);
        Locale locale = Locale.getDefault();
        DateFormat df;
        switch (style) {
            case "day_month":
                df = DateFormat.getInstanceForSkeleton("dMMM", locale);
                break;
            case "date_short":
                df = DateFormat.getDateInstance(DateFormat.SHORT, locale);
                break;
            case "date_medium":
                df = DateFormat.getDateInstance(DateFormat.MEDIUM, locale);
                break;
            case "date_full":
                df = DateFormat.getDateInstance(DateFormat.FULL, locale);
                break;
            case "time_short":
                df = DateFormat.getInstanceForSkeleton(is24 ? "Hm" : "hm", locale);
                break;
            case "date_time_short":
                df = DateFormat.getInstanceForSkeleton(is24 ? "yMMMdHm" : "yMMMdhm", locale);
                break;
            case "weekday_short":
                df = DateFormat.getInstanceForSkeleton("EEE", locale);
                break;
            case "weekday_long":
                df = DateFormat.getInstanceForSkeleton("EEEE", locale);
                break;
            case "month_year":
                df = DateFormat.getInstanceForSkeleton("yMMMM", locale);
                break;
            default:
                call.fail("unknown format style");
                return;
        }
        df.setTimeZone(TimeZone.getTimeZone(zone.getId()));
        call.reply(df.format(new Date(epochMs.longValue())));
    }

    public static void formatRelative(Call call) {
        Long epochMs = parseStrictLong(call.arg(0));
        if (epochMs == null) { call.fail("invalid epoch_ms"); return; }
        String refArg = call.arg(1);
        long refMs;
        if (refArg.isEmpty()) {
            refMs = System.currentTimeMillis();
        } else {
            Long parsed = parseStrictLong(refArg);
            if (parsed == null) { call.fail("invalid reference_ms"); return; }
            refMs = parsed.longValue();
        }

        long diffMs = epochMs.longValue() - refMs;
        long absSec = Math.abs(diffMs) / 1000L;
        RelativeDateTimeFormatter rf = RelativeDateTimeFormatter.getInstance(Locale.getDefault());
        String result;
        if (absSec < 1L) {
            result = rf.format(RelativeDateTimeFormatter.Direction.PLAIN, RelativeDateTimeFormatter.AbsoluteUnit.NOW);
        } else {
            RelativeDateTimeFormatter.Direction dir = diffMs < 0L
                ? RelativeDateTimeFormatter.Direction.LAST
                : RelativeDateTimeFormatter.Direction.NEXT;
            if (absSec < 60L) {
                result = rf.format((double) absSec, dir, RelativeDateTimeFormatter.RelativeUnit.SECONDS);
            } else if (absSec < 3600L) {
                result = rf.format((double) (absSec / 60L), dir, RelativeDateTimeFormatter.RelativeUnit.MINUTES);
            } else if (absSec < 86400L) {
                result = rf.format((double) (absSec / 3600L), dir, RelativeDateTimeFormatter.RelativeUnit.HOURS);
            } else {
                long days = absSec / 86400L;
                if (days == 1L) {
                    result = rf.format(dir, RelativeDateTimeFormatter.AbsoluteUnit.DAY);
                } else if (days < 7L) {
                    result = rf.format((double) days, dir, RelativeDateTimeFormatter.RelativeUnit.DAYS);
                } else if (days < 30L) {
                    long weeks = days / 7L;
                    result = weeks == 1L
                        ? rf.format(dir, RelativeDateTimeFormatter.AbsoluteUnit.WEEK)
                        : rf.format((double) weeks, dir, RelativeDateTimeFormatter.RelativeUnit.WEEKS);
                } else if (days < 365L) {
                    long months = days / 30L;
                    result = months == 1L
                        ? rf.format(dir, RelativeDateTimeFormatter.AbsoluteUnit.MONTH)
                        : rf.format((double) months, dir, RelativeDateTimeFormatter.RelativeUnit.MONTHS);
                } else {
                    long years = days / 365L;
                    result = years == 1L
                        ? rf.format(dir, RelativeDateTimeFormatter.AbsoluteUnit.YEAR)
                        : rf.format((double) years, dir, RelativeDateTimeFormatter.RelativeUnit.YEARS);
                }
            }
        }
        call.reply(result == null ? "" : result);
    }
}
