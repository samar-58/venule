#import "PhoneServices.h"
#import <AVFoundation/AVFoundation.h>
#import <CoreLocation/CoreLocation.h>
#import <TargetConditionals.h>
#import <UserNotifications/UserNotifications.h>
#import <stdlib.h>
#import <sys/utsname.h>

// ---- Location permission session ----------------------------------------------------------------

#if !VENULE_WITHOUT_LOCATION
@interface VenuleLocationPermissionSession : NSObject <CLLocationManagerDelegate>
@property(nonatomic, strong) CLLocationManager *manager;
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic) BOOL finished;
@property(nonatomic, copy) void (^onFinish)(VenuleLocationPermissionSession *session);
@end

static NSString *locationStatusString(CLAuthorizationStatus status) {
    switch (status) {
        case kCLAuthorizationStatusNotDetermined: return @"not-asked";
        case kCLAuthorizationStatusAuthorizedAlways:
        case kCLAuthorizationStatusAuthorizedWhenInUse: return @"granted";
        case kCLAuthorizationStatusRestricted: return @"restricted";
        case kCLAuthorizationStatusDenied: return @"denied";
    }
    return @"denied";
}

@implementation VenuleLocationPermissionSession
- (void)completeWithStatus:(NSString *)status {
    if (_finished) return;
    _finished = YES;
    _manager.delegate = nil;
    PhoneCall *call = _call;
    _call = nil;
    void (^cleanup)(VenuleLocationPermissionSession *) = _onFinish;
    _onFinish = nil;
    [call replyWithValues:@[status] body:nil];
    if (cleanup) cleanup(self);
}

- (void)locationManagerDidChangeAuthorization:(CLLocationManager *)manager {
    CLAuthorizationStatus status = manager.authorizationStatus;
    if (status == kCLAuthorizationStatusNotDetermined) return;
    [self completeWithStatus:locationStatusString(status)];
}
@end

static NSMutableSet<VenuleLocationPermissionSession *> *activeLocationPermissionSessions(void) {
    static NSMutableSet<VenuleLocationPermissionSession *> *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}
#endif

// ---- Device helpers -----------------------------------------------------------------------------

static NSString *deviceModelIdentifier(void) {
#if TARGET_OS_SIMULATOR
    const char *simModel = getenv("SIMULATOR_MODEL_IDENTIFIER");
    if (simModel && simModel[0] != '\0') return [NSString stringWithUTF8String:simModel];
#endif
    struct utsname info;
    if (uname(&info) == 0 && info.machine[0] != '\0') {
        return [NSString stringWithUTF8String:info.machine];
    }
    return UIDevice.currentDevice.model ?: @"iPhone";
}

#if !VENULE_WITHOUT_CAMERA || !VENULE_WITHOUT_MICROPHONE
static NSString *cameraStatusString(AVAuthorizationStatus status) {
    switch (status) {
        case AVAuthorizationStatusNotDetermined: return @"not-asked";
        case AVAuthorizationStatusAuthorized: return @"granted";
        case AVAuthorizationStatusRestricted: return @"restricted";
        case AVAuthorizationStatusDenied: return @"denied";
    }
    return @"denied";
}
#endif

/// Whether this app leaves out the code for a permission. People can't be asked for it then.
static BOOL isLeftOut(NSString *permission) {
    NSArray<NSString *> *names = @[
#if VENULE_WITHOUT_CAMERA
        @"camera",
#endif
#if VENULE_WITHOUT_MICROPHONE
        @"microphone",
#endif
#if VENULE_WITHOUT_LOCATION
        @"location",
#endif
    ];
    return [names containsObject:permission];
}

static NSString *notificationStatusString(UNAuthorizationStatus status) {
    switch (status) {
        case UNAuthorizationStatusNotDetermined: return @"not-asked";
        case UNAuthorizationStatusAuthorized:
        case UNAuthorizationStatusProvisional:
        case UNAuthorizationStatusEphemeral: return @"granted";
        case UNAuthorizationStatusDenied: return @"denied";
    }
    return @"denied";
}

// ---- Service handlers ---------------------------------------------------------------------------

static void handleHaptic(PhoneCall *call) {
    NSString *kind = [call arg:0];
    if ([kind isEqualToString:@"impact_light"]) {
        UIImpactFeedbackGenerator *g = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight];
        [g prepare];
        [g impactOccurred];
    } else if ([kind isEqualToString:@"impact_medium"]) {
        UIImpactFeedbackGenerator *g = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleMedium];
        [g prepare];
        [g impactOccurred];
    } else if ([kind isEqualToString:@"impact_heavy"]) {
        UIImpactFeedbackGenerator *g = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleHeavy];
        [g prepare];
        [g impactOccurred];
    } else if ([kind isEqualToString:@"selection"]) {
        UISelectionFeedbackGenerator *g = [[UISelectionFeedbackGenerator alloc] init];
        [g prepare];
        [g selectionChanged];
    } else if ([kind isEqualToString:@"success"]) {
        UINotificationFeedbackGenerator *g = [[UINotificationFeedbackGenerator alloc] init];
        [g prepare];
        [g notificationOccurred:UINotificationFeedbackTypeSuccess];
    } else if ([kind isEqualToString:@"warning"]) {
        UINotificationFeedbackGenerator *g = [[UINotificationFeedbackGenerator alloc] init];
        [g prepare];
        [g notificationOccurred:UINotificationFeedbackTypeWarning];
    } else if ([kind isEqualToString:@"error"]) {
        UINotificationFeedbackGenerator *g = [[UINotificationFeedbackGenerator alloc] init];
        [g prepare];
        [g notificationOccurred:UINotificationFeedbackTypeError];
    } else {
        [call failWithReason:@"unknown haptic kind"];
        return;
    }
    [call replyWithValues:@[] body:nil];
}

static void handleClipboardGet(PhoneCall *call) {
    NSString *text = UIPasteboard.generalPasteboard.string ?: @"";
    [call replyWithValues:@[text] body:nil];
}

static void handleClipboardSet(PhoneCall *call) {
    UIPasteboard.generalPasteboard.string = [call arg:0];
    [call replyWithValues:@[] body:nil];
}

static void handleOpenUrl(PhoneCall *call) {
    NSString *raw = [call arg:0];
    NSURL *url = raw.length > 0 ? [NSURL URLWithString:raw] : nil;
    if (!url || url.scheme.length == 0) {
        [call failWithReason:@"invalid url"];
        return;
    }
    [[UIApplication sharedApplication] openURL:url options:@{} completionHandler:^(BOOL success) {
        if (success) [call replyWithValues:@[] body:nil];
        else [call failWithReason:@"cannot open url"];
    }];
}

static void handleShare(PhoneCall *call) {
    NSString *text = [call arg:0];
    NSString *urlStr = [call arg:1];
    NSMutableArray *items = [NSMutableArray array];
    if (text.length > 0) [items addObject:text];
    if (urlStr.length > 0) {
        NSURL *url = [NSURL URLWithString:urlStr];
        [items addObject:url ?: urlStr];
    }
    if (items.count == 0) {
        [call failWithReason:@"nothing to share"];
        return;
    }
    UIViewController *presenter = call.presenter;
    if (!presenter) {
        [call failWithReason:@"no presenter"];
        return;
    }
    if (presenter.presentedViewController != nil) {
        [call failWithReason:@"presenter busy"];
        return;
    }
    UIActivityViewController *vc = [[UIActivityViewController alloc] initWithActivityItems:items
                                                                     applicationActivities:nil];
    if (vc.popoverPresentationController) {
        vc.popoverPresentationController.sourceView = presenter.view;
        CGRect bounds = presenter.view.bounds;
        vc.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds), 1, 1);
    }
    __block BOOL finished = NO;
    vc.completionWithItemsHandler = ^(UIActivityType activityType, BOOL completed, NSArray *returnedItems, NSError *error) {
        (void)activityType; (void)completed; (void)returnedItems; (void)error;
        if (finished) return;
        finished = YES;
        [call replyWithValues:@[] body:nil];
    };
    [presenter presentViewController:vc animated:YES completion:nil];
}

static void handleDeviceInfo(PhoneCall *call) {
    NSString *osVersion = UIDevice.currentDevice.systemVersion ?: @"";
    NSString *model = deviceModelIdentifier();
    NSString *locale = NSLocale.preferredLanguages.firstObject ?: NSLocale.currentLocale.localeIdentifier ?: @"";
    NSString *timeZone = NSTimeZone.localTimeZone.name ?: @"UTC";
    UIViewController *presenter = call.presenter;
    UIUserInterfaceStyle style = presenter
        ? presenter.traitCollection.userInterfaceStyle
        : UITraitCollection.currentTraitCollection.userInterfaceStyle;
    NSString *darkMode = style == UIUserInterfaceStyleDark ? @"true" : @"false";
    [call replyWithValues:@[@"ios", osVersion, model, locale, timeZone, darkMode] body:nil];
}

static void handleKeepAwake(PhoneCall *call) {
    NSString *arg = [call arg:0];
    if ([arg isEqualToString:@"true"]) {
        UIApplication.sharedApplication.idleTimerDisabled = YES;
    } else if ([arg isEqualToString:@"false"]) {
        UIApplication.sharedApplication.idleTimerDisabled = NO;
    } else {
        [call failWithReason:@"invalid keep_awake value"];
        return;
    }
    [call replyWithValues:@[] body:nil];
}

static void handlePermissionStatus(PhoneCall *call) {
    NSString *perm = [call arg:0];
    if (isLeftOut(perm)) {
        [call replyWithValues:@[@"denied"] body:nil];
#if !VENULE_WITHOUT_CAMERA
    } else if ([perm isEqualToString:@"camera"]) {
        AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
        [call replyWithValues:@[cameraStatusString(status)] body:nil];
#endif
#if !VENULE_WITHOUT_MICROPHONE
    } else if ([perm isEqualToString:@"microphone"]) {
        AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
        [call replyWithValues:@[cameraStatusString(status)] body:nil];
#endif
#if !VENULE_WITHOUT_LOCATION
    } else if ([perm isEqualToString:@"location"]) {
        CLLocationManager *manager = [[CLLocationManager alloc] init];
        [call replyWithValues:@[locationStatusString(manager.authorizationStatus)] body:nil];
#endif
    } else if ([perm isEqualToString:@"notifications"]) {
        [[UNUserNotificationCenter currentNotificationCenter]
            getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
                [call replyWithValues:@[notificationStatusString(settings.authorizationStatus)] body:nil];
            }];
    } else {
        [call failWithReason:@"unknown permission"];
    }
}

static void handlePermissionRequest(PhoneCall *call) {
    NSString *perm = [call arg:0];
    if (isLeftOut(perm)) {
        [call replyWithValues:@[@"denied"] body:nil];
#if !VENULE_WITHOUT_CAMERA
    } else if ([perm isEqualToString:@"camera"]) {
        AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
        if (status != AVAuthorizationStatusNotDetermined) {
            [call replyWithValues:@[cameraStatusString(status)] body:nil];
            return;
        }
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
            [call replyWithValues:@[granted ? @"granted" : @"denied"] body:nil];
        }];
#endif
#if !VENULE_WITHOUT_MICROPHONE
    } else if ([perm isEqualToString:@"microphone"]) {
        AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
        if (status != AVAuthorizationStatusNotDetermined) {
            [call replyWithValues:@[cameraStatusString(status)] body:nil];
            return;
        }
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
            [call replyWithValues:@[granted ? @"granted" : @"denied"] body:nil];
        }];
#endif
#if !VENULE_WITHOUT_LOCATION
    } else if ([perm isEqualToString:@"location"]) {
        CLLocationManager *manager = [[CLLocationManager alloc] init];
        CLAuthorizationStatus current = manager.authorizationStatus;
        if (current != kCLAuthorizationStatusNotDetermined) {
            [call replyWithValues:@[locationStatusString(current)] body:nil];
            return;
        }
        if (![[NSBundle mainBundle] objectForInfoDictionaryKey:@"NSLocationWhenInUseUsageDescription"]) {
            [call failWithReason:@"missing NSLocationWhenInUseUsageDescription"];
            return;
        }
        VenuleLocationPermissionSession *session = [[VenuleLocationPermissionSession alloc] init];
        session.manager = manager;
        session.call = call;
        session.onFinish = ^(VenuleLocationPermissionSession *done) {
            [activeLocationPermissionSessions() removeObject:done];
        };
        [activeLocationPermissionSessions() addObject:session];
        manager.delegate = session;
        [manager requestWhenInUseAuthorization];
#endif
    } else if ([perm isEqualToString:@"notifications"]) {
        UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
        [[UNUserNotificationCenter currentNotificationCenter]
            requestAuthorizationWithOptions:opts
                          completionHandler:^(BOOL granted, NSError *error) {
                              (void)error;
                              [call replyWithValues:@[granted ? @"granted" : @"denied"] body:nil];
                          }];
    } else {
        [call failWithReason:@"unknown permission"];
    }
}

static void handleOpenSettings(PhoneCall *call) {
    NSURL *url = [NSURL URLWithString:UIApplicationOpenSettingsURLString];
    if (!url) {
        [call failWithReason:@"cannot open settings"];
        return;
    }
    [[UIApplication sharedApplication] openURL:url options:@{} completionHandler:^(BOOL success) {
        if (success) [call replyWithValues:@[] body:nil];
        else [call failWithReason:@"cannot open settings"];
    }];
}

// ---- Links that open the app ----

static NSMutableArray<PhoneCall *> *g_linkCalls;
static NSURL *g_unreadLink; // Opened the app before it asked for links.

void PhoneLinkOpened(NSURL *url) {
    if (!g_linkCalls.count) g_unreadLink = url;
    for (PhoneCall *call in g_linkCalls) [call sendValues:@[url.absoluteString] body:nil];
}

static void handleWatchLinks(PhoneCall *call) {
    if (!g_linkCalls) g_linkCalls = [NSMutableArray array];
    [g_linkCalls addObject:call];
    __weak PhoneCall *weakCall = call;
    call.onCancel = ^{ if (weakCall) [g_linkCalls removeObject:weakCall]; };
    if (g_unreadLink) [call sendValues:@[g_unreadLink.absoluteString] body:nil];
    g_unreadLink = nil;
}

__attribute__((constructor)) static void registerDeviceAndPermissionServices(void) {
    PhoneRegister(@"device.haptic", ^(PhoneCall *call) { handleHaptic(call); });
    PhoneRegister(@"device.clipboard_get", ^(PhoneCall *call) { handleClipboardGet(call); });
    PhoneRegister(@"device.clipboard_set", ^(PhoneCall *call) { handleClipboardSet(call); });
    PhoneRegister(@"device.open_url", ^(PhoneCall *call) { handleOpenUrl(call); });
    PhoneRegister(@"device.share", ^(PhoneCall *call) { handleShare(call); });
    PhoneRegister(@"device.watch_links", ^(PhoneCall *call) { handleWatchLinks(call); });
    PhoneRegister(@"device.info", ^(PhoneCall *call) { handleDeviceInfo(call); });
    PhoneRegister(@"device.keep_awake", ^(PhoneCall *call) { handleKeepAwake(call); });
    PhoneRegister(@"permissions.status", ^(PhoneCall *call) { handlePermissionStatus(call); });
    PhoneRegister(@"permissions.request", ^(PhoneCall *call) { handlePermissionRequest(call); });
    PhoneRegister(@"permissions.open_settings", ^(PhoneCall *call) { handleOpenSettings(call); });
}
