// Periodic background HTTP refresh using BGAppRefreshTask (BGTaskScheduler).
// Wire formats: framework/core/background.blood.
#import "PhoneFiles.h"
#import "PhoneServices.h"
#import <BackgroundTasks/BackgroundTasks.h>
#import <TargetConditionals.h>
#import <math.h>
#import <stdlib.h>

static const uint32_t kMinRefreshMinutes = 15u;
static const uint64_t kDefaultMaxRefreshBytes = 1048576ull;
static const uint64_t kHardMaxRefreshBytes = 4194304ull;

/// Set once the app has asked to hear of refreshes, which is what it is then started for.
static NSString *const kWatched = @"venule.refreshes.watched";

static NSString *bgRefreshIdentifier(void) {
    NSString *bundle = NSBundle.mainBundle.bundleIdentifier;
    return [NSString stringWithFormat:@"%@.venule.refresh", bundle.length ? bundle : @"dev.venule"];
}

static BOOL bgHasFetchMode(void) {
    id modes = [NSBundle.mainBundle objectForInfoDictionaryKey:@"UIBackgroundModes"];
    return [modes isKindOfClass:[NSArray class]] && [(NSArray *)modes containsObject:@"fetch"];
}

static BOOL bgHasPermittedIdentifier(NSString *ident) {
    id list = [NSBundle.mainBundle objectForInfoDictionaryKey:@"BGTaskSchedulerPermittedIdentifiers"];
    return [list isKindOfClass:[NSArray class]] && [(NSArray *)list containsObject:ident];
}

static BOOL bgValidId(NSString *tid) {
    if (!PhoneValidFileName(tid)) return NO;
    return [tid lengthOfBytesUsingEncoding:NSUTF8StringEncoding] <= 120;
}

static BOOL bgIsHttpUrl(NSURL *url) {
    return url.host.length > 0 &&
        ([url.scheme.lowercaseString isEqualToString:@"https"] || [url.scheme.lowercaseString isEqualToString:@"http"]);
}

static NSString *bgReasonForError(NSError *error) {
    if ([error.domain isEqual:NSURLErrorDomain]) {
        switch (error.code) {
            case NSURLErrorCancelled: return @"cancelled";
            case NSURLErrorTimedOut: return @"timeout";
            case NSURLErrorBadURL: case NSURLErrorUnsupportedURL: return @"bad-url";
            case NSURLErrorCannotFindHost: case NSURLErrorDNSLookupFailed: case NSURLErrorCannotConnectToHost:
            case NSURLErrorNetworkConnectionLost: case NSURLErrorNotConnectedToInternet: return @"unreachable";
            case NSURLErrorSecureConnectionFailed: case NSURLErrorServerCertificateHasBadDate:
            case NSURLErrorServerCertificateUntrusted: case NSURLErrorServerCertificateHasUnknownRoot:
            case NSURLErrorServerCertificateNotYetValid: return @"tls";
        }
    }
    return error.localizedDescription ?: @"refresh failed";
}

@interface VenuleBackgroundManager : NSObject
- (void)prepareAtLaunch;
- (void)status:(PhoneCall *)call;
- (void)scheduleRefresh:(PhoneCall *)call;
- (void)cancelRefresh:(PhoneCall *)call;
- (void)listRefreshes:(PhoneCall *)call;
- (void)refreshResult:(PhoneCall *)call;
- (void)watchRefreshes:(PhoneCall *)call;
- (void)clearRefreshResult:(PhoneCall *)call;
@end

@implementation VenuleBackgroundManager {
    dispatch_queue_t _ioQueue;
    NSMutableArray<PhoneCall *> *_watchers; // Only touched on _ioQueue.
    BOOL _registered;
}

- (instancetype)init {
    self = [super init];
    _ioQueue = dispatch_queue_create("dev.venule.background", DISPATCH_QUEUE_SERIAL);
    _watchers = [NSMutableArray array];
    return self;
}

- (NSURL *)rootDirectory {
    NSURL *support = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory
                                                          inDomain:NSUserDomainMask
                                                 appropriateForURL:nil
                                                            create:YES
                                                             error:nil];
    NSURL *dir = [support URLByAppendingPathComponent:@"venule-bg-refresh" isDirectory:YES];
    [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return dir;
}

- (NSURL *)tasksURL { return [[self rootDirectory] URLByAppendingPathComponent:@"tasks.json" isDirectory:NO]; }

- (NSURL *)resultsDirectory {
    NSURL *dir = [[self rootDirectory] URLByAppendingPathComponent:@"results" isDirectory:YES];
    [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return dir;
}

- (NSURL *)resultMetaURLForId:(NSString *)tid {
    return [[self resultsDirectory] URLByAppendingPathComponent:[tid stringByAppendingString:@".json"] isDirectory:NO];
}

- (NSURL *)resultBodyURLForId:(NSString *)tid {
    return [[self resultsDirectory] URLByAppendingPathComponent:[tid stringByAppendingString:@".body"] isDirectory:NO];
}

- (NSMutableDictionary<NSString *, NSMutableDictionary<NSString *, id> *> *)loadTasksLocked {
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    NSData *data = [NSData dataWithContentsOfURL:[self tasksURL]];
    if (!data.length) return out;
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![obj isKindOfClass:[NSDictionary class]]) return out;
    for (id key in (NSDictionary *)obj) {
        id val = ((NSDictionary *)obj)[key];
        if ([key isKindOfClass:[NSString class]] && [val isKindOfClass:[NSDictionary class]]) {
            out[(NSString *)key] = [(NSDictionary *)val mutableCopy];
        }
    }
    return out;
}

- (void)saveTasksLocked:(NSDictionary *)tasks {
    NSData *data = [NSJSONSerialization dataWithJSONObject:tasks options:0 error:nil];
    if (data) [data writeToURL:[self tasksURL] atomically:YES];
}

- (uint32_t)shortestIntervalMinutes:(NSDictionary<NSString *, NSDictionary *> *)tasks {
    uint32_t best = 0;
    for (NSDictionary *task in tasks.allValues) {
        uint32_t mins = (uint32_t)[task[@"intervalMinutes"] unsignedIntValue];
        if (mins < kMinRefreshMinutes) mins = kMinRefreshMinutes;
        if (best == 0 || mins < best) best = mins;
    }
    return best;
}

- (NSError *)submitNextRequestForTasks:(NSDictionary<NSString *, NSDictionary *> *)tasks {
    NSString *ident = bgRefreshIdentifier();
    uint32_t mins = [self shortestIntervalMinutes:tasks];
    if (mins == 0) {
        [BGTaskScheduler.sharedScheduler cancelTaskRequestWithIdentifier:ident];
        return nil;
    }
    BGAppRefreshTaskRequest *req = [[BGAppRefreshTaskRequest alloc] initWithIdentifier:ident];
    req.earliestBeginDate = [NSDate dateWithTimeIntervalSinceNow:(NSTimeInterval)mins * 60.0];
    NSError *err = nil;
    [BGTaskScheduler.sharedScheduler submitTaskRequest:req error:&err];
    return err;
}

- (void)prepareAtLaunch {
    if (_registered) return;
    NSString *ident = bgRefreshIdentifier();
    if (!bgHasFetchMode() || !bgHasPermittedIdentifier(ident)) return;
    _registered = YES;
    __weak VenuleBackgroundManager *weakSelf = self;
    [BGTaskScheduler.sharedScheduler registerForTaskWithIdentifier:ident
                                                        usingQueue:nil
                                                     launchHandler:^(BGTask *task) {
        VenuleBackgroundManager *s = weakSelf;
        if (!s || ![task isKindOfClass:[BGAppRefreshTask class]]) {
            [task setTaskCompletedWithSuccess:NO];
            return;
        }
        [s runAppRefresh:(BGAppRefreshTask *)task];
    }];
    [self resumeSchedule];
}

/// Each request is good for one run, which asks for the next. Swiping the app away or moving to a new phone loses
/// it, and nothing would run again although the tasks are still listed.
- (void)resumeSchedule {
    dispatch_async(_ioQueue, ^{
        if ([self loadTasksLocked].count == 0) return;
        [BGTaskScheduler.sharedScheduler getPendingTaskRequestsWithCompletionHandler:^(NSArray<BGTaskRequest *> *pending) {
            for (BGTaskRequest *request in pending) if ([request.identifier isEqualToString:bgRefreshIdentifier()]) return;
            dispatch_async(self->_ioQueue, ^{ (void)[self submitNextRequestForTasks:[self loadTasksLocked]]; });
        }];
    });
}

- (void)runAppRefresh:(BGAppRefreshTask *)bgTask {
    dispatch_async(_ioQueue, ^{
        NSDictionary<NSString *, NSMutableDictionary<NSString *, id> *> *tasks = [self loadTasksLocked];
        if (tasks.count == 0) {
            [bgTask setTaskCompletedWithSuccess:YES];
            return;
        }
        // BGAppRefreshTaskRequest is single-use: immediately schedule the next window while tasks remain.
        (void)[self submitNextRequestForTasks:tasks];

        NSArray<NSString *> *keys = [tasks.allKeys sortedArrayUsingSelector:@selector(compare:)];
        __block BOOL expired = NO, over = NO;
        __block NSURLSessionDataTask *activeNetTask = nil;
        NSLock *lock = [[NSLock alloc] init];
        void (^finish)(BOOL) = ^(BOOL ok) {
            [lock lock];
            BOOL first = !over;
            over = YES;
            [lock unlock];
            if (first) [bgTask setTaskCompletedWithSuccess:ok];
        };
        __block BOOL fetched = NO;

        bgTask.expirationHandler = ^{
            [lock lock];
            expired = YES;
            NSURLSessionDataTask *t = activeNetTask;
            BOOL waitsForApp = fetched;
            [lock unlock];
            [t cancel];
            if (waitsForApp) finish(YES);
        };

        BOOL prevBatteryMon = UIDevice.currentDevice.batteryMonitoringEnabled;
        UIDevice.currentDevice.batteryMonitoringEnabled = YES;
        UIDeviceBatteryState bat = UIDevice.currentDevice.batteryState;
        BOOL isCharging = (bat == UIDeviceBatteryStateCharging || bat == UIDeviceBatteryStateFull);
        UIDevice.currentDevice.batteryMonitoringEnabled = prevBatteryMon;

        BOOL allOk = YES;
        int64_t nowMs = (int64_t)llround(NSDate.date.timeIntervalSince1970 * 1000.0);

        for (NSString *tid in keys) {
            [lock lock];
            BOOL isExp = expired;
            [lock unlock];
            if (isExp) { allOk = NO; break; }

            NSDictionary *cfg = tasks[tid];
            if ([cfg[@"requiresCharging"] boolValue] && !isCharging) continue;
            NSURL *url = [NSURL URLWithString:cfg[@"url"] ?: @""];
            if (!bgIsHttpUrl(url)) continue;

            NSDictionary *prevMeta = nil;
            NSData *prevData = [NSData dataWithContentsOfURL:[self resultMetaURLForId:tid]];
            if (prevData.length) {
                id parsed = [NSJSONSerialization JSONObjectWithData:prevData options:0 error:nil];
                if ([parsed isKindOfClass:[NSDictionary class]]) prevMeta = parsed;
            }
            // One request to the system serves all of them, so it comes as often as the most frequent one asks.
            int64_t since = nowMs - [prevMeta[@"fetchedAtMs"] longLongValue];
            int64_t interval = MAX((int64_t)kMinRefreshMinutes, [cfg[@"intervalMinutes"] longLongValue]) * 60000;
            if (since >= 0 && since < interval - 60000) continue; // The fetch itself took a moment last time.

            uint64_t maxBytes = [cfg[@"maxBytes"] unsignedLongLongValue];
            if (maxBytes == 0 || maxBytes > kHardMaxRefreshBytes) maxBytes = kDefaultMaxRefreshBytes;

            NSURLSessionConfiguration *scfg = NSURLSessionConfiguration.ephemeralSessionConfiguration;
            scfg.HTTPCookieStorage = nil;
            scfg.URLCache = nil;
            scfg.timeoutIntervalForRequest = 20.0;
            scfg.timeoutIntervalForResource = 22.0;
            if ([cfg[@"wifiOnly"] boolValue]) {
                scfg.allowsCellularAccess = NO;
                scfg.allowsExpensiveNetworkAccess = NO;
            }
            NSURLSession *session = [NSURLSession sessionWithConfiguration:scfg];

            NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
            req.HTTPMethod = [cfg[@"method"] length] ? cfg[@"method"] : @"GET";
            NSArray *headers = cfg[@"headers"];
            if ([headers isKindOfClass:[NSArray class]]) {
                for (NSUInteger i = 0; i + 1 < headers.count; i += 2) {
                    if ([headers[i] isKindOfClass:[NSString class]] && [headers[i + 1] isKindOfClass:[NSString class]]) {
                        [req addValue:headers[i + 1] forHTTPHeaderField:headers[i]];
                    }
                }
            }
            NSString *etag = prevMeta[@"etag"];
            if ([etag isKindOfClass:[NSString class]] && etag.length) {
                [req setValue:etag forHTTPHeaderField:@"If-None-Match"];
            }

            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block NSData *respData = nil;
            __block NSURLResponse *respObj = nil;
            __block NSError *respErr = nil;

            NSURLSessionDataTask *dataTask = [session dataTaskWithRequest:req
                                                        completionHandler:^(NSData *d, NSURLResponse *r, NSError *e) {
                respData = d;
                respObj = r;
                respErr = e;
                dispatch_semaphore_signal(sem);
            }];
            [lock lock];
            activeNetTask = dataTask;
            BOOL alreadyExpired = expired;
            [lock unlock];
            if (alreadyExpired) {
                [session invalidateAndCancel];
                allOk = NO;
                break;
            }
            [dataTask resume];
            dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
            [lock lock];
            activeNetTask = nil;
            [lock unlock];
            [session finishTasksAndInvalidate];

            int64_t fetchedMs = (int64_t)llround(NSDate.date.timeIntervalSince1970 * 1000.0);
            if (respErr) {
                allOk = NO;
                NSDictionary *meta = @{
                    @"kind": @"error",
                    @"reason": bgReasonForError(respErr),
                    @"fetchedAtMs": @(fetchedMs),
                };
                NSData *mj = [NSJSONSerialization dataWithJSONObject:meta options:0 error:nil];
                if (mj) [mj writeToURL:[self resultMetaURLForId:tid] atomically:YES];
            } else {
                NSHTTPURLResponse *http = (NSHTTPURLResponse *)respObj;
                NSInteger status = http ? http.statusCode : 200;
                if (status == 304) {
                    NSMutableDictionary *meta = [@{
                        @"kind": @"ok",
                        @"status": @(304),
                        @"fetchedAtMs": @(fetchedMs),
                        @"notModified": @YES,
                    } mutableCopy];
                    if (etag.length) meta[@"etag"] = etag;
                    NSData *mj = [NSJSONSerialization dataWithJSONObject:meta options:0 error:nil];
                    if (mj) [mj writeToURL:[self resultMetaURLForId:tid] atomically:YES];
                } else if (respData.length > maxBytes) {
                    allOk = NO;
                    NSDictionary *meta = @{
                        @"kind": @"error",
                        @"reason": @"too-large",
                        @"fetchedAtMs": @(fetchedMs),
                    };
                    NSData *mj = [NSJSONSerialization dataWithJSONObject:meta options:0 error:nil];
                    if (mj) [mj writeToURL:[self resultMetaURLForId:tid] atomically:YES];
                } else {
                    NSMutableDictionary *meta = [@{
                        @"kind": @"ok",
                        @"status": @(status),
                        @"fetchedAtMs": @(fetchedMs),
                        @"notModified": @NO,
                    } mutableCopy];
                    NSString *newEtag = [http valueForHTTPHeaderField:@"ETag"];
                    if (newEtag.length) meta[@"etag"] = newEtag;
                    if (respData) [respData writeToURL:[self resultBodyURLForId:tid] atomically:YES];
                    else [[NSData data] writeToURL:[self resultBodyURLForId:tid] atomically:YES];
                    NSData *mj = [NSJSONSerialization dataWithJSONObject:meta options:0 error:nil];
                    if (mj) [mj writeToURL:[self resultMetaURLForId:tid] atomically:YES];
                }
            }
        }

        [lock lock];
        BOOL ok = allOk && !expired, runsApp = !expired && [NSUserDefaults.standardUserDefaults boolForKey:kWatched];
        fetched = runsApp;
        [lock unlock];
        [self tellWatchers];
        if (runsApp) dispatch_async(dispatch_get_main_queue(), ^{ PhoneRunHidden(^{ finish(ok); }); });
        else finish(ok);
    });
}

- (NSMutableDictionary *)metaForId:(NSString *)tid {
    NSData *data = [NSData dataWithContentsOfURL:[self resultMetaURLForId:tid]];
    id meta = data.length ? [NSJSONSerialization JSONObjectWithData:data options:NSJSONReadingMutableContainers error:nil] : nil;
    return [meta isKindOfClass:[NSMutableDictionary class]] ? meta : nil;
}

/// Tells of every refresh that no watcher was told of yet, oldest first. On _ioQueue.
- (void)tellWatchers {
    if (!_watchers.count) return;
    NSMutableArray<NSArray *> *news = [NSMutableArray array];
    for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:[self resultsDirectory].path error:nil]) {
        if (![name hasSuffix:@".json"]) continue;
        NSString *tid = [name substringToIndex:name.length - 5];
        NSMutableDictionary *meta = [self metaForId:tid];
        if (meta && ![meta[@"told"] boolValue]) [news addObject:@[tid, meta]];
    }
    [news sortUsingComparator:^NSComparisonResult(NSArray *a, NSArray *b) {
        return [@([a[1][@"fetchedAtMs"] longLongValue]) compare:@([b[1][@"fetchedAtMs"] longLongValue])];
    }];
    for (NSArray *item in news) {
        NSString *tid = item[0];
        NSMutableDictionary *meta = item[1];
        NSData *body = nil;
        NSArray<NSString *> *values = [@[tid] arrayByAddingObjectsFromArray:[self valuesFor:meta id:tid body:&body]];
        for (PhoneCall *watcher in _watchers) [watcher sendValues:values body:body];
        meta[@"told"] = @YES;
        [[NSJSONSerialization dataWithJSONObject:meta options:0 error:nil] writeToURL:[self resultMetaURLForId:tid] atomically:YES];
    }
}

- (void)watchRefreshes:(PhoneCall *)call {
    [NSUserDefaults.standardUserDefaults setBool:YES forKey:kWatched];
    __weak PhoneCall *weakCall = call;
    call.onCancel = ^{ dispatch_async(self->_ioQueue, ^{ if (weakCall) [self->_watchers removeObject:weakCall]; }); };
    dispatch_async(_ioQueue, ^{
        [self->_watchers addObject:call];
        [self tellWatchers];
    });
}

- (void)status:(PhoneCall *)call {
    NSString *ident = bgRefreshIdentifier();
    if (!bgHasFetchMode() || !bgHasPermittedIdentifier(ident)) {
        [call replyWithValues:@[@"unavailable"] body:nil];
        return;
    }
#if TARGET_OS_SIMULATOR
    [call replyWithValues:@[@"unavailable"] body:nil];
    return;
#else
    UIBackgroundRefreshStatus st = UIApplication.sharedApplication.backgroundRefreshStatus;
    switch (st) {
        case UIBackgroundRefreshStatusAvailable: [call replyWithValues:@[@"available"] body:nil]; break;
        case UIBackgroundRefreshStatusDenied: [call replyWithValues:@[@"denied"] body:nil]; break;
        case UIBackgroundRefreshStatusRestricted: [call replyWithValues:@[@"restricted"] body:nil]; break;
    }
#endif
}

- (void)scheduleRefresh:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    if (!bgValidId(tid)) { [call failWithReason:@"invalid refresh id"]; return; }
    NSURL *url = [NSURL URLWithString:[call arg:1]];
    if (!bgIsHttpUrl(url)) { [call failWithReason:@"bad-url"]; return; }
    NSString *method = [call arg:2].length ? [call arg:2] : @"GET";
    unsigned long long parsedMins = strtoull([call arg:3].UTF8String, NULL, 10);
    uint32_t mins = parsedMins < kMinRefreshMinutes ? kMinRefreshMinutes : (parsedMins > 10080ull ? 10080u : (uint32_t)parsedMins);
    BOOL wifiOnly = [[call arg:4] isEqualToString:@"true"];
    BOOL requiresCharging = [[call arg:5] isEqualToString:@"true"];
    unsigned long long maxBytes = strtoull([call arg:6].UTF8String, NULL, 10);
    if (maxBytes == 0) maxBytes = kDefaultMaxRefreshBytes;
    if (maxBytes > kHardMaxRefreshBytes) maxBytes = kHardMaxRefreshBytes;

    NSString *ident = bgRefreshIdentifier();
    if (!bgHasFetchMode()) {
        [call failWithReason:@"Info.plist missing UIBackgroundModes entry fetch"];
        return;
    }
    if (!bgHasPermittedIdentifier(ident)) {
        [call failWithReason:[NSString stringWithFormat:@"Info.plist missing BGTaskSchedulerPermittedIdentifiers entry %@", ident]];
        return;
    }
    UIBackgroundRefreshStatus st = UIApplication.sharedApplication.backgroundRefreshStatus;
    if (st == UIBackgroundRefreshStatusDenied) { [call failWithReason:@"permission denied"]; return; }
    if (st == UIBackgroundRefreshStatusRestricted) { [call failWithReason:@"permission restricted"]; return; }

    NSMutableArray<NSString *> *headers = [NSMutableArray array];
    for (NSUInteger i = 7; i + 1 < call.args.count; i += 2) {
        [headers addObject:call.args[i]];
        [headers addObject:call.args[i + 1]];
    }

    dispatch_async(_ioQueue, ^{
        NSMutableDictionary *tasks = [self loadTasksLocked];
        NSDictionary *previous = tasks[tid];
        tasks[tid] = [@{
            @"id": tid,
            @"url": url.absoluteString,
            @"method": method,
            @"intervalMinutes": @(mins),
            @"wifiOnly": @(wifiOnly),
            @"requiresCharging": @(requiresCharging),
            @"maxBytes": @(maxBytes),
            @"headers": headers,
        } mutableCopy];

        NSError *err = [self submitNextRequestForTasks:tasks];
        if (err) {
            if (previous) tasks[tid] = [previous mutableCopy];
            else [tasks removeObjectForKey:tid];
            if ([err.domain isEqualToString:BGTaskSchedulerErrorDomain]) {
                if (err.code == BGTaskSchedulerErrorCodeUnavailable) {
                    [call failWithReason:@"unavailable"];
                    return;
                }
                if (err.code == BGTaskSchedulerErrorCodeNotPermitted) {
                    [call failWithReason:[NSString stringWithFormat:@"Info.plist missing BGTaskSchedulerPermittedIdentifiers entry %@", ident]];
                    return;
                }
                if (err.code == BGTaskSchedulerErrorCodeTooManyPendingTaskRequests) {
                    [call failWithReason:@"too many pending background tasks"];
                    return;
                }
            }
            [call failWithReason:err.localizedDescription ?: @"failed to schedule refresh"];
            return;
        }
        [self saveTasksLocked:tasks];
        [call replyWithValues:@[tid, @(mins).stringValue] body:nil];
    });
}

- (void)cancelRefresh:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    dispatch_async(_ioQueue, ^{
        NSMutableDictionary *tasks = [self loadTasksLocked];
        if (!tid.length) {
            [tasks removeAllObjects];
        } else {
            [tasks removeObjectForKey:tid];
        }
        [self saveTasksLocked:tasks];
        (void)[self submitNextRequestForTasks:tasks];
        [call replyWithValues:@[] body:nil];
    });
}

- (void)listRefreshes:(PhoneCall *)call {
    dispatch_async(_ioQueue, ^{
        NSDictionary *tasks = [self loadTasksLocked];
        NSMutableArray<NSString *> *out = [NSMutableArray array];
        NSArray<NSString *> *keys = [tasks.allKeys sortedArrayUsingSelector:@selector(compare:)];
        for (NSString *tid in keys) {
            NSDictionary *cfg = tasks[tid];
            [out addObject:tid];
            [out addObject:cfg[@"url"] ?: @""];
            [out addObject:@([cfg[@"intervalMinutes"] unsignedIntValue]).stringValue];
        }
        [call replyWithValues:out body:nil];
    });
}

- (void)refreshResult:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    if (!bgValidId(tid)) { [call failWithReason:@"invalid refresh id"]; return; }
    dispatch_async(_ioQueue, ^{
        NSData *body = nil;
        NSArray<NSString *> *values = [self valuesFor:[self metaForId:tid] id:tid body:&body];
        [call replyWithValues:values body:body];
    });
}

- (NSArray<NSString *> *)valuesFor:(NSDictionary *)meta id:(NSString *)tid body:(NSData **)body {
    NSString *when = @([meta[@"fetchedAtMs"] longLongValue]).stringValue;
    if ([meta[@"kind"] isEqual:@"ok"]) {
        *body = [NSData dataWithContentsOfURL:[self resultBodyURLForId:tid]];
        return @[@"ok", @([meta[@"status"] longLongValue]).stringValue, when, [meta[@"notModified"] boolValue] ? @"true" : @"false"];
    }
    if ([meta[@"kind"] isEqual:@"error"]) return @[@"error", meta[@"reason"] ?: @"failed", when];
    return @[@"none"];
}

- (void)clearRefreshResult:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    dispatch_async(_ioQueue, ^{
        NSFileManager *fm = NSFileManager.defaultManager;
        if (!tid.length) {
            NSURL *dir = [self resultsDirectory];
            for (NSString *name in [fm contentsOfDirectoryAtPath:dir.path error:nil]) {
                [fm removeItemAtURL:[dir URLByAppendingPathComponent:name] error:nil];
            }
        } else if (bgValidId(tid)) {
            [fm removeItemAtURL:[self resultMetaURLForId:tid] error:nil];
            [fm removeItemAtURL:[self resultBodyURLForId:tid] error:nil];
        }
        [call replyWithValues:@[] body:nil];
    });
}
@end

static VenuleBackgroundManager *sharedBackground(void) {
    static VenuleBackgroundManager *manager;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ manager = [[VenuleBackgroundManager alloc] init]; });
    return manager;
}

__attribute__((constructor)) static void registerBackgroundServices(void) {
    PhoneRegister(@"background.status", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBackground() status:call]; });
    PhoneRegister(@"background.schedule_refresh", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBackground() scheduleRefresh:call]; });
    PhoneRegister(@"background.cancel_refresh", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBackground() cancelRefresh:call]; });
    PhoneRegister(@"background.list_refreshes", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBackground() listRefreshes:call]; });
    PhoneRegister(@"background.refresh_result", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBackground() refreshResult:call]; });
    PhoneRegister(@"background.watch_refreshes", ^(PhoneCall *call) { [sharedBackground() watchRefreshes:call]; });
    PhoneRegister(@"background.clear_refresh_result", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBackground() clearRefreshResult:call]; });
    PhoneAtLaunch(^{ [sharedBackground() prepareAtLaunch]; });
}
