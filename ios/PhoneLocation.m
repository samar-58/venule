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
    CLLocation *loc = locations.lastObject;
    if (!loc) return;
    [self finishWithLocation:loc];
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
    }
}
@end

static NSMutableSet<VenuleLocationSession *> *activeLocationSessions(void) {
    static NSMutableSet<VenuleLocationSession *> *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}

/// Starts a session, or fails the call and returns nil when location can't be used.
static VenuleLocationSession *startSession(PhoneCall *call) {
    CLLocationManager *manager = [[CLLocationManager alloc] init];
    CLAuthorizationStatus status = manager.authorizationStatus;
    if (status == kCLAuthorizationStatusRestricted) {
        [call failWithReason:@"permission restricted"];
        return nil;
    }
    if (status != kCLAuthorizationStatusAuthorizedWhenInUse && status != kCLAuthorizationStatusAuthorizedAlways) {
        [call failWithReason:@"permission denied"];
        return nil;
    }
    VenuleLocationSession *session = [[VenuleLocationSession alloc] init];
    session.manager = manager;
    session.call = call;
    session.onFinish = ^(VenuleLocationSession *done) {
        [activeLocationSessions() removeObject:done];
    };
    [activeLocationSessions() addObject:session];
    __weak VenuleLocationSession *weakSession = session;
    call.onCancel = ^{ [weakSession stop]; };
    manager.desiredAccuracy = kCLLocationAccuracyBest;
    manager.delegate = session;
    return session;
}

static void handleCurrentLocation(PhoneCall *call) {
    unsigned long long timeoutMs = strtoull([call arg:0].UTF8String, NULL, 10);
    if (timeoutMs == 0) timeoutMs = 10000;
    VenuleLocationSession *session = startSession(call);
    if (!session) return;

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
}

static void handleWatchLocation(PhoneCall *call) {
    VenuleLocationSession *session = startSession(call);
    if (!session) return;
    session.watching = YES;
    double meters = [call arg:0].doubleValue;
    session.manager.distanceFilter = meters > 0 ? meters : kCLDistanceFilterNone;
    [session.manager startUpdatingLocation];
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
    VenuleLocationSession *session = startSession(call);
    if (!session) return;
    session.watching = YES;
    session.background = YES;
    session.manager.allowsBackgroundLocationUpdates = YES;
    session.manager.showsBackgroundLocationIndicator = YES;
    session.manager.pausesLocationUpdatesAutomatically = NO;
    session.manager.activityType = CLActivityTypeFitness;
    double meters = [call arg:0].doubleValue;
    session.manager.distanceFilter = meters > 0 ? meters : kCLDistanceFilterNone;
    [session.manager startUpdatingLocation];
}

__attribute__((constructor)) static void registerLocationService(void) {
    PhoneRegister(@"location.current", ^(PhoneCall *call) { handleCurrentLocation(call); });
    PhoneRegister(@"location.watch", ^(PhoneCall *call) { handleWatchLocation(call); });
    PhoneRegister(@"location.watch_background", ^(PhoneCall *call) { handleWatchBackgroundLocation(call); });
}
#endif
