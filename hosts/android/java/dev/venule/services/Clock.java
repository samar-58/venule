package dev.venule.services;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.icu.text.DateFormat;
import android.icu.text.DateFormatSymbols;
import android.icu.text.NumberFormat;
import android.icu.text.RelativeDateTimeFormatter;
import android.icu.text.SimpleDateFormat;
import android.icu.util.BuddhistCalendar;
import android.icu.util.Calendar;
import android.icu.util.GregorianCalendar;
import android.icu.util.TaiwanCalendar;
import android.icu.util.TimeZone;
import android.os.Build;
import dev.venule.Call;
import dev.venule.VenuleActivity;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.zone.ZoneOffsetTransition;
import java.time.zone.ZoneRules;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** Date, time, time zones, localized formatting and clock-change notifications. Wire formats: framework/core/clock.blood. */
public final class Clock {
    private static final ExecutorService work = Executors.newSingleThreadExecutor();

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
        Context context = VenuleActivity.context();
        call.reply(infoValues(context, null));
    }

    public static void watch(Call call) {
        Context app = VenuleActivity.context().getApplicationContext();
        String[] last = new String[2]; // The day and the zone.
        List<String> lastWords = new ArrayList<>();

        // Sends a reply if anything changed, or in any case when the clock was set. Off the main thread, and one
        // at a time, so that the last reply is also the newest.
        Consumer<Boolean> emit = clockWasSet -> work.execute(() -> {
            String[] now = new String[3];
            String[] info = infoValues(app, now);
            List<String> words = new ArrayList<>();
            words.add(info[3]);
            words.addAll(dateWords(now[2].equals("true")));
            String why = last[0] == null ? "initial" : !now[1].equals(last[1]) ? "time_zone"
                : !now[0].equals(last[0]) ? "day" : clockWasSet || !words.equals(lastWords) ? "clock" : null;
            if (why == null) return;
            last[0] = now[0];
            last[1] = now[1];
            lastWords.clear();
            lastWords.addAll(words);
            List<String> values = new ArrayList<>(Arrays.asList(why, info[0], info[1], info[2]));
            values.addAll(words);
            call.send(offsetTable(ZoneId.of(now[1])), values.toArray(new String[0]));
        });

        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                emit.accept(Intent.ACTION_TIME_CHANGED.equals(intent.getAction()));
            }
        };
        Runnable language = () -> emit.accept(false);

        call.onCancel(() -> {
            try { app.unregisterReceiver(receiver); } catch (IllegalArgumentException ignored) {}
            Languages.removeLocaleWatcher(language);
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
        Languages.addLocaleWatcher(language);
        emit.accept(false);
    }

    private static final String[] STYLES = {
        "day_month", "date_short", "date_medium", "date_full", "time_short",
        "date_time_short", "weekday_short", "weekday_long", "month_year", "day_month_time",
    };

    /** How the phone writes dates and times: what a {@code clock.watch} reply says after the clock itself. */
    private static List<String> dateWords(boolean is24) {
        Locale locale = Languages.locale();
        // The app counts in Gregorian months. Calendars that only number the years differently fit too; for the
        // others the phone writes Gregorian dates.
        Calendar calendar = Calendar.getInstance(locale);
        int shift = calendar instanceof BuddhistCalendar ? 543 : calendar instanceof TaiwanCalendar ? -1911 : 0;
        if (shift == 0) calendar = new GregorianCalendar(locale);
        DateFormatSymbols names = new DateFormatSymbols(calendar, locale);
        String[] halves = names.getAmPmStrings(), eras = names.getEras();
        List<String> words = new ArrayList<>(Arrays.asList(
            NumberFormat.getIntegerInstance(locale).format(0), halves[0], halves[1],
            eras.length == 0 ? "" : eras[eras.length - 1], String.valueOf(shift)));
        for (String style : STYLES) {
            DateFormat format = formatter(style, locale, is24, calendar);
            words.add(format instanceof SimpleDateFormat ? ((SimpleDateFormat) format).toPattern() : "");
        }
        int[] uses = { DateFormatSymbols.FORMAT, DateFormatSymbols.STANDALONE };
        int[] widths = { DateFormatSymbols.ABBREVIATED, DateFormatSymbols.WIDE };
        for (int use : uses) {
            for (int width : widths) words.addAll(Arrays.asList(names.getMonths(use, width)).subList(0, 12));
        }
        for (int use : uses) {
            for (int width : widths) {
                String[] days = names.getWeekdays(use, width); // From Sunday, at 1.
                words.addAll(Arrays.asList(days).subList(2, 8));
                words.add(days[1]);
            }
        }
        return words;
    }

    /** Every offset {@code zone} has from 1900 to 2100, as {@code clock.watch} sends them. */
    private static byte[] offsetTable(ZoneId zone) {
        ZoneRules rules = zone.getRules();
        Instant start = Instant.parse("1900-01-01T00:00:00Z"), end = Instant.parse("2100-01-01T00:00:00Z");
        List<ZoneOffsetTransition> changes = new ArrayList<>();
        ZoneOffsetTransition next = rules.nextTransition(start.minusSeconds(1));
        while (next != null && !next.getInstant().isAfter(end)) {
            changes.add(next);
            next = rules.nextTransition(next.getInstant());
        }
        ByteBuffer out = ByteBuffer.allocate(4 + 12 * changes.size()).order(ByteOrder.LITTLE_ENDIAN);
        out.putInt(rules.getOffset(start.minusSeconds(1)).getTotalSeconds());
        for (ZoneOffsetTransition change : changes) {
            out.putLong(change.toEpochSecond()).putInt(change.getOffsetAfter().getTotalSeconds());
        }
        return out.array();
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

        Context context = VenuleActivity.context();
        boolean is24 = android.text.format.DateFormat.is24HourFormat(context);
        Locale locale = Languages.locale();
        DateFormat df = formatter(style, locale, is24, Calendar.getInstance(locale));
        if (df == null) { call.fail("unknown format style"); return; }
        df.setTimeZone(TimeZone.getTimeZone(zone.getId()));
        call.reply(df.format(new Date(epochMs.longValue())));
    }

    /** The formatter for a style of {@code clock.format}, or null if there is no such style. */
    private static DateFormat formatter(String style, Locale locale, boolean is24, Calendar calendar) {
        String time = is24 ? "Hm" : "hm";
        switch (style) {
            case "day_month": return DateFormat.getInstanceForSkeleton(calendar, "dMMM", locale);
            case "date_short": return DateFormat.getDateInstance(calendar, DateFormat.SHORT, locale);
            case "date_medium": return DateFormat.getDateInstance(calendar, DateFormat.MEDIUM, locale);
            case "date_full": return DateFormat.getDateInstance(calendar, DateFormat.FULL, locale);
            case "time_short": return DateFormat.getInstanceForSkeleton(calendar, time, locale);
            case "date_time_short": return DateFormat.getInstanceForSkeleton(calendar, "yMMMd" + time, locale);
            case "weekday_short": return DateFormat.getInstanceForSkeleton(calendar, "EEE", locale);
            case "weekday_long": return DateFormat.getInstanceForSkeleton(calendar, "EEEE", locale);
            case "month_year": return DateFormat.getInstanceForSkeleton(calendar, "yMMMM", locale);
            case "day_month_time": return DateFormat.getInstanceForSkeleton(calendar, "MMMd" + time, locale);
            default: return null;
        }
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
        RelativeDateTimeFormatter rf = RelativeDateTimeFormatter.getInstance(Languages.locale());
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
