// Local notifications: one-shot, calendar date/time, repeating daily/weekly, listing and tap delivery.
// Wire formats: examples/host/notifications.blood.
#import "PhoneServices.h"
#import <UserNotifications/UserNotifications.h>
#import <errno.h>
#import <math.h>
#import <stdlib.h>

static const NSUInteger kMaxPendingNotifications = 64;

static NSMutableArray<PhoneCall *> *g_tapCalls;
static NSMutableArray<NSArray<NSString *> *> *g_unreadTaps;

static void deliverNotificationTap(NSArray<NSString *> *values) {
    if (!g_tapCalls.count) {
        if (!g_unreadTaps) g_unreadTaps = [NSMutableArray array];
        [g_unreadTaps addObject:values];
        return;
    }
    for (PhoneCall *call in [g_tapCalls copy]) [call sendValues:values body:nil];
}

@interface VenuleNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation VenuleNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    (void)center;
    (void)notification;
    completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    UNNotificationRequest *req = response.notification.request;
    NSString *identifier = req.identifier ?: @"";
    NSString *title = req.content.title ?: @"";
    NSString *body = req.content.body ?: @"";
    NSArray<NSString *> *values = @[identifier, title, body];
    dispatch_async(dispatch_get_main_queue(), ^{
        deliverNotificationTap(values);
    });
    completionHandler();
}
@end

static void ensureNotificationDelegate(UNUserNotificationCenter *center) {
    static VenuleNotificationDelegate *delegate;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ delegate = [[VenuleNotificationDelegate alloc] init]; });
    if (center.delegate == nil) center.delegate = delegate;
}

void PhoneNotificationsPrepare(void) {
    ensureNotificationDelegate([UNUserNotificationCenter currentNotificationCenter]);
}

// ---- Calendar / DST helpers (mirror PhoneClock.m) ------------------------------------------------

static BOOL notifParseInt64(NSString *text, int64_t *out) {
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

static int64_t notifDivFloor64(int64_t a, int64_t b) {
    int64_t q = a / b;
    int64_t r = a % b;
    if (r != 0 && ((r < 0) != (b < 0))) q -= 1;
    return q;
}

static BOOL notifIsLeapYear(int32_t year) {
    int64_t y = (int64_t)year;
    return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
}

static int32_t notifDaysInMonth(int32_t year, int32_t month) {
    switch (month) {
        case 1: case 3: case 5: case 7: case 8: case 10: case 12: return 31;
        case 4: case 6: case 9: case 11: return 30;
        case 2: return notifIsLeapYear(year) ? 29 : 28;
        default: return 0;
    }
}

static int64_t notifDaysFromCivil(int32_t year, int32_t month, int32_t day) {
    int64_t y = (int64_t)year - (month <= 2 ? 1 : 0);
    int64_t era = notifDivFloor64(y, 400);
    int64_t yoe = y - era * 400;
    int64_t m = (int64_t)month;
    int64_t doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + (int64_t)day - 1;
    int64_t doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + doe - 719468;
}

typedef struct {
    int32_t year, month, day, hour, minute, second;
} NotifCivil;

static NotifCivil notifCivilFromLocalSec(int64_t localSec) {
    int64_t days = notifDivFloor64(localSec, 86400);
    int64_t secOfDay = localSec - days * 86400;
    int64_t z = days + 719468;
    int64_t era = notifDivFloor64(z, 146097);
    int64_t doe = z - era * 146097;
    int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    int64_t y = yoe + era * 400;
    int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    int64_t mp = (5 * doy + 2) / 153;
    int32_t day = (int32_t)(doy - (153 * mp + 2) / 5 + 1);
    int32_t month = (int32_t)(mp + (mp < 10 ? 3 : -9));
    int32_t year = (int32_t)(y + (month <= 2 ? 1 : 0));
    NotifCivil out = {
        .year = year, .month = month, .day = day,
        .hour = (int32_t)(secOfDay / 3600),
        .minute = (int32_t)((secOfDay % 3600) / 60),
        .second = (int32_t)(secOfDay % 60),
    };
    return out;
}

static int32_t notifOffsetAtSec(NSTimeZone *tz, int64_t epochSec) {
    return (int32_t)[tz secondsFromGMTForDate:[NSDate dateWithTimeIntervalSince1970:(double)epochSec]];
}

/// Resolves local wall-clock time in `tz`: gap shifts forward by gap duration, overlap takes earlier occurrence.
static int64_t resolveLocalToEpochSec(NSTimeZone *tz, int32_t year, int32_t month, int32_t day,
                                      int32_t hour, int32_t minute, int32_t second, NotifCivil *actualOut) {
    int64_t wallSec = notifDaysFromCivil(year, month, day) * 86400 + (int64_t)hour * 3600 + (int64_t)minute * 60 + (int64_t)second;
    int64_t probes[5] = { wallSec - 86400, wallSec - 43200, wallSec, wallSec + 43200, wallSec + 86400 };
    int32_t offsets[5];
    int offCount = 0;
    for (int i = 0; i < 5; i++) {
        int32_t off = notifOffsetAtSec(tz, probes[i]);
        BOOL seen = NO;
        for (int j = 0; j < offCount; j++) if (offsets[j] == off) { seen = YES; break; }
        if (!seen) offsets[offCount++] = off;
    }
    int64_t best = 0;
    BOOL found = NO;
    for (int i = 0; i < offCount; i++) {
        int64_t cand = wallSec - (int64_t)offsets[i];
        if (notifOffsetAtSec(tz, cand) == offsets[i]) {
            if (!found || cand < best) { best = cand; found = YES; }
        }
    }
    if (!found) {
        int32_t offBefore = notifOffsetAtSec(tz, wallSec - 86400);
        best = wallSec - (int64_t)offBefore;
    }
    int32_t actualOff = notifOffsetAtSec(tz, best);
    if (actualOut) *actualOut = notifCivilFromLocalSec(best + (int64_t)actualOff);
    return best;
}

/// Runs `work` after everything asked for before it is done, which it says by calling `done`. Otherwise
/// cancelling would overtake a scheduling still looking up what is pending, and many at once would all find room.
static void inOrder(void (^work)(void (^done)(void))) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ queue = dispatch_queue_create("dev.venule.notifications", DISPATCH_QUEUE_SERIAL); });
    dispatch_async(queue, ^{
        dispatch_semaphore_t finished = dispatch_semaphore_create(0);
        work(^{ dispatch_semaphore_signal(finished); });
        dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC));
    });
}

// ---- Shared submission with permission and 64-pending checks -------------------------------------

static void submitNotification(PhoneCall *call, NSString *identifier, NSString *title, NSString *body,
                               NSDictionary *meta, UNNotificationTrigger *trigger) {
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    ensureNotificationDelegate(center);
    inOrder(^(void (^done)(void)) { [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus == UNAuthorizationStatusDenied) {
            [call failWithReason:@"permission denied"];
            done();
            return;
        }
        void (^enqueue)(void) = ^{
            UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
            content.title = title;
            content.body = body;
            content.sound = [UNNotificationSound defaultSound];
            if (meta) content.userInfo = meta;
            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier
                                                                                  content:content
                                                                                  trigger:trigger];
            [center addNotificationRequest:request withCompletionHandler:^(NSError *error) {
                if (error) [call failWithReason:error.localizedDescription ?: @"schedule failed"];
                else [call replyWithValues:@[] body:nil];
                done();
            }];
        };

        if (trigger == nil) {
            enqueue();
            return;
        }
        [center getPendingNotificationRequestsWithCompletionHandler:^(NSArray<UNNotificationRequest *> *pending) {
            BOOL replacing = NO;
            for (UNNotificationRequest *req in pending) {
                if ([req.identifier isEqualToString:identifier]) { replacing = YES; break; }
            }
            if (!replacing && pending.count >= kMaxPendingNotifications) {
                [call failWithReason:@"pending notification limit reached (64)"];
                done();
                return;
            }
            enqueue();
        }];
    }]; });
}

// ---- Service handlers ----------------------------------------------------------------------------

static void handleSchedule(PhoneCall *call) {
    NSString *identifier = [call arg:0];
    NSString *title = [call arg:1];
    NSString *body = [call arg:2];
    unsigned long long delaySec = strtoull([call arg:3].UTF8String, NULL, 10);

    if (identifier.length == 0) {
        [call failWithReason:@"notification id is required"];
        return;
    }

    UNNotificationTrigger *trigger = delaySec > 0
        ? [UNTimeIntervalNotificationTrigger triggerWithTimeInterval:(NSTimeInterval)delaySec repeats:NO]
        : nil;
    NSDictionary *meta = @{ @"venule_kind": @"after", @"delay": @(delaySec) };
    submitNotification(call, identifier, title, body, meta, trigger);
}

static void handleScheduleAt(PhoneCall *call) {
    NSString *identifier = [call arg:0];
    NSString *title = [call arg:1];
    NSString *body = [call arg:2];
    if (identifier.length == 0) {
        [call failWithReason:@"notification id is required"];
        return;
    }
    int64_t year64 = 0, month64 = 0, day64 = 0, hour64 = 0, minute64 = 0, second64 = 0;
    if (!notifParseInt64([call arg:3], &year64) ||
        !notifParseInt64([call arg:4], &month64) ||
        !notifParseInt64([call arg:5], &day64) ||
        !notifParseInt64([call arg:6], &hour64) ||
        !notifParseInt64([call arg:7], &minute64) ||
        !notifParseInt64([call arg:8], &second64)) {
        [call failWithReason:@"invalid date or time"];
        return;
    }
    if (year64 < 1970 || year64 > 9999 || month64 < 1 || month64 > 12 ||
        hour64 < 0 || hour64 > 23 || minute64 < 0 || minute64 > 59 || second64 < 0 || second64 > 59) {
        [call failWithReason:@"invalid date or time"];
        return;
    }
    int32_t year = (int32_t)year64, month = (int32_t)month64, day = (int32_t)day64;
    if (day < 1 || day > notifDaysInMonth(year, month)) {
        [call failWithReason:@"invalid date or time"];
        return;
    }
    [NSTimeZone resetSystemTimeZone];
    NSTimeZone *tz = [NSTimeZone systemTimeZone];
    NotifCivil resolved = {0};
    int64_t targetSec = resolveLocalToEpochSec(tz, year, month, day, (int32_t)hour64, (int32_t)minute64, (int32_t)second64, &resolved);
    int64_t nowSec = (int64_t)floor([NSDate date].timeIntervalSince1970);
    if (targetSec <= nowSec) {
        [call failWithReason:@"time is in the past"];
        return;
    }

    NSDateComponents *dc = [[NSDateComponents alloc] init];
    dc.calendar = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
    dc.year = resolved.year;
    dc.month = resolved.month;
    dc.day = resolved.day;
    dc.hour = resolved.hour;
    dc.minute = resolved.minute;
    dc.second = resolved.second;
    UNCalendarNotificationTrigger *trigger = [UNCalendarNotificationTrigger triggerWithDateMatchingComponents:dc repeats:NO];
    NSDictionary *meta = @{
        @"venule_kind": @"at",
        @"year": @(resolved.year), @"month": @(resolved.month), @"day": @(resolved.day),
        @"hour": @(resolved.hour), @"minute": @(resolved.minute), @"second": @(resolved.second),
    };
    submitNotification(call, identifier, title, body, meta, trigger);
}

static void handleScheduleDaily(PhoneCall *call) {
    NSString *identifier = [call arg:0];
    NSString *title = [call arg:1];
    NSString *body = [call arg:2];
    if (identifier.length == 0) {
        [call failWithReason:@"notification id is required"];
        return;
    }
    int64_t hour64 = 0, minute64 = 0;
    if (!notifParseInt64([call arg:3], &hour64) || !notifParseInt64([call arg:4], &minute64) ||
        hour64 < 0 || hour64 > 23 || minute64 < 0 || minute64 > 59) {
        [call failWithReason:@"invalid time"];
        return;
    }
    NSDateComponents *dc = [[NSDateComponents alloc] init];
    dc.calendar = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
    dc.hour = (NSInteger)hour64;
    dc.minute = (NSInteger)minute64;
    UNCalendarNotificationTrigger *trigger = [UNCalendarNotificationTrigger triggerWithDateMatchingComponents:dc repeats:YES];
    NSDictionary *meta = @{ @"venule_kind": @"daily", @"hour": @(hour64), @"minute": @(minute64) };
    submitNotification(call, identifier, title, body, meta, trigger);
}

static void handleScheduleWeekly(PhoneCall *call) {
    NSString *identifier = [call arg:0];
    NSString *title = [call arg:1];
    NSString *body = [call arg:2];
    if (identifier.length == 0) {
        [call failWithReason:@"notification id is required"];
        return;
    }
    int64_t isoWeekday = 0, hour64 = 0, minute64 = 0;
    if (!notifParseInt64([call arg:3], &isoWeekday) || isoWeekday < 1 || isoWeekday > 7) {
        [call failWithReason:@"invalid weekday"];
        return;
    }
    if (!notifParseInt64([call arg:4], &hour64) || !notifParseInt64([call arg:5], &minute64) ||
        hour64 < 0 || hour64 > 23 || minute64 < 0 || minute64 > 59) {
        [call failWithReason:@"invalid time"];
        return;
    }
    // ISO 1=Mon..7=Sun -> Apple NSCalendar 1=Sun, 2=Mon..7=Sat.
    NSInteger appleWeekday = (NSInteger)((isoWeekday % 7) + 1);
    NSDateComponents *dc = [[NSDateComponents alloc] init];
    dc.calendar = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
    dc.weekday = appleWeekday;
    dc.hour = (NSInteger)hour64;
    dc.minute = (NSInteger)minute64;
    UNCalendarNotificationTrigger *trigger = [UNCalendarNotificationTrigger triggerWithDateMatchingComponents:dc repeats:YES];
    NSDictionary *meta = @{
        @"venule_kind": @"weekly",
        @"weekday": @(isoWeekday),
        @"hour": @(hour64),
        @"minute": @(minute64),
    };
    submitNotification(call, identifier, title, body, meta, trigger);
}

static void handleList(PhoneCall *call) {
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    inOrder(^(void (^done)(void)) { [center getPendingNotificationRequestsWithCompletionHandler:^(NSArray<UNNotificationRequest *> *pending) {
        NSArray<UNNotificationRequest *> *sorted = [pending sortedArrayUsingComparator:^NSComparisonResult(UNNotificationRequest *a, UNNotificationRequest *b) {
            return [a.identifier compare:b.identifier];
        }];
        NSMutableArray<NSString *> *values = [NSMutableArray arrayWithCapacity:sorted.count * 10];
        for (UNNotificationRequest *req in sorted) {
            NSString *identifier = req.identifier ?: @"";
            NSString *title = req.content.title ?: @"";
            NSString *body = req.content.body ?: @"";
            NSString *kind = @"";
            NSString *a = @"", *b = @"", *c = @"", *d = @"", *e = @"", *f = @"";

            if ([req.trigger isKindOfClass:[UNTimeIntervalNotificationTrigger class]]) {
                UNTimeIntervalNotificationTrigger *t = (UNTimeIntervalNotificationTrigger *)req.trigger;
                kind = @"after";
                a = [NSString stringWithFormat:@"%llu", (unsigned long long)llround(t.timeInterval)];
            } else if ([req.trigger isKindOfClass:[UNCalendarNotificationTrigger class]]) {
                UNCalendarNotificationTrigger *t = (UNCalendarNotificationTrigger *)req.trigger;
                NSDateComponents *dc = t.dateComponents;
                NSInteger hour = dc.hour == NSDateComponentUndefined ? 0 : dc.hour;
                NSInteger minute = dc.minute == NSDateComponentUndefined ? 0 : dc.minute;
                if (t.repeats && dc.weekday != NSDateComponentUndefined) {
                    NSInteger isoWd = ((dc.weekday + 5) % 7) + 1;
                    kind = @"weekly";
                    a = [NSString stringWithFormat:@"%ld", (long)isoWd];
                    b = [NSString stringWithFormat:@"%ld", (long)hour];
                    c = [NSString stringWithFormat:@"%ld", (long)minute];
                } else if (t.repeats) {
                    kind = @"daily";
                    a = [NSString stringWithFormat:@"%ld", (long)hour];
                    b = [NSString stringWithFormat:@"%ld", (long)minute];
                } else {
                    NSInteger year = dc.year == NSDateComponentUndefined ? 1970 : dc.year;
                    NSInteger month = dc.month == NSDateComponentUndefined ? 1 : dc.month;
                    NSInteger day = dc.day == NSDateComponentUndefined ? 1 : dc.day;
                    NSInteger second = dc.second == NSDateComponentUndefined ? 0 : dc.second;
                    kind = @"at";
                    a = [NSString stringWithFormat:@"%ld", (long)year];
                    b = [NSString stringWithFormat:@"%ld", (long)month];
                    c = [NSString stringWithFormat:@"%ld", (long)day];
                    d = [NSString stringWithFormat:@"%ld", (long)hour];
                    e = [NSString stringWithFormat:@"%ld", (long)minute];
                    f = [NSString stringWithFormat:@"%ld", (long)second];
                }
            } else {
                continue;
            }
            [values addObjectsFromArray:@[identifier, title, body, kind, a, b, c, d, e, f]];
        }
        [call replyWithValues:values body:nil];
        done();
    }]; });
}

static void handleWatchTaps(PhoneCall *call) {
    ensureNotificationDelegate([UNUserNotificationCenter currentNotificationCenter]);
    if (!g_tapCalls) g_tapCalls = [NSMutableArray array];
    [g_tapCalls addObject:call];
    __weak PhoneCall *weakCall = call;
    call.onCancel = ^{ if (weakCall) [g_tapCalls removeObject:weakCall]; };
    if (g_unreadTaps.count > 0) {
        NSArray<NSArray<NSString *> *> *pending = [g_unreadTaps copy];
        [g_unreadTaps removeAllObjects];
        for (NSArray<NSString *> *values in pending) [call sendValues:values body:nil];
    }
}

static void handleCancel(PhoneCall *call) {
    NSString *identifier = [call arg:0];
    if (identifier.length == 0) {
        [call failWithReason:@"notification id is required"];
        return;
    }
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    inOrder(^(void (^done)(void)) {
        [center removePendingNotificationRequestsWithIdentifiers:@[identifier]];
        [center removeDeliveredNotificationsWithIdentifiers:@[identifier]];
        [call replyWithValues:@[] body:nil];
        done();
    });
}

static void handleCancelAll(PhoneCall *call) {
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    inOrder(^(void (^done)(void)) {
        [center removeAllPendingNotificationRequests];
        [center removeAllDeliveredNotifications];
        [call replyWithValues:@[] body:nil];
        done();
    });
}

__attribute__((constructor)) static void registerNotificationServices(void) {
    PhoneRegister(@"notifications.schedule", ^(PhoneCall *call) { handleSchedule(call); });
    PhoneRegister(@"notifications.schedule_at", ^(PhoneCall *call) { handleScheduleAt(call); });
    PhoneRegister(@"notifications.schedule_daily", ^(PhoneCall *call) { handleScheduleDaily(call); });
    PhoneRegister(@"notifications.schedule_weekly", ^(PhoneCall *call) { handleScheduleWeekly(call); });
    PhoneRegister(@"notifications.list", ^(PhoneCall *call) { handleList(call); });
    PhoneRegister(@"notifications.watch_taps", ^(PhoneCall *call) { handleWatchTaps(call); });
    PhoneRegister(@"notifications.cancel", ^(PhoneCall *call) { handleCancel(call); });
    PhoneRegister(@"notifications.cancel_all", ^(PhoneCall *call) { handleCancelAll(call); });
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidFinishLaunchingNotification
                                                    object:nil
                                                     queue:NSOperationQueue.mainQueue
                                                usingBlock:^(NSNotification *n) {
        (void)n;
        PhoneNotificationsPrepare();
    }];
}
