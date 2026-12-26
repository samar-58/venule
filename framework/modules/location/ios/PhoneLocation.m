#import "PhoneServices.h"
#import <CoreLocation/CoreLocation.h>
#import <math.h>
#import <stdlib.h>

#if VENULE_WITHOUT_LOCATION
__attribute__((constructor)) static void refuseLocationService(void) {
    PhoneRefuse(@"location.current");
    PhoneRefuse(@"location.watch");
    PhoneRefuse(@"location.watch_background");
}
#else

@interface VenuleLocationSession : NSObject <CLLocationManagerDelegate>
@property(nonatomic, strong) CLLocationManager *manager;
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, strong) dispatch_source_t timer;
@property(nonatomic) BOOL finished;
@property(nonatomic) BOOL watching; // Report every fix instead of finishing with the first.
@property(nonatomic) BOOL background; // Keep tracking in the background with visible indicator.
@property(nonatomic, copy) void (^onFinish)(VenuleLocationSession *session);
@property(nonatomic, copy) void (^begin)(VenuleLocationSession *session); // Until the app may use the location.
@end

@implementation VenuleLocationSession
- (void)cleanup {
    if (_timer) {
        dispatch_source_cancel(_timer);
        _timer = nil;
    }
    if (_background) {
        _manager.allowsBackgroundLocationUpdates = NO;
        _manager.showsBackgroundLocationIndicator = NO;
    }
    [_manager stopUpdatingLocation];
    _manager.delegate = nil;
    _manager = nil;
    _call = nil;
    _begin = nil;
    void (^done)(VenuleLocationSession *) = _onFinish;
    _onFinish = nil;
    if (done) done(self);
}

/// Stops without an answer. The app has cancelled the call.
- (void)stop {
    _finished = YES;
    [self cleanup];
}

- (void)finishWithLocation:(CLLocation *)loc {
    if (_finished) return;
    PhoneCall *call = _call;
    if (!_watching) [self stop];
    long long tsMs = (long long)llround(loc.timestamp.timeIntervalSince1970 * 1000.0);
    double acc = loc.horizontalAccuracy >= 0.0 ? loc.horizontalAccuracy : 0.0;
    NSArray<NSString *> *values = @[
        [NSString stringWithFormat:@"%.8f", loc.coordinate.latitude],
        [NSString stringWithFormat:@"%.8f", loc.coordinate.longitude],
        [NSString stringWithFormat:@"%.2f", acc],
        [NSString stringWithFormat:@"%lld", tsMs],
    ];
    if (_watching) [call sendValues:values body:nil];
    else [call replyWithValues:values body:nil];
}

- (void)finishWithError:(NSString *)reason {
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    [self cleanup];
    [call failWithReason:reason];
}

- (void)locationManager:(CLLocationManager *)manager didUpdateLocations:(NSArray<CLLocation *> *)locations {
    (void)manager;
    // Several come at once after the app had to wait. Someone following a run wants them all.
    if (_watching) for (CLLocation *fix in locations) [self finishWithLocation:fix];
    else if (locations.lastObject) [self finishWithLocation:locations.lastObject];
}

- (void)locationManager:(CLLocationManager *)manager didFailWithError:(NSError *)error {
    (void)manager;
    if (error.code == kCLErrorDenied) {
        [self finishWithError:@"permission denied"];
    } else if (!_watching || error.code != kCLErrorLocationUnknown) { // "Unknown" may still resolve itself.
        [self finishWithError:error.localizedDescription ?: @"location failed"];
    }
}

- (void)locationManagerDidChangeAuthorization:(CLLocationManager *)manager {
    CLAuthorizationStatus status = manager.authorizationStatus;
    if (status == kCLAuthorizationStatusDenied) {
        [self finishWithError:@"permission denied"];
    } else if (status == kCLAuthorizationStatusRestricted) {
        [self finishWithError:@"permission restricted"];
    } else if (status != kCLAuthorizationStatusNotDetermined && _begin) {
        void (^begin)(VenuleLocationSession *) = _begin;
        _begin = nil;
        begin(self);
    }
}
@end

// ---- Starting the app again during a run ----
//
// iOS starts an app it has ended only for services like this one, which notices moves of some 500 meters, and only
// if the app may use the location "Always". Its fixes are too coarse for a run and are left alone.

static NSString *const kFollowing = @"venule.location.following";
static CLLocationManager *relauncher;

static void relaunchOnMove(BOOL on) {
    if (on && !relauncher) {
        relauncher = [[CLLocationManager alloc] init];
        if (relauncher.authorizationStatus == kCLAuthorizationStatusAuthorizedAlways) {
            [relauncher startMonitoringSignificantLocationChanges];
            [NSUserDefaults.standardUserDefaults setBool:YES forKey:kFollowing];
        }
    } else if (!on && relauncher) {
        [relauncher stopMonitoringSignificantLocationChanges];
        relauncher = nil;
        [NSUserDefaults.standardUserDefaults removeObjectForKey:kFollowing];
    }
}

static NSMutableSet<VenuleLocationSession *> *activeLocationSessions(void) {
    static NSMutableSet<VenuleLocationSession *> *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}

static BOOL followsInBackground(void) {
    for (VenuleLocationSession *session in activeLocationSessions()) if (session.background) return YES;
    return NO;
}

static void prepareLocation(void) {
    if (![NSUserDefaults.standardUserDefaults boolForKey:kFollowing]) return;
    relaunchOnMove(YES);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (!followsInBackground()) relaunchOnMove(NO);
    });
}

/// Runs `begin` once the app may use the location, after asking for that if nobody has been asked yet. Fails the call
/// when it may not.
static void startSession(PhoneCall *call, void (^begin)(VenuleLocationSession *session)) {
    CLLocationManager *manager = [[CLLocationManager alloc] init];
    CLAuthorizationStatus status = manager.authorizationStatus;
    if (status == kCLAuthorizationStatusRestricted) {
        [call failWithReason:@"permission restricted"];
        return;
    }
    BOOL ask = status == kCLAuthorizationStatusNotDetermined;
    if (ask && ![NSBundle.mainBundle objectForInfoDictionaryKey:@"NSLocationWhenInUseUsageDescription"]) {
        [call failWithReason:@"missing NSLocationWhenInUseUsageDescription"];
        return;
    }
    // Nobody can be asked by an app that isn't on the screen.
    if (status == kCLAuthorizationStatusDenied || (ask && UIApplication.sharedApplication.applicationState == UIApplicationStateBackground)) {
        [call failWithReason:@"permission denied"];
        return;
    }
    VenuleLocationSession *session = [[VenuleLocationSession alloc] init];
    session.manager = manager;
    session.call = call;
    session.onFinish = ^(VenuleLocationSession *done) {
        [activeLocationSessions() removeObject:done];
        if (done.background && !followsInBackground()) relaunchOnMove(NO);
    };
    [activeLocationSessions() addObject:session];
    __weak VenuleLocationSession *weakSession = session;
    call.onCancel = ^{ [weakSession stop]; };
    manager.desiredAccuracy = kCLLocationAccuracyBest;
    if (ask) session.begin = begin;
    manager.delegate = session;
    if (ask) [manager requestWhenInUseAuthorization];
    else begin(session);
}

static void handleCurrentLocation(PhoneCall *call) {
    unsigned long long timeoutMs = strtoull([call arg:0].UTF8String, NULL, 10);
    if (timeoutMs == 0) timeoutMs = 10000;
    startSession(call, ^(VenuleLocationSession *session) {
        dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
        uint64_t delayNs = timeoutMs > (UINT64_MAX / NSEC_PER_MSEC) ? (60ull * NSEC_PER_SEC) : (timeoutMs * NSEC_PER_MSEC);
        dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)delayNs), DISPATCH_TIME_FOREVER, 50 * NSEC_PER_MSEC);
        __weak VenuleLocationSession *weakSession = session;
        dispatch_source_set_event_handler(timer, ^{
            [weakSession finishWithError:@"timeout"];
        });
        session.timer = timer;
        dispatch_resume(timer);
        [session.manager requestLocation];
    });
}

static void handleWatchLocation(PhoneCall *call) {
    double meters = [call arg:0].doubleValue;
    startSession(call, ^(VenuleLocationSession *session) {
        session.watching = YES;
        session.manager.distanceFilter = meters > 0 ? meters : kCLDistanceFilterNone;
        [session.manager startUpdatingLocation];
    });
}

static BOOL hasLocationBackgroundMode(void) {
    id modes = [NSBundle.mainBundle objectForInfoDictionaryKey:@"UIBackgroundModes"];
    return [modes isKindOfClass:[NSArray class]] && [(NSArray *)modes containsObject:@"location"];
}

static void handleWatchBackgroundLocation(PhoneCall *call) {
    if (!hasLocationBackgroundMode()) {
        [call failWithReason:@"Info.plist missing UIBackgroundModes entry location"];
        return;
    }
    double meters = [call arg:0].doubleValue;
    startSession(call, ^(VenuleLocationSession *session) {
        session.watching = YES;
        session.background = YES;
        relaunchOnMove(YES);
        session.manager.allowsBackgroundLocationUpdates = YES;
        session.manager.showsBackgroundLocationIndicator = YES;
        session.manager.pausesLocationUpdatesAutomatically = NO;
        session.manager.activityType = CLActivityTypeFitness;
        session.manager.distanceFilter = meters > 0 ? meters : kCLDistanceFilterNone;
        [session.manager startUpdatingLocation];
    });
}

__attribute__((constructor)) static void registerLocationService(void) {
    PhoneRegister(@"location.current", ^(PhoneCall *call) { handleCurrentLocation(call); });
    PhoneRegister(@"location.watch", ^(PhoneCall *call) { handleWatchLocation(call); });
    PhoneRegister(@"location.watch_background", ^(PhoneCall *call) { handleWatchBackgroundLocation(call); });
    PhoneAtLaunch(^{
        prepareLocation();
        if (PhoneLaunchOptions()[UIApplicationLaunchOptionsLocationKey]) PhoneRunHidden(^{});
    });
    PhoneAtEnd(^{ relaunchOnMove(NO); });
}
#endif
