// Pushes from Apple. Wire formats: push.blood.
#import "PhoneServices.h"
#import <UserNotifications/UserNotifications.h>

static const NSUInteger kMostKept = 50;

// All on the main thread.
static NSMutableArray<PhoneCall *> *g_watchers, *g_addressWatchers;
static NSMutableArray<NSArray<NSString *> *> *g_unread;
static NSString *g_address;
static BOOL g_showsWhileOpen;

/// Which of Apple's servers can reach this build.
static NSString *serviceName(void) {
#if TARGET_OS_SIMULATOR
    return @"apns-sandbox";
#else
    // Apps from TestFlight and the App Store come without the profile they were signed with.
    NSString *path = [NSBundle.mainBundle pathForResource:@"embedded" ofType:@"mobileprovision"];
    NSData *profile = path ? [NSData dataWithContentsOfFile:path] : nil;
    if (!profile) return @"apns";
    NSString *text = [[NSString alloc] initWithData:profile encoding:NSISOLatin1StringEncoding];
    NSRange key = [text rangeOfString:@"<key>aps-environment</key>"];
    if (key.location == NSNotFound) return @"apns";
    NSRange value = NSMakeRange(NSMaxRange(key), MIN((NSUInteger)64, text.length - NSMaxRange(key)));
    return [text rangeOfString:@"development" options:0 range:value].location == NSNotFound ? @"apns" : @"apns-sandbox";
#endif
}

static NSString *asText(id value) {
    if ([value isKindOfClass:NSString.class]) return value;
    NSData *json = [NSJSONSerialization dataWithJSONObject:value options:NSJSONWritingFragmentsAllowed | NSJSONWritingSortedKeys error:nil];
    return json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : @"";
}

static void tellApp(NSString *how, NSString *title, NSString *body, NSDictionary *info) {
    NSMutableArray<NSString *> *values = [NSMutableArray arrayWithObjects:how, title ?: @"", body ?: @"", nil];
    NSMutableDictionary<NSString *, id> *own = [NSMutableDictionary dictionary];
    for (id name in info) if ([name isKindOfClass:NSString.class] && ![name isEqualToString:@"aps"]) own[name] = info[name];
    for (NSString *name in [own.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
        [values addObject:name];
        [values addObject:asText(own[name])];
    }
    if (g_watchers.count) {
        for (PhoneCall *call in [g_watchers copy]) [call sendValues:values body:nil];
        return;
    }
    if (!g_unread) g_unread = [NSMutableArray array];
    if (g_unread.count == kMostKept) [g_unread removeObjectAtIndex:0];
    [g_unread addObject:values];
}

/// Only data. Something to see or hear comes to the notification delegate, and would be told twice.
static BOOL isSilent(NSDictionary *info) {
    NSDictionary *aps = info[@"aps"];
    if (![aps isKindOfClass:NSDictionary.class]) return YES;
    return !aps[@"alert"] && !aps[@"sound"];
}

static BOOL isPush(UNNotification *notification) {
    return [notification.request.trigger isKindOfClass:UNPushNotificationTrigger.class];
}

@interface VenulePushes : NSObject <UIApplicationDelegate, UNUserNotificationCenterDelegate>
/// The host's own, for the notifications the app makes itself.
@property(nonatomic) id<UNUserNotificationCenterDelegate> local;
@end

@implementation VenulePushes
/// A tap that opens the app is only told to a delegate that is there before it has started.
- (BOOL)application:(UIApplication *)application willFinishLaunchingWithOptions:(NSDictionary *)options {
    (void)application; (void)options;
    PhoneNotificationsPrepare();
    UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
    self.local = center.delegate;
    center.delegate = self;
    return YES;
}

- (void)application:(UIApplication *)application didRegisterForRemoteNotificationsWithDeviceToken:(NSData *)token {
    (void)application;
    NSMutableString *hex = [NSMutableString stringWithCapacity:token.length * 2];
    const uint8_t *bytes = token.bytes;
    for (NSUInteger i = 0; i < token.length; i++) [hex appendFormat:@"%02x", bytes[i]];
    if ([hex isEqualToString:g_address]) return;
    g_address = hex;
    for (PhoneCall *call in [g_addressWatchers copy]) [call sendValues:@[g_address, serviceName()] body:nil];
}

- (void)application:(UIApplication *)application didFailToRegisterForRemoteNotificationsWithError:(NSError *)error {
    (void)application;
    NSLog(@"Venule: no pushes: %@", error.localizedDescription);
    for (PhoneCall *call in [g_addressWatchers copy]) [call failWithReason:@"unavailable"];
    [g_addressWatchers removeAllObjects];
}

- (void)application:(UIApplication *)application didReceiveRemoteNotification:(NSDictionary *)info
    fetchCompletionHandler:(void (^)(UIBackgroundFetchResult))completion {
    (void)application;
    if (!isSilent(info)) { completion(UIBackgroundFetchResultNoData); return; }
    tellApp(@"silent", nil, nil, info);
    PhoneRunHidden(^{ completion(UIBackgroundFetchResultNewData); });
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completion {
    if (!isPush(notification)) {
        [self.local userNotificationCenter:center willPresentNotification:notification withCompletionHandler:completion];
        return;
    }
    UNNotificationContent *content = notification.request.content;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!isSilent(content.userInfo)) tellApp(@"arrived", content.title, content.body, content.userInfo);
        UNNotificationPresentationOptions shown = UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound;
        completion(UNNotificationPresentationOptionBadge | (g_showsWhileOpen ? shown : 0));
    });
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completion {
    if (!isPush(response.notification)) {
        [self.local userNotificationCenter:center didReceiveNotificationResponse:response withCompletionHandler:completion];
        return;
    }
    UNNotificationContent *content = response.notification.request.content;
    BOOL tapped = [response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (tapped) tellApp(@"tapped", content.title, content.body, content.userInfo);
        completion();
    });
}
@end

static void addWatcher(NSMutableArray<PhoneCall *> *watchers, PhoneCall *call) {
    [watchers addObject:call];
    __weak PhoneCall *weakCall = call;
    call.onCancel = ^{ if (weakCall) [watchers removeObject:weakCall]; };
}

static void handleWatch(PhoneCall *call) {
    g_showsWhileOpen = [[call arg:0] isEqualToString:@"show"];
    addWatcher(g_watchers, call);
    NSArray<NSArray<NSString *> *> *unread = [g_unread copy];
    [g_unread removeAllObjects];
    for (NSArray<NSString *> *values in unread) [call sendValues:values body:nil];
}

static void handleWatchAddress(PhoneCall *call) {
    addWatcher(g_addressWatchers, call);
    if (g_address) [call sendValues:@[g_address, serviceName()] body:nil];
    [UIApplication.sharedApplication registerForRemoteNotifications];
}

__attribute__((constructor)) static void registerPushServices(void) {
    g_watchers = [NSMutableArray array];
    g_addressWatchers = [NSMutableArray array];
    PhoneAddAppDelegate([[VenulePushes alloc] init]);
    PhoneRegister(@"push.watch", ^(PhoneCall *call) { handleWatch(call); });
    PhoneRegister(@"push.watch_address", ^(PhoneCall *call) { handleWatchAddress(call); });
    PhoneRegister(@"push.stop", ^(PhoneCall *call) {
        [UIApplication.sharedApplication unregisterForRemoteNotifications];
        g_address = nil;
        [call replyWithValues:@[] body:nil];
    });
    PhoneRegister(@"push.clear", ^(PhoneCall *call) {
        [UNUserNotificationCenter.currentNotificationCenter removeAllDeliveredNotifications];
        [call replyWithValues:@[] body:nil];
    });
    PhoneRegister(@"push.badge", ^(PhoneCall *call) {
        [UNUserNotificationCenter.currentNotificationCenter setBadgeCount:MAX(0, [call arg:0].integerValue) withCompletionHandler:^(NSError *error) {
            if (error) [call failWithReason:@"permission denied"]; else [call replyWithValues:@[] body:nil];
        }];
    });
}
