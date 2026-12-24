// Date, time, time zones, localized formatting and clock-change notifications.
// Wire formats: examples/host/clock.blood.
#import "PhoneServices.h"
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
    __block NSString *lastDay = nil;
    __block NSString *lastTz = nil;
    __block BOOL lastUses24 = NO;

    void (^emit)(NSString *kind) = ^(NSString *kind) {
        NSString *day = nil;
        NSString *tz = nil;
        BOOL uses24 = NO;
        NSArray<NSString *> *info = clockInfoValues(&day, &tz, &uses24);
        lastDay = day;
        lastTz = tz;
        lastUses24 = uses24;
        NSMutableArray<NSString *> *values = [NSMutableArray arrayWithCapacity:5];
        [values addObject:kind];
        [values addObjectsFromArray:info];
        [call sendValues:values body:nil];
    };

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    id dayObs = [nc addObserverForName:NSCalendarDayChangedNotification
                                object:nil
                                 queue:NSOperationQueue.mainQueue
                            usingBlock:^(NSNotification *n) {
        (void)n;
        NSString *day = nil;
        (void)clockInfoValues(&day, NULL, NULL);
        if (![day isEqualToString:lastDay]) emit(@"day");
    }];
    id tzObs = [nc addObserverForName:NSSystemTimeZoneDidChangeNotification
                               object:nil
                                queue:NSOperationQueue.mainQueue
                           usingBlock:^(NSNotification *n) {
        (void)n;
        emit(@"time_zone");
    }];
    id sigObs = [nc addObserverForName:UIApplicationSignificantTimeChangeNotification
                                object:nil
                                 queue:NSOperationQueue.mainQueue
                            usingBlock:^(NSNotification *n) {
        (void)n;
        NSString *day = nil;
        NSString *tz = nil;
        (void)clockInfoValues(&day, &tz, NULL);
        if (![tz isEqualToString:lastTz]) emit(@"time_zone");
        else if (![day isEqualToString:lastDay]) emit(@"day");
        else emit(@"clock");
    }];
    id locObs = [nc addObserverForName:NSCurrentLocaleDidChangeNotification
                                object:nil
                                 queue:NSOperationQueue.mainQueue
                            usingBlock:^(NSNotification *n) {
        (void)n;
        BOOL uses24 = phoneUses24Hour();
        if (uses24 != lastUses24) emit(@"clock");
    }];

    call.onCancel = ^{
        [nc removeObserver:dayObs];
        [nc removeObserver:tzObs];
        [nc removeObserver:sigObs];
        [nc removeObserver:locObs];
    };

    emit(@"initial");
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

static int32_t offsetAtSec(NSTimeZone *tz, int64_t epochSec) {
    return (int32_t)[tz secondsFromGMTForDate:[NSDate dateWithTimeIntervalSince1970:(double)epochSec]];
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
    NSDateFormatter *df = [[NSDateFormatter alloc] init];
    df.locale = [NSLocale autoupdatingCurrentLocale];
    df.timeZone = tz;

    if ([style isEqualToString:@"day_month"]) {
        [df setLocalizedDateFormatFromTemplate:@"dMMM"];
    } else if ([style isEqualToString:@"date_short"]) {
        df.dateStyle = NSDateFormatterShortStyle;
        df.timeStyle = NSDateFormatterNoStyle;
    } else if ([style isEqualToString:@"date_medium"]) {
        df.dateStyle = NSDateFormatterMediumStyle;
        df.timeStyle = NSDateFormatterNoStyle;
    } else if ([style isEqualToString:@"date_full"]) {
        df.dateStyle = NSDateFormatterFullStyle;
        df.timeStyle = NSDateFormatterNoStyle;
    } else if ([style isEqualToString:@"time_short"]) {
        df.dateStyle = NSDateFormatterNoStyle;
        df.timeStyle = NSDateFormatterShortStyle;
    } else if ([style isEqualToString:@"date_time_short"]) {
        df.dateStyle = NSDateFormatterMediumStyle;
        df.timeStyle = NSDateFormatterShortStyle;
    } else if ([style isEqualToString:@"weekday_short"]) {
        [df setLocalizedDateFormatFromTemplate:@"EEE"];
    } else if ([style isEqualToString:@"weekday_long"]) {
        [df setLocalizedDateFormatFromTemplate:@"EEEE"];
    } else if ([style isEqualToString:@"month_year"]) {
        [df setLocalizedDateFormatFromTemplate:@"MMMM y"];
    } else {
        [call failWithReason:@"unknown format style"];
        return;
    }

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
    rf.locale = [NSLocale autoupdatingCurrentLocale];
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
