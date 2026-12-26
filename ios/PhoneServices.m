#import "PhoneServices.h"

static NSMutableDictionary<NSString *, PhoneService> *services(void) {
    static NSMutableDictionary<NSString *, PhoneService> *table;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ table = [NSMutableDictionary dictionary]; });
    return table;
}

void PhoneRegister(NSString *name, PhoneService service) { services()[name] = [service copy]; }

static NSMutableDictionary<NSString *, NSString *> *leftOut;
void PhoneLeftOut(NSString *module, NSString *service) {
    if (!leftOut) leftOut = [NSMutableDictionary dictionary];
    leftOut[service] = module;
}

static NSMutableArray<void (^)(void)> *atLaunch, *atEnd, *atClose;
static void add(NSMutableArray<void (^)(void)> *__strong *list, void (^work)(void)) {
    if (!*list) *list = [NSMutableArray array];
    [*list addObject:[work copy]];
}
static void runAll(NSArray<void (^)(void)> *list) { for (void (^work)(void) in list) work(); }

static NSDictionary *g_launchOptions;

void PhoneAtLaunch(void (^work)(void)) { add(&atLaunch, work); }
void PhoneAtEnd(void (^work)(void)) { add(&atEnd, work); }
void PhoneAtClose(void (^work)(void)) { add(&atClose, work); }

void PhoneRunAtLaunch(NSDictionary *options) {
    g_launchOptions = [options copy];
    runAll(atLaunch);
}

NSDictionary *PhoneLaunchOptions(void) { return g_launchOptions; }

void PhoneRunAtEnd(void) { runAll(atEnd); }

static BOOL readU32(NSData *data, NSUInteger *at, uint32_t *value) {
    if (data.length - *at < 4) return NO;
    [data getBytes:value range:NSMakeRange(*at, 4)];
    *value = CFSwapInt32LittleToHost(*value);
    *at += 4;
    return YES;
}

static NSArray<NSString *> *unpackStrings(NSData *data) {
    NSMutableArray<NSString *> *items = [NSMutableArray array];
    NSUInteger at = 0;
    uint32_t count = 0, size = 0;
    if (!readU32(data, &at, &count)) return items;
    for (uint32_t i = 0; i < count; i++) {
        if (!readU32(data, &at, &size) || size > data.length - at) break;
        NSString *item = [[NSString alloc] initWithData:[data subdataWithRange:NSMakeRange(at, size)]
                                               encoding:NSUTF8StringEncoding];
        [items addObject:item ?: @""];
        at += size;
    }
    return items;
}

static void appendU32(NSMutableData *out, NSUInteger value) {
    uint32_t wire = CFSwapInt32HostToLittle((uint32_t)value);
    [out appendBytes:&wire length:4];
}

static NSData *packReply(NSArray<NSString *> *values, NSData *body) {
    NSMutableData *out = [NSMutableData data];
    appendU32(out, values.count);
    for (NSString *value in values) {
        NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
        appendU32(out, bytes.length);
        [out appendData:bytes];
    }
    if (body) [out appendData:body];
    return out;
}

/// Calls that aren't finished. The host's own have the id 0 and get no answer. Main thread only.
static NSMutableArray<PhoneCall *> *openCalls(void) {
    static NSMutableArray<PhoneCall *> *calls;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ calls = [NSMutableArray array]; });
    return calls;
}

@implementation PhoneCall {
    __weak id<PhoneSurface> _surface;
    uint32_t _request;
    NSString *_service;
    BOOL _over; // Answered, cancelled or closed.
}
@synthesize onCancel = _onCancel;
@synthesize answersSoon = _answersSoon;

- (instancetype)initWithSurface:(id<PhoneSurface>)surface request:(uint32_t)request service:(NSString *)service args:(NSArray<NSString *> *)args body:(NSData *)body {
    if ((self = [super init])) {
        _surface = surface;
        _request = request;
        _service = service;
        _args = args;
        _body = body;
    }
    return self;
}

/// Whether `surface` made this call, or is gone. A `request` of 0 means any.
- (BOOL)isRequest:(uint32_t)request of:(id<PhoneSurface>)surface {
    return (_surface == surface || !_surface) && (!request || request == _request);
}

- (void)setOnCancel:(void (^)(void))stop {
    @synchronized(self) {
        if (!_over) { _onCancel = [stop copy]; return; }
    }
    // Services that start on a thread of their own can be cancelled before they get here.
    if (stop) dispatch_async(dispatch_get_main_queue(), stop);
}

- (void (^)(void))onCancel {
    @synchronized(self) { return _onCancel; }
}

- (BOOL)over {
    @synchronized(self) { return _over; }
}

/// Lets go of `onCancel`, which often holds what holds this call, and returns it.
- (void (^)(void))end {
    @synchronized(self) {
        void (^stop)(void) = _onCancel;
        _onCancel = nil;
        _over = YES;
        return stop;
    }
}

- (NSString *)arg:(NSUInteger)index { return index < _args.count ? _args[index] : @""; }

- (void)answer:(PhoneState)state bytes:(NSData *)bytes {
    // Always hop, even from the main thread: the app may still be inside the event that made the request.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (![openCalls() containsObject:self]) return; // Already finished, cancelled or closed.
        if (state != PhoneMore) {
            [openCalls() removeObject:self];
            [self end];
        }
        if (self->_request) [self->_surface deliverReply:self->_request state:state bytes:bytes];
    });
}

- (void)replyWithValues:(NSArray<NSString *> *)values body:(NSData *)body { [self answer:PhoneDone bytes:packReply(values, body)]; }
- (void)sendValues:(NSArray<NSString *> *)values body:(NSData *)body { [self answer:PhoneMore bytes:packReply(values, body)]; }
- (void)failWithReason:(NSString *)reason { [self answer:PhoneFailed bytes:packReply(@[reason ?: @"failed"], nil)]; }
- (UIViewController *)presenter { return [_surface presenter]; }
- (UIView *)canvas { return (UIView *)_surface; }
- (uint32_t)uploadImage:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height {
    return [_surface setImage:0 rgba:rgba width:width height:height];
}
- (void)freeImage:(uint32_t)image { if (image) [_surface setImage:image rgba:nil width:0 height:0]; }
@end

static __weak UIViewController *g_unwanted;

/// iOS doesn't listen until the screen is there, and a picker that another process draws can take seconds to come.
static void dismissOnceThere(UIViewController *screen, NSUInteger triesLeft) {
    if (!screen || screen.isBeingDismissed) return;
    if (screen.presentingViewController && !screen.isBeingPresented) {
        [screen.presentingViewController dismissViewControllerAnimated:YES completion:nil];
        return;
    }
    if (triesLeft == 0) return; // It never came, or was closed already.
    g_unwanted = screen;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        dismissOnceThere(screen, triesLeft - 1);
    });
}

void PhoneDismiss(UIViewController *screen) { dismissOnceThere(screen, 400); }

BOOL PhoneIsLeaving(UIViewController *screen) { return screen.isBeingDismissed || (screen && screen == g_unwanted); }

static void stopCall(PhoneCall *call) {
    void (^stop)(void) = [call end];
    if (stop) stop();
}

/// The first argument is the id of the request to cancel.
static void cancelCall(id<PhoneSurface> surface, PhoneCall *cancel) {
    uint32_t request = (uint32_t)[cancel arg:0].longLongValue;
    for (PhoneCall *call in [openCalls() copy]) {
        if (call != cancel && [call isRequest:request of:surface]) {
            [call failWithReason:@"cancelled"];
            stopCall(call);
        }
    }
    [cancel replyWithValues:@[] body:nil];
}

static NSMutableArray<id<UIApplicationDelegate>> *appDelegates;
void PhoneAddAppDelegate(id<UIApplicationDelegate> part) {
    if (!appDelegates) appDelegates = [NSMutableArray array];
    [appDelegates addObject:part];
}
NSArray<id<UIApplicationDelegate>> *PhoneAppDelegates(void) { return appDelegates; }

static void (^hiddenApp)(void (^)(void));
void PhoneSetHiddenApp(void (^run)(void (^)(void))) { hiddenApp = [run copy]; }
void PhoneRunHidden(void (^done)(void)) { if (hiddenApp) hiddenApp(done); else done(); }

BOOL PhoneIsBusy(id<PhoneSurface> surface) {
    for (PhoneCall *call in openCalls()) if ([call isRequest:0 of:surface] && call.answersSoon) return YES;
    return NO;
}

void PhoneClose(id<PhoneSurface> surface) {
    for (PhoneCall *call in [openCalls() copy]) {
        if (![call isRequest:0 of:surface]) continue;
        [openCalls() removeObject:call];
        stopCall(call);
    }
    runAll(atClose);
}

/// iOS closes its pickers together with the app, so there is never one. See framework/core/answers.blood.
__attribute__((constructor)) static void registerAnswers(void) {
    PhoneRegister(@"answers.late", ^(PhoneCall *call) { [call replyWithValues:@[] body:nil]; });
}

void PhoneStart(id<PhoneSurface> surface, uint32_t request, NSString *service, NSData *args, NSData *body) {
    PhoneCall *call = [[PhoneCall alloc] initWithSurface:surface request:request service:service args:unpackStrings(args) body:body];
    if (request) [openCalls() addObject:call]; // Nobody waits for an answer to request 0.
    PhoneService handler = service ? services()[service] : nil;
    if ([service isEqualToString:@"cancel"]) cancelCall(surface, call);
    else if (handler) handler(call);
    else {
        NSString *module = leftOut[[service componentsSeparatedByString:@"."].firstObject ?: @""];
        [call failWithReason:module ? [module stringByAppendingString:@" isn't in this build. Add it to modules under [app] in venule.toml."]
                                    : [@"unknown service: " stringByAppendingString:service ?: @"?"]];
    }
}
