#import "PhoneServices.h"
#import <UserNotifications/UserNotifications.h>
#import <stdlib.h>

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
@end

static void ensureForegroundDelegate(UNUserNotificationCenter *center) {
    static VenuleNotificationDelegate *delegate;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ delegate = [[VenuleNotificationDelegate alloc] init]; });
    if (center.delegate == nil) center.delegate = delegate;
}

static void handleSchedule(PhoneCall *call) {
    NSString *identifier = [call arg:0];
    NSString *title = [call arg:1];
    NSString *body = [call arg:2];
    unsigned long long delaySec = strtoull([call arg:3].UTF8String, NULL, 10);

    if (identifier.length == 0) {
        [call failWithReason:@"notification id is required"];
        return;
    }

    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    ensureForegroundDelegate(center);
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus == UNAuthorizationStatusDenied) {
            [call failWithReason:@"permission denied"];
            return;
        }
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = title;
        content.body = body;
        content.sound = [UNNotificationSound defaultSound];

        UNNotificationTrigger *trigger = delaySec > 0
            ? [UNTimeIntervalNotificationTrigger triggerWithTimeInterval:(NSTimeInterval)delaySec repeats:NO]
            : nil;
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier
                                                                              content:content
                                                                              trigger:trigger];
        [center addNotificationRequest:request withCompletionHandler:^(NSError *error) {
            if (error) [call failWithReason:error.localizedDescription ?: @"schedule failed"];
            else [call replyWithValues:@[] body:nil];
        }];
    }];
}

static void handleCancel(PhoneCall *call) {
    NSString *identifier = [call arg:0];
    if (identifier.length == 0) {
        [call failWithReason:@"notification id is required"];
        return;
    }
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    [center removePendingNotificationRequestsWithIdentifiers:@[identifier]];
    [center removeDeliveredNotificationsWithIdentifiers:@[identifier]];
    [call replyWithValues:@[] body:nil];
}

static void handleCancelAll(PhoneCall *call) {
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    [center removeAllPendingNotificationRequests];
    [center removeAllDeliveredNotifications];
    [call replyWithValues:@[] body:nil];
}

__attribute__((constructor)) static void registerNotificationServices(void) {
    PhoneRegister(@"notifications.schedule", ^(PhoneCall *call) { handleSchedule(call); });
    PhoneRegister(@"notifications.cancel", ^(PhoneCall *call) { handleCancel(call); });
    PhoneRegister(@"notifications.cancel_all", ^(PhoneCall *call) { handleCancelAll(call); });
}
