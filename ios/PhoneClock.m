// Date, time, time zones, localized formatting and clock-change notifications.
// Wire formats: framework/core/clock.blood.
#import "PhoneServices.h"
#import "PhoneLanguages.h"
#import <errno.h>
#import <math.h>
#import <stdlib.h>

static BOOL parseStrictInt64(NSString *text, int64_t *out) {
    if (text.length == 0) return NO;
    const char *s = text.UTF8String;
    if (!s || s[0] == '\0') return NO;
    char *end = NULL;
    errno = 0;
    long long v = strtoll(s, &end, 10);
    if (errno != 0 || end == s || *end != '\0') return NO;
    *out = (int64_t)v;
    return YES;
}

static int64_t divFloor64(int64_t a, int64_t b) {
    int64_t q = a / b;
    int64_t r = a % b;
    if (r != 0 && ((r < 0) != (b < 0))) q -= 1;
    return q;
}

static BOOL isLeapYear(int32_t year) {
    int64_t y = (int64_t)year;
    return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
}

static int32_t daysInMonth(int32_t year, int32_t month) {
    switch (month) {
        case 1: case 3: case 5: case 7: case 8: case 10: case 12: return 31;
        case 4: case 6: case 9: case 11: return 30;
        case 2: return isLeapYear(year) ? 29 : 28;
        default: return 0;
    }
}

static int64_t daysFromCivil(int32_t year, int32_t month, int32_t day) {
    int64_t y = (int64_t)year - (month <= 2 ? 1 : 0);
    int64_t era = divFloor64(y, 400);
    int64_t yoe = y - era * 400;
    int64_t m = (int64_t)month;
    int64_t doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + (int64_t)day - 1;
    int64_t doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + doe - 719468;
}

typedef struct {
    int32_t year, month, day, weekday, hour, minute, second;
} CivilParts;

static CivilParts civilFromLocalSec(int64_t localSec) {
    int64_t days = divFloor64(localSec, 86400);
    int64_t secOfDay = localSec - days * 86400;
    int64_t z = days + 719468;
    int64_t era = divFloor64(z, 146097);
    int64_t doe = z - era * 146097;
    int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int64_t y = yoe + era * 400;
    int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    int64_t mp = (5 * doy + 2) / 153;
    int32_t day = (int32_t)(doy - (153 * mp + 2) / 5 + 1);
    int32_t month = (int32_t)(mp + (mp < 10 ? 3 : -9));
    int32_t year = (int32_t)(y + (month <= 2 ? 1 : 0));
    // 1970-01-01 (days == 0) was Thursday (ISO 4).
    int64_t wd0 = days + 3 - divFloor64(days + 3, 7) * 7;
    CivilParts out = {
        .year = year,
        .month = month,
        .day = day,
        .weekday = (int32_t)(wd0 + 1),
        .hour = (int32_t)(secOfDay / 3600),
        .minute = (int32_t)((secOfDay % 3600) / 60),
        .second = (int32_t)(secOfDay % 60),
    };
    return out;
}

static NSTimeZone *resolveTimeZone(NSString *name) {
    if (name.length == 0) {
        [NSTimeZone resetSystemTimeZone];
        return [NSTimeZone systemTimeZone];
    }
    return [NSTimeZone timeZoneWithName:name];
}

static BOOL phoneUses24Hour(void) {
    NSString *fmt = [NSDateFormatter dateFormatFromTemplate:@"j"
                                                    options:0
                                                     locale:[NSLocale autoupdatingCurrentLocale]];
    return fmt != nil && ([fmt containsString:@"H"] || [fmt containsString:@"k"]);
}

static int32_t offsetAtSec(NSTimeZone *tz, int64_t epochSec) {
    return (int32_t)[tz secondsFromGMTForDate:[NSDate dateWithTimeIntervalSince1970:(double)epochSec]];
}

/// The formatter for a style of `clock.format`, or nil if there is no such style. `asPhone` is whether `locale`
/// knows which clock the person wants; only the phone's own does.
static NSDateFormatter *formatterForStyle(NSString *style, NSLocale *locale, BOOL asPhone) {
    NSString *time = asPhone ? @"jmm" : phoneUses24Hour() ? @"Hmm" : @"hmm";
    NSDictionary<NSString *, NSString *> *templates = @{
        @"day_month": @"dMMM",
        @"weekday_short": @"EEE",
        @"weekday_long": @"EEEE",
        @"month_year": @"MMMM y",
        @"day_month_time": [@"dMMM" stringByAppendingString:time],
        @"time_short": time,
        @"date_time_short": [@"yMMMd" stringByAppendingString:time],
    };
    NSDateFormatter *df = [[NSDateFormatter alloc] init];
    df.locale = locale;
    df.dateStyle = df.timeStyle = NSDateFormatterNoStyle;
    if ([style isEqualToString:@"date_short"]) df.dateStyle = NSDateFormatterShortStyle;
    else if ([style isEqualToString:@"date_medium"]) df.dateStyle = NSDateFormatterMediumStyle;
    else if ([style isEqualToString:@"date_full"]) df.dateStyle = NSDateFormatterFullStyle;
    else if (asPhone && [style isEqualToString:@"time_short"]) df.timeStyle = NSDateFormatterShortStyle;
    else if (asPhone && [style isEqualToString:@"date_time_short"]) {
        df.dateStyle = NSDateFormatterMediumStyle;
        df.timeStyle = NSDateFormatterShortStyle;
    } else if (templates[style]) [df setLocalizedDateFormatFromTemplate:templates[style]];
    else return nil;
    return df;
}

static NSArray<NSString *> *mondayFirst(NSArray<NSString *> *days) {
    return [[days subarrayWithRange:NSMakeRange(1, 6)] arrayByAddingObject:days[0]];
}

/// How the phone writes dates and times: what a `clock.watch` reply says after the clock itself.
static NSArray<NSString *> *dateWords(void) {
    NSLocale *locale = PhoneLocale();
    BOOL asPhone = PhoneLocaleIsPhones();
    // The app counts in Gregorian months. Calendars that only number the years differently fit too; for the
    // others the phone writes Gregorian dates.
    NSString *calendar = [locale objectForKey:NSLocaleCalendar] ? [[locale objectForKey:NSLocaleCalendar] calendarIdentifier] : nil;
    int shift = 0;
    if ([calendar isEqualToString:NSCalendarIdentifierBuddhist]) shift = 543;
    else if ([calendar isEqualToString:NSCalendarIdentifierRepublicOfChina]) shift = -1911;
    else if (![calendar isEqualToString:NSCalendarIdentifierGregorian]) {
        NSMutableDictionary<NSString *, NSString *> *parts =
            [[NSLocale componentsFromLocaleIdentifier:locale.localeIdentifier] mutableCopy];
        parts[@"calendar"] = NSCalendarIdentifierGregorian;
        locale = [NSLocale localeWithLocaleIdentifier:[NSLocale localeIdentifierFromComponents:parts]];
        asPhone = NO;
    }
    NSDateFormatter *df = [[NSDateFormatter alloc] init];
    df.locale = locale;
    NSNumberFormatter *digits = [[NSNumberFormatter alloc] init];
    digits.locale = locale;
    NSMutableArray<NSString *> *words = [NSMutableArray arrayWithObjects:
        [digits stringFromNumber:@0] ?: @"0", df.AMSymbol ?: @"AM", df.PMSymbol ?: @"PM", df.eraSymbols.lastObject ?: @"",
        [NSString stringWithFormat:@"%d", shift], nil];
    for (NSString *style in @[@"day_month", @"date_short", @"date_medium", @"date_full", @"time_short", @"date_time_short",
                              @"weekday_short", @"weekday_long", @"month_year", @"day_month_time"]) {
        [words addObject:formatterForStyle(style, locale, asPhone).dateFormat ?: @""];
    }
    [words addObjectsFromArray:df.shortMonthSymbols];
    [words addObjectsFromArray:df.monthSymbols];
    [words addObjectsFromArray:df.shortStandaloneMonthSymbols];
    [words addObjectsFromArray:df.standaloneMonthSymbols];
    [words addObjectsFromArray:mondayFirst(df.shortWeekdaySymbols)];
    [words addObjectsFromArray:mondayFirst(df.weekdaySymbols)];
    [words addObjectsFromArray:mondayFirst(df.shortStandaloneWeekdaySymbols)];
    [words addObjectsFromArray:mondayFirst(df.standaloneWeekdaySymbols)];
    return words;
}

static const int64_t kTableStart = -2208988800, kTableEnd = 4102444800; // 1900-01-01 and 2100-01-01 in UTC.

/// Every offset `tz` has between those years, as `clock.watch` sends them. Foundation can only be asked for the
/// next daylight saving change, not for a zone that moved for good, so this looks at each day.
static NSData *offsetTable(NSTimeZone *tz) {
    static NSString *name;
    static NSData *table;
    if (table && [tz.name isEqualToString:name]) return table;
    NSMutableData *out = [NSMutableData data];
    int32_t last = offsetAtSec(tz, kTableStart), wire = (int32_t)CFSwapInt32HostToLittle((uint32_t)last);
    [out appendBytes:&wire length:4];
    for (int64_t day = kTableStart + 86400; day <= kTableEnd; day += 86400) {
        int32_t next = offsetAtSec(tz, day);
        if (next == last) continue;
        int64_t before = day - 86400, after = day;
        while (after - before > 1) {
            int64_t middle = before + (after - before) / 2;
            if (offsetAtSec(tz, middle) == last) before = middle;
            else after = middle;
        }
        last = offsetAtSec(tz, after);
        uint64_t second = CFSwapInt64HostToLittle((uint64_t)after);
        wire = (int32_t)CFSwapInt32HostToLittle((uint32_t)last);
        [out appendBytes:&second length:8];
        [out appendBytes:&wire length:4];
        if (last != next) day = after - after % 86400; // It moved twice that day.
    }
    name = [tz.name copy];
    table = out;
    return table;
}

static NSArray<NSString *> *clockInfoValues(NSString **outDayKey, NSString **outTzName, BOOL *outUses24) {
    [NSTimeZone resetSystemTimeZone];
    NSDate *now = [NSDate date];
    int64_t nowMs = (int64_t)llround(now.timeIntervalSince1970 * 1000.0);
    NSTimeZone *tz = [NSTimeZone systemTimeZone];
    NSString *tzName = tz.name ?: @"UTC";
    int32_t offset = (int32_t)[tz secondsFromGMTForDate:now];
    BOOL uses24 = phoneUses24Hour();
    if (outDayKey) {
        CivilParts parts = civilFromLocalSec(divFloor64(nowMs, 1000) + offset);
        *outDayKey = [NSString stringWithFormat:@"%d-%02d-%02d", parts.year, parts.month, parts.day];
    }
    if (outTzName) *outTzName = tzName;
    if (outUses24) *outUses24 = uses24;
    return @[
        [NSString stringWithFormat:@"%lld", nowMs],
        tzName,
        [NSString stringWithFormat:@"%d", offset],
        uses24 ? @"true" : @"false",
    ];
}

static void handleClockInfo(PhoneCall *call) {
    [call replyWithValues:clockInfoValues(NULL, NULL, NULL) body:nil];
}

static void handleClockWatch(PhoneCall *call) {
    // Off the main thread, because a new zone takes a moment to go through. One at a time, so the last
    // reply is also the newest.
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = dispatch_queue_create("dev.venule.clock", dispatch_queue_attr_make_with_qos_class(NULL, QOS_CLASS_USER_INITIATED, 0));
    });
    __block NSString *lastDay = nil, *lastZone = nil;
    __block NSArray<NSString *> *lastWords = nil;

    // Sends a reply if anything changed, or in any case when the clock was set.
    void (^emit)(BOOL clockWasSet) = ^(BOOL clockWasSet) {
        dispatch_async(queue, ^{
            NSString *day = nil, *zone = nil;
            NSArray<NSString *> *info = clockInfoValues(&day, &zone, NULL);
            NSArray<NSString *> *words = [@[info[3]] arrayByAddingObjectsFromArray:dateWords()];
            NSString *why = !lastZone ? @"initial" : ![zone isEqualToString:lastZone] ? @"time_zone"
                : ![day isEqualToString:lastDay] ? @"day"
                : clockWasSet || ![words isEqualToArray:lastWords] ? @"clock" : nil;
            if (!why) return;
            lastDay = day;
            lastZone = zone;
            lastWords = words;
            NSMutableArray<NSString *> *values = [NSMutableArray arrayWithObjects:why, info[0], info[1], info[2], nil];
            [values addObjectsFromArray:words];
            [call sendValues:values body:offsetTable([NSTimeZone systemTimeZone])];
        });
    };

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    NSMutableArray *observers = [NSMutableArray array];
    void (^watch)(NSNotificationName, void (^)(void)) = ^(NSNotificationName name, void (^changed)(void)) {
        [observers addObject:[nc addObserverForName:name object:nil queue:NSOperationQueue.mainQueue
                                         usingBlock:^(__unused NSNotification *n) { changed(); }]];
    };
    watch(NSCalendarDayChangedNotification, ^{ emit(NO); });
    watch(NSSystemTimeZoneDidChangeNotification, ^{ emit(NO); });
    watch(NSCurrentLocaleDidChangeNotification, ^{ emit(NO); });
    watch(PhoneLocaleDidChange, ^{ emit(NO); });
    // Nothing is delivered to an app that is asleep, and the person may have landed somewhere else since.
    watch(UIApplicationWillEnterForegroundNotification, ^{ emit(NO); });
    watch(UIApplicationSignificantTimeChangeNotification, ^{ emit(YES); });

    call.onCancel = ^{ for (id observer in observers) [nc removeObserver:observer]; };
    emit(NO);
}

static void handleClockToLocal(PhoneCall *call) {
    int64_t epochMs = 0;
    if (!parseStrictInt64([call arg:0], &epochMs)) {
        [call failWithReason:@"invalid epoch_ms"];
        return;
    }
    NSTimeZone *tz = resolveTimeZone([call arg:1]);
    if (!tz) {
        [call failWithReason:@"unknown time zone"];
        return;
    }
    int64_t epochSec = divFloor64(epochMs, 1000);
    NSDate *date = [NSDate dateWithTimeIntervalSince1970:(double)epochSec];
    int32_t offset = (int32_t)[tz secondsFromGMTForDate:date];
    CivilParts parts = civilFromLocalSec(epochSec + offset);
    [call replyWithValues:@[
        [NSString stringWithFormat:@"%d", parts.year],
        [NSString stringWithFormat:@"%d", parts.month],
        [NSString stringWithFormat:@"%d", parts.day],
        [NSString stringWithFormat:@"%d", parts.weekday],
        [NSString stringWithFormat:@"%d", parts.hour],
        [NSString stringWithFormat:@"%d", parts.minute],
        [NSString stringWithFormat:@"%d", parts.second],
        [NSString stringWithFormat:@"%d", offset],
    ] body:nil];
}

static void handleClockFromLocal(PhoneCall *call) {
    int64_t year64 = 0, month64 = 0, day64 = 0, hour64 = 0, minute64 = 0, second64 = 0;
    if (!parseStrictInt64([call arg:0], &year64) ||
        !parseStrictInt64([call arg:1], &month64) ||
        !parseStrictInt64([call arg:2], &day64) ||
        !parseStrictInt64([call arg:3], &hour64) ||
        !parseStrictInt64([call arg:4], &minute64) ||
        !parseStrictInt64([call arg:5], &second64)) {
        [call failWithReason:@"invalid date or time"];
        return;
    }
    if (year64 < -999999 || year64 > 999999 ||
        month64 < 1 || month64 > 12 ||
        hour64 < 0 || hour64 > 23 ||
        minute64 < 0 || minute64 > 59 ||
        second64 < 0 || second64 > 59) {
        [call failWithReason:@"invalid date or time"];
        return;
    }
    int32_t year = (int32_t)year64;
    int32_t month = (int32_t)month64;
    int32_t day = (int32_t)day64;
    int32_t maxDay = daysInMonth(year, month);
    if (day < 1 || day > maxDay) {
        [call failWithReason:@"invalid date or time"];
        return;
    }
    NSTimeZone *tz = resolveTimeZone([call arg:6]);
    if (!tz) {
        [call failWithReason:@"unknown time zone"];
        return;
    }

    int64_t wallSec = daysFromCivil(year, month, day) * 86400 + hour64 * 3600 + minute64 * 60 + second64;
    int64_t probes[5] = { wallSec - 86400, wallSec - 43200, wallSec, wallSec + 43200, wallSec + 86400 };
    int32_t offsets[5];
    int offCount = 0;
    for (int i = 0; i < 5; i++) {
        int32_t off = offsetAtSec(tz, probes[i]);
        BOOL seen = NO;
        for (int j = 0; j < offCount; j++) {
            if (offsets[j] == off) { seen = YES; break; }
        }
        if (!seen) offsets[offCount++] = off;
    }

    // Any valid UTC instant t satisfies t = wallSec - off with offsetAtSec(tz, t) == off.
    int64_t solutions[5];
    int32_t solOffsets[5];
    int solCount = 0;
    for (int i = 0; i < offCount; i++) {
        int64_t cand = wallSec - (int64_t)offsets[i];
        int32_t actual = offsetAtSec(tz, cand);
        if (actual == offsets[i]) {
            BOOL dup = NO;
            for (int j = 0; j < solCount; j++) {
                if (solutions[j] == cand) { dup = YES; break; }
            }
            if (!dup) {
                solutions[solCount] = cand;
                solOffsets[solCount] = actual;
                solCount++;
            }
        }
    }
    // Sort ascending so earlier occurrence comes first.
    for (int i = 0; i < solCount; i++) {
        for (int j = i + 1; j < solCount; j++) {
            if (solutions[j] < solutions[i]) {
                int64_t ts = solutions[i]; solutions[i] = solutions[j]; solutions[j] = ts;
                int32_t to = solOffsets[i]; solOffsets[i] = solOffsets[j]; solOffsets[j] = to;
            }
        }
    }

    NSString *kind = @"exact";
    int64_t primarySec = 0;
    int32_t primaryOff = 0;
    BOOL ambiguous = NO;
    int64_t laterSec = 0;
    int32_t laterOff = 0;

    if (solCount >= 2) {
        kind = @"ambiguous";
        primarySec = solutions[0];
        primaryOff = solOffsets[0];
        ambiguous = YES;
        laterSec = solutions[1];
        laterOff = solOffsets[1];
    } else if (solCount == 1) {
        kind = @"exact";
        primarySec = solutions[0];
        primaryOff = solOffsets[0];
    } else {
        // Spring-forward gap: shift forward by the gap duration (matches java.time LocalDateTime.atZone).
        // Shifting wallSec forward by (offAfter - offBefore) then subtracting offAfter equals wallSec - offBefore.
        kind = @"gap";
        int32_t offBefore = offsetAtSec(tz, wallSec - 86400);
        primarySec = wallSec - (int64_t)offBefore;
        primaryOff = offsetAtSec(tz, primarySec);
    }

    CivilParts actual = civilFromLocalSec(primarySec + (int64_t)primaryOff);
    NSMutableArray<NSString *> *values = [NSMutableArray arrayWithObjects:
        kind,
        [NSString stringWithFormat:@"%lld", primarySec * 1000],
        [NSString stringWithFormat:@"%d", primaryOff],
        [NSString stringWithFormat:@"%d", actual.year],
        [NSString stringWithFormat:@"%d", actual.month],
        [NSString stringWithFormat:@"%d", actual.day],
        [NSString stringWithFormat:@"%d", actual.weekday],
        [NSString stringWithFormat:@"%d", actual.hour],
        [NSString stringWithFormat:@"%d", actual.minute],
        [NSString stringWithFormat:@"%d", actual.second],
        nil];
    if (ambiguous) {
        [values addObject:[NSString stringWithFormat:@"%lld", laterSec * 1000]];
        [values addObject:[NSString stringWithFormat:@"%d", laterOff]];
    }
    [call replyWithValues:values body:nil];
}

static void handleClockFormat(PhoneCall *call) {
    int64_t epochMs = 0;
    if (!parseStrictInt64([call arg:0], &epochMs)) {
        [call failWithReason:@"invalid epoch_ms"];
        return;
    }
    NSString *style = [call arg:1];
    NSTimeZone *tz = resolveTimeZone([call arg:2]);
    if (!tz) {
        [call failWithReason:@"unknown time zone"];
        return;
    }
    NSDate *date = [NSDate dateWithTimeIntervalSince1970:(double)epochMs / 1000.0];
    NSDateFormatter *df = formatterForStyle(style, PhoneLocale(), PhoneLocaleIsPhones());
    if (!df) {
        [call failWithReason:@"unknown format style"];
        return;
    }
    df.timeZone = tz;

    NSString *formatted = [df stringFromDate:date] ?: @"";
    [call replyWithValues:@[formatted] body:nil];
}

static void handleClockFormatRelative(PhoneCall *call) {
    int64_t epochMs = 0;
    if (!parseStrictInt64([call arg:0], &epochMs)) {
        [call failWithReason:@"invalid epoch_ms"];
        return;
    }
    NSString *refArg = [call arg:1];
    NSDate *refDate = nil;
    if (refArg.length == 0) {
        refDate = [NSDate date];
    } else {
        int64_t refMs = 0;
        if (!parseStrictInt64(refArg, &refMs)) {
            [call failWithReason:@"invalid reference_ms"];
            return;
        }
        refDate = [NSDate dateWithTimeIntervalSince1970:(double)refMs / 1000.0];
    }
    NSDate *target = [NSDate dateWithTimeIntervalSince1970:(double)epochMs / 1000.0];
    NSRelativeDateTimeFormatter *rf = [[NSRelativeDateTimeFormatter alloc] init];
    rf.locale = PhoneLocale();
    rf.unitsStyle = NSRelativeDateTimeFormatterUnitsStyleFull;
    rf.dateTimeStyle = NSRelativeDateTimeFormatterStyleNamed;
    NSString *formatted = [rf localizedStringForDate:target relativeToDate:refDate] ?: @"";
    [call replyWithValues:@[formatted] body:nil];
}

__attribute__((constructor)) static void registerClockServices(void) {
    PhoneRegister(@"clock.info", ^(PhoneCall *call) { handleClockInfo(call); });
    PhoneRegister(@"clock.watch", ^(PhoneCall *call) { handleClockWatch(call); });
    PhoneRegister(@"clock.to_local", ^(PhoneCall *call) { handleClockToLocal(call); });
    PhoneRegister(@"clock.from_local", ^(PhoneCall *call) { handleClockFromLocal(call); });
    PhoneRegister(@"clock.format", ^(PhoneCall *call) { handleClockFormat(call); });
    PhoneRegister(@"clock.format_relative", ^(PhoneCall *call) { handleClockFormatRelative(call); });
}
