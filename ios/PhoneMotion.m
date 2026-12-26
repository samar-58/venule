// Motion sensors: accelerometer, gyroscope and magnetic heading. Wire format: framework/core/motion.blood.
#import "PhoneServices.h"
#import <CoreLocation/CoreLocation.h>
#import <CoreMotion/CoreMotion.h>
#import <QuartzCore/QuartzCore.h>
#import <math.h>
#import <stdlib.h>

#if VENULE_WITHOUT_MOTION
__attribute__((constructor)) static void refuseMotionService(void) { PhoneRefuse(@"motion.watch"); }
#else

static CMMotionManager *sharedMotionManager(void) {
    static CMMotionManager *manager;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ manager = [[CMMotionManager alloc] init]; });
    return manager;
}

static NSOperationQueue *motionQueue(void) {
    static NSOperationQueue *queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = [[NSOperationQueue alloc] init];
        queue.maxConcurrentOperationCount = 1;
    });
    return queue;
}

static long long nowEpochMs(void) {
    return (long long)llround(NSDate.date.timeIntervalSince1970 * 1000.0);
}

static NSTimeInterval parseIntervalSec(PhoneCall *call) {
    unsigned long long ms = strtoull([call arg:1].UTF8String, NULL, 10);
    if (ms == 0) ms = 100;
    if (ms < 16) ms = 16;
    return (NSTimeInterval)ms / 1000.0;
}

// ---- Accelerometer & Gyroscope (shared CMMotionManager) -----------------------------------------

@interface VenuleMotionWatcher : NSObject
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic) BOOL isGyro;
@property(nonatomic) NSTimeInterval intervalSec;
@property(nonatomic) CFTimeInterval lastSent;
@end

@implementation VenuleMotionWatcher
@end

static NSMutableArray<VenuleMotionWatcher *> *accelWatchers(void) {
    static NSMutableArray<VenuleMotionWatcher *> *list;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ list = [NSMutableArray array]; });
    return list;
}

static NSMutableArray<VenuleMotionWatcher *> *gyroWatchers(void) {
    static NSMutableArray<VenuleMotionWatcher *> *list;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ list = [NSMutableArray array]; });
    return list;
}

static BOOL g_motionBackgrounded = NO;
static BOOL g_lifecycleInstalled = NO;

static void syncMotionHardware(void) {
    CMMotionManager *mgr = sharedMotionManager();
    NSArray<VenuleMotionWatcher *> *acc = accelWatchers();
    if (g_motionBackgrounded || acc.count == 0) {
        if (mgr.accelerometerActive) [mgr stopAccelerometerUpdates];
    } else {
        NSTimeInterval fastest = acc.firstObject.intervalSec;
        for (VenuleMotionWatcher *w in acc) if (w.intervalSec < fastest) fastest = w.intervalSec;
        mgr.accelerometerUpdateInterval = fastest;
        if (!mgr.accelerometerActive) {
            [mgr startAccelerometerUpdatesToQueue:motionQueue() withHandler:^(CMAccelerometerData *data, NSError *error) {
                if (error || !data) return;
                CMAcceleration a = data.acceleration;
                CFTimeInterval now = CACurrentMediaTime();
                long long ts = nowEpochMs();
                dispatch_async(dispatch_get_main_queue(), ^{
                    for (VenuleMotionWatcher *w in [accelWatchers() copy]) {
                        if (now - w.lastSent < w.intervalSec * 0.9) continue;
                        w.lastSent = now;
                        [w.call sendValues:@[
                            @"accelerometer",
                            [NSString stringWithFormat:@"%.4f", a.x],
                            [NSString stringWithFormat:@"%.4f", a.y],
                            [NSString stringWithFormat:@"%.4f", a.z],
                            [NSString stringWithFormat:@"%lld", ts],
                        ] body:nil];
                    }
                });
            }];
        }
    }

    NSArray<VenuleMotionWatcher *> *gyro = gyroWatchers();
    if (g_motionBackgrounded || gyro.count == 0) {
        if (mgr.gyroActive) [mgr stopGyroUpdates];
    } else {
        NSTimeInterval fastest = gyro.firstObject.intervalSec;
        for (VenuleMotionWatcher *w in gyro) if (w.intervalSec < fastest) fastest = w.intervalSec;
        mgr.gyroUpdateInterval = fastest;
        if (!mgr.gyroActive) {
            [mgr startGyroUpdatesToQueue:motionQueue() withHandler:^(CMGyroData *data, NSError *error) {
                if (error || !data) return;
                CMRotationRate r = data.rotationRate;
                CFTimeInterval now = CACurrentMediaTime();
                long long ts = nowEpochMs();
                dispatch_async(dispatch_get_main_queue(), ^{
                    for (VenuleMotionWatcher *w in [gyroWatchers() copy]) {
                        if (now - w.lastSent < w.intervalSec * 0.9) continue;
                        w.lastSent = now;
                        [w.call sendValues:@[
                            @"gyroscope",
                            [NSString stringWithFormat:@"%.4f", r.x],
                            [NSString stringWithFormat:@"%.4f", r.y],
                            [NSString stringWithFormat:@"%.4f", r.z],
                            [NSString stringWithFormat:@"%lld", ts],
                        ] body:nil];
                    }
                });
            }];
        }
    }
}

static void ensureMotionLifecycle(void) {
    if (g_lifecycleInstalled) return;
    g_lifecycleInstalled = YES;
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserverForName:UIApplicationWillResignActiveNotification object:nil queue:NSOperationQueue.mainQueue
                usingBlock:^(NSNotification *n) { (void)n; g_motionBackgrounded = YES; syncMotionHardware(); }];
    [nc addObserverForName:UIApplicationDidBecomeActiveNotification object:nil queue:NSOperationQueue.mainQueue
                usingBlock:^(NSNotification *n) { (void)n; g_motionBackgrounded = NO; syncMotionHardware(); }];
}

// ---- Heading (CLLocationManager) ----------------------------------------------------------------

#if !VENULE_WITHOUT_LOCATION
@interface VenuleHeadingSession : NSObject <CLLocationManagerDelegate>
@property(nonatomic, strong) CLLocationManager *manager;
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic) NSTimeInterval intervalSec;
@property(nonatomic) CFTimeInterval lastSent;
@property(nonatomic) BOOL stopped;
@property(nonatomic, strong) id bgObs;
@property(nonatomic, strong) id fgObs;
@property(nonatomic, copy) void (^onStop)(VenuleHeadingSession *session);
@end

@implementation VenuleHeadingSession
- (void)stop {
    if (_stopped) return;
    _stopped = YES;
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    if (_bgObs) [nc removeObserver:_bgObs];
    if (_fgObs) [nc removeObserver:_fgObs];
    _bgObs = nil;
    _fgObs = nil;
    [_manager stopUpdatingHeading];
    _manager.delegate = nil;
    _manager = nil;
    _call = nil;
    void (^done)(VenuleHeadingSession *) = _onStop;
    _onStop = nil;
    if (done) done(self);
}

- (void)locationManager:(CLLocationManager *)manager didUpdateHeading:(CLHeading *)newHeading {
    (void)manager;
    if (_stopped || newHeading.headingAccuracy < 0) return;
    CFTimeInterval now = CACurrentMediaTime();
    if (now - _lastSent < _intervalSec * 0.9) return;
    _lastSent = now;
    double deg = fmod(newHeading.magneticHeading, 360.0);
    if (deg < 0.0) deg += 360.0;
    if (deg >= 360.0) deg = 0.0;
    [_call sendValues:@[
        @"heading",
        [NSString stringWithFormat:@"%.2f", deg],
        [NSString stringWithFormat:@"%lld", nowEpochMs()],
    ] body:nil];
}

- (void)locationManager:(CLLocationManager *)manager didFailWithError:(NSError *)error {
    (void)manager;
    if (_stopped) return;
    if (error.code == kCLErrorHeadingFailure) return; // Temporary interference; keep listening.
    PhoneCall *call = _call;
    [self stop];
    [call failWithReason:error.localizedDescription ?: @"heading failed"];
}
@end

static NSMutableSet<VenuleHeadingSession *> *activeHeadingSessions(void) {
    static NSMutableSet<VenuleHeadingSession *> *set;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ set = [NSMutableSet set]; });
    return set;
}
#endif

static void handleWatchMotion(PhoneCall *call) {
    NSString *kind = [call arg:0];
    NSTimeInterval intervalSec = parseIntervalSec(call);

    if ([kind isEqualToString:@"accelerometer"] || [kind isEqualToString:@"gyroscope"]) {
        BOOL isGyro = [kind isEqualToString:@"gyroscope"];
        CMMotionManager *mgr = sharedMotionManager();
        if (isGyro ? !mgr.gyroAvailable : !mgr.accelerometerAvailable) {
            [call failWithReason:@"unavailable"];
            return;
        }
        ensureMotionLifecycle();
        VenuleMotionWatcher *watcher = [[VenuleMotionWatcher alloc] init];
        watcher.call = call;
        watcher.isGyro = isGyro;
        watcher.intervalSec = intervalSec;
        NSMutableArray<VenuleMotionWatcher *> *list = isGyro ? gyroWatchers() : accelWatchers();
        [list addObject:watcher];
        call.onCancel = ^{
            [list removeObject:watcher];
            syncMotionHardware();
        };
        syncMotionHardware();
        return;
    }

    if ([kind isEqualToString:@"heading"]) {
#if VENULE_WITHOUT_LOCATION
        [call failWithReason:@"permission denied"];
#else
        if (![CLLocationManager headingAvailable]) {
            [call failWithReason:@"unavailable"];
            return;
        }
        CLLocationManager *manager = [[CLLocationManager alloc] init];
        VenuleHeadingSession *session = [[VenuleHeadingSession alloc] init];
        session.manager = manager;
        session.call = call;
        session.intervalSec = intervalSec;
        session.onStop = ^(VenuleHeadingSession *done) { [activeHeadingSessions() removeObject:done]; };
        [activeHeadingSessions() addObject:session];

        __weak VenuleHeadingSession *weakSession = session;
        NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
        session.bgObs = [nc addObserverForName:UIApplicationWillResignActiveNotification object:nil queue:NSOperationQueue.mainQueue
                                    usingBlock:^(NSNotification *n) { (void)n; [weakSession.manager stopUpdatingHeading]; }];
        session.fgObs = [nc addObserverForName:UIApplicationDidBecomeActiveNotification object:nil queue:NSOperationQueue.mainQueue
                                    usingBlock:^(NSNotification *n) {
                                        (void)n;
                                        VenuleHeadingSession *s = weakSession;
                                        if (s && !s.stopped) [s.manager startUpdatingHeading];
                                    }];
        call.onCancel = ^{ [weakSession stop]; };
        manager.delegate = session;
        [manager startUpdatingHeading];
#endif
        return;
    }

    [call failWithReason:@"unknown motion kind"];
}

__attribute__((constructor)) static void registerMotionService(void) {
    PhoneRegister(@"motion.watch", ^(PhoneCall *call) { handleWatchMotion(call); });
}
#endif
