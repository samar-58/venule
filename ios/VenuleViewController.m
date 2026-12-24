#import "VenuleViewController.h"
#import "VenuleApp.h"
#import "PhoneServices.h"
#import "PhoneTyping.h"
#import "ui_abi.h"
#import "PhoneEmoji.h"
#import <QuartzCore/CAMetalLayer.h>
#import <TargetConditionals.h>
#import <mach/mach.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <sys/sysctl.h>
#import <sys/time.h>
#import <time.h>
#import <unistd.h>

// HostEvent on the wire: points in sixteenths, time in monotonic ns.
enum { Tick = 1, Resize, Move, Down, Up, Scroll, Key };
// Venule's own events, numbered as in examples/host/app.blood.
enum { PhoneReply = 100, PhoneBack, PhoneForeground, PhoneBackground, PhoneTouch, PhoneAppearance, PhoneEdit, PhoneClock };
enum { TouchDown, TouchMove, TouchUp, TouchCancel, TouchEdge = 256, TouchSecond = 512 };
enum { WantsFrame = 1, Snapshot = 4, HandlesBack = 8, Light = 16 };

static uint64_t venuleBenchNowUs(void) {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000uLL;
}

/// Process start on CLOCK_UPTIME_RAW, so startup covers everything after the process launches.
static uint64_t venuleBenchProcessStartUs(void) {
    struct kinfo_proc info = {0};
    size_t size = sizeof(info);
    int query[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()};
    struct timeval wall;
    uint64_t nowUs = venuleBenchNowUs();
    if (sysctl(query, 4, &info, &size, NULL, 0) != 0 || size == 0 || gettimeofday(&wall, NULL) != 0) return nowUs;
    struct timeval start = info.kp_proc.p_starttime;
    int64_t ageUs = ((int64_t)wall.tv_sec - start.tv_sec) * 1000000 + (int64_t)wall.tv_usec - start.tv_usec;
    return ageUs > 0 && (uint64_t)ageUs < nowUs ? nowUs - (uint64_t)ageUs : nowUs;
}

static uint64_t venuleBenchMemoryBytes(void) {
    task_vm_info_data_t vmInfo;
    mach_msg_type_number_t vmCount = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&vmInfo, &vmCount) == KERN_SUCCESS &&
        vmInfo.phys_footprint > 0uLL) {
        return (uint64_t)vmInfo.phys_footprint;
    }
    mach_task_basic_info_data_t basicInfo;
    mach_msg_type_number_t basicCount = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&basicInfo, &basicCount) == KERN_SUCCESS &&
        basicInfo.resident_size > 0uLL) {
        return (uint64_t)basicInfo.resident_size;
    }
    return 0uLL;
}

static NSString *venuleBenchUtcIsoTimestamp(void) {
    time_t now = time(NULL);
    struct tm utc;
    if (gmtime_r(&now, &utc) == NULL) return @"1970-01-01T00:00:00Z";
    char buf[32];
    size_t n = strftime(buf, sizeof buf, "%Y-%m-%dT%H:%M:%SZ", &utc);
    return n > 0 ? [[NSString alloc] initWithBytes:buf length:n encoding:NSUTF8StringEncoding] : @"1970-01-01T00:00:00Z";
}

static NSString *venuleBenchTraceSource(void) {
#if TARGET_OS_SIMULATOR
    return @"simulator";
#else
    return @"device";
#endif
}

static NSString *venuleBenchBuildMode(void) {
#ifdef NDEBUG
    return @"release";
#else
    return @"debug";
#endif
}

static NSString *venuleBenchDeviceName(void) {
#if TARGET_OS_SIMULATOR
    const char *simName = getenv("SIMULATOR_DEVICE_NAME");
    if (simName && simName[0] != '\0') return [NSString stringWithUTF8String:simName];
#endif
    NSString *model = UIDevice.currentDevice.model;
    return model.length > 0 ? model : @"iOS";
}

static BOOL venuleBenchIsInputEvent(uint32_t kind) {
    return kind == Down || kind == Up || kind == Scroll || kind == Key ||
           kind == UI_EV_COMMIT || kind == UI_EV_PREEDIT || kind == UI_EV_A11Y_ACTION || kind == PhoneTouch || kind == PhoneEdit;
}

@interface VenuleSurface : UIView <PhoneSurface>
@property(nonatomic) uint64_t handle;
@property(nonatomic) UiMetal *renderer;
@property(nonatomic) NSURL *snapshotURL;
@property(nonatomic) CADisplayLink *link;
@property(nonatomic) PhoneTyping *typing;
@property(nonatomic) NSArray *drawnElements; // What Blood drew, in reading order.
@property(nonatomic) BOOL handlesBack, newApp;
@property(nonatomic) BOOL light; // The app is drawn in light mode.
@property(nonatomic) NSMutableArray<void (^)(void)> *waiting; // Replies that arrived while suspended.
@property(nonatomic) BOOL wasSuspended;
@property(nonatomic) NSDictionary<NSNumber *, UIAccessibilityElement *> *elements;
@property(nonatomic, weak) UITouch *finger;
@property(nonatomic, weak) UITouch *secondFinger; // For making pictures larger.
@property(nonatomic) BOOL suspended, retry, inFlight, clockSynced, failed;
@property(nonatomic) CFTimeInterval lastFailure;
@property(nonatomic) int failures;
@property(nonatomic) int64_t clockOffsetMs;
@property(nonatomic) CGSize size;
@property(nonatomic) CGFloat scale;
@property(nonatomic) BOOL traceEnabled, traceToLog, traceLaunched, traceResumed;
@property(nonatomic) FILE *traceFile;
@property(nonatomic) uint64_t traceEventStartUs, traceLaunchAtUs, traceLastAtUs, traceLastPresentedUs;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text;
- (void)reopenAppAfter:(void (^)(void))swap;
- (void)traceRecordFrameStartUs:(uint64_t)startUs endUs:(uint64_t)endUs;
@end

@interface VenuleElement : UIAccessibilityElement
@property(nonatomic) uint64_t node;
@end

static UIAccessibilityTraits a11yTraitsForNode(const UiA11yNode *node) {
    UIAccessibilityTraits traits = UIAccessibilityTraitStaticText;
    if (node->role == UI_A11Y_ROLE_BUTTON || node->role == UI_A11Y_ROLE_SWITCH) {
        traits = UIAccessibilityTraitButton;
        if (node->role == UI_A11Y_ROLE_SWITCH) {
            if (@available(iOS 17.0, *)) {
                traits |= UIAccessibilityTraitToggleButton;
            }
        }
    }
    if (node->flags & UI_A11Y_FLAG_DISABLED) traits |= UIAccessibilityTraitNotEnabled;
    if (node->flags & (UI_A11Y_FLAG_SELECTED | UI_A11Y_FLAG_CHECKED)) traits |= UIAccessibilityTraitSelected;
    return traits;
}

@implementation VenuleElement
- (BOOL)accessibilityActivate {
    if (!(self.accessibilityTraits & UIAccessibilityTraitButton) ||
        (self.accessibilityTraits & UIAccessibilityTraitNotEnabled)) return NO;
    VenuleSurface *surface = self.accessibilityContainer;
    if (surface.elements[@(_node)] != self) return NO;
    return [surface send:UI_EV_A11Y_ACTION mods:UI_A11Y_ACT_PRESS a:(int32_t)_node b:(int32_t)(_node >> 32) text:nil];
}
@end

// Active synchronous borrows keyed by Blood handle (main thread only).
// Never interpret a Blood integer as a native pointer.
static NSMapTable<NSNumber *, VenuleSurface *> *activeSurfaces(void) {
    static NSMapTable<NSNumber *, VenuleSurface *> *table;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        table = [NSMapTable strongToWeakObjectsMapTable];
    });
    return table;
}

static VenuleSurface *surface(uint64_t h) {
    if (!h || !NSThread.isMainThread) return nil;
    VenuleSurface *s = [activeSurfaces() objectForKey:@(h)];
    return s && s.inFlight && s.handle == h ? s : nil;
}

float blood_ui_measure_text(uint64_t h, const uint8_t *p, uint64_t n, float pt, uint64_t weight,
                            const uint8_t *family, uint64_t len) {
    return ui_metal_measure_text(surface(h).renderer, p, n, pt, (uint32_t)weight, family, len);
}

uint64_t blood_ui_font_metrics(uint64_t h, float size_pt, uint64_t face, float *out, uint64_t out_cap) {
    VenuleSurface *s = surface(h);
    if (!s || !s.renderer || !out || out_cap < 4u || face > UINT32_MAX) return 0;
    float m[4] = { 0 };
    if (!ui_metal_font_metrics(s.renderer, size_pt, (uint32_t)face, m)) return 0;
    memcpy(out, m, sizeof m);
    return 4;
}

uint64_t blood_ui_toggle_fullscreen(uint64_t h) { (void)h; return 0; }

uint64_t blood_ui_present_frame(uint64_t h, const QuadInst *q, uint64_t nq, const TriInst *tri, uint64_t nt,
    const IconRun *icons, uint64_t ni, const TextRun *runs, uint64_t nr, const uint8_t *bytes, uint64_t nb,
    const StrokeInst *lines, uint64_t nl, const ImageInst *images, uint64_t nm, const ClipRect *clips, uint64_t nc,
    uint64_t flags, uint64_t sidebar) {
    VenuleSurface *s = surface(h);
    // Accept known PresentArgs.flags bits: active (0x1), frame kind (0x6), offscreen (0x8), sync tx (0x10).
    const uint64_t known_flags = 1uLL | 6uLL | (uint64_t)UI_PRESENT_OFFSCREEN | (uint64_t)UI_PRESENT_SYNC_TX;
    if (!s || (flags & ~known_flags) != 0uLL || sidebar || (nq | nt | ni | nr | nl | nc) > UINT32_MAX) return 0;
    bool offscreen = (flags & UI_PRESENT_OFFSCREEN) != 0uLL;
    bool sync_tx = ((flags & UI_PRESENT_SYNC_TX) != 0uLL) && [NSThread isMainThread];
    // Extend a solid root behind the safe area, using the same linear sRGB as Metal.
    const QuadInst *page = NULL;
    for (uint64_t i = 0; i < nq && i < 4; i++) {
        if (q[i].fill[3] == 1 && q[i].rect[2] >= s.size.width && q[i].rect[3] >= s.size.height) page = &q[i];
    }
    if (!offscreen) {
        CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceLinearSRGB);
        CGFloat rgba[] = {page ? page->fill[0] : 0, page ? page->fill[1] : 0, page ? page->fill[2] : 0, 1};
        CGColorRef color = CGColorCreate(space, rgba);
        s.superview.backgroundColor = [UIColor colorWithCGColor:color];
        CGColorRelease(color);
        CGColorSpaceRelease(space);
    }
    bool record_trace = s.traceEnabled && s.traceResumed && !offscreen;
    ParagraphFrame words = {
        .runs = runs, .run_count = (uint32_t)nr, .icons = icons, .icon_count = (uint32_t)ni,
        .text = bytes, .text_length = nb, .clips = clips, .clip_count = (uint32_t)nc,
    };
    PhoneColorEmoji(s.renderer, (float)s.scale, &words);
    uint64_t dropped = ui_metal_dropped_frames(s.renderer);
    uint64_t us = ui_metal_render_frame(s.renderer, q, (uint32_t)nq, tri, (uint32_t)nt, words.icons, words.icon_count,
        words.runs, words.run_count, words.text, words.text_length, lines, (uint32_t)nl, images, (uint32_t)nm, clips, (uint32_t)nc,
        0, (sync_tx ? UI_METAL_FRAME_SYNC : 0u) | (offscreen ? UI_METAL_FRAME_OFFSCREEN : 0u));
    if (sync_tx) ui_metal_trace_sync_tx(s.renderer, 8u, false, 0uLL);
    s.retry = ui_metal_dropped_frames(s.renderer) != dropped;
    if (record_trace && !s.retry) {
        [s traceRecordFrameStartUs:s.traceEventStartUs endUs:venuleBenchNowUs()];
    }
    return us;
}

void venule_request(uint64_t h, uint32_t request, const uint8_t *service, size_t service_len,
    const uint8_t *args, size_t args_len, const uint8_t *body, size_t body_len) {
    VenuleSurface *s = surface(h);
    if (!s) return;
    PhoneStart(s, request, [[NSString alloc] initWithBytes:service length:service_len encoding:NSUTF8StringEncoding],
               [NSData dataWithBytes:args length:args_len], [NSData dataWithBytes:body length:body_len]);
}

static NSString *span(const uint8_t *p, uint64_t n, uint32_t start, uint32_t size) {
    if (!size || start > n || size > n - start) return nil;
    return [[NSString alloc] initWithBytes:p + start length:size encoding:NSUTF8StringEncoding];
}

uint64_t blood_ui_a11y_update(uint64_t h, const UiA11yNode *nodes, uint64_t count,
    const uint64_t *removed, uint64_t removedCount, const uint8_t *p, uint64_t n, uint64_t focus, uint64_t focusChanged) {
    (void)removed; (void)focus; (void)focusChanged;
    VenuleSurface *s = surface(h);
    // ui.ios.Surface.frame submits the full clipped visible() snapshot, so removed IDs are already absent from nodes.
    if (!s || count > UINT32_MAX || (count && !nodes) || (removedCount && !removed) || (n && !p)) return 0;
    NSArray *prevOrdered = s.drawnElements;
    BOOL layoutChanged = (prevOrdered == nil && count > 0) || (prevOrdered.count != count);
    NSMutableArray *ordered = [NSMutableArray arrayWithCapacity:(NSUInteger)count];
    NSMutableDictionary *next = [NSMutableDictionary dictionaryWithCapacity:(NSUInteger)count];
    for (uint64_t i = 0; i < count; i++) {
        const UiA11yNode *node = &nodes[i];
        NSNumber *key = @(node->id);
        VenuleElement *existing = (VenuleElement *)s.elements[key];
        VenuleElement *e = existing ?: [[VenuleElement alloc] initWithAccessibilityContainer:s];
        CGRect frame = CGRectMake(node->x, node->y, node->w, node->h);
        if (!layoutChanged && (!existing || prevOrdered[(NSUInteger)i] != e ||
            !CGRectEqualToRect(e.accessibilityFrameInContainerSpace, frame))) {
            layoutChanged = YES;
        }
        e.node = node->id;
        e.accessibilityLabel = span(p, n, node->label_at, node->label_len);
        e.accessibilityValue = span(p, n, node->value_at, node->value_len);
        e.accessibilityTraits = a11yTraitsForNode(node);
        e.accessibilityFrameInContainerSpace = frame;
        next[key] = e;
        [ordered addObject:e];
    }
    s.elements = next;
    s.drawnElements = ordered;
    // Web pages and videos sit on the surface as views and speak for themselves.
    NSMutableArray *all = [ordered mutableCopy];
    UIView *field = s.typing.view;
    for (NSUInteger i = 0; field && i < all.count; i++) {
        if (((VenuleElement *)all[i]).node == s.typing.field) all[i] = field; // The system's own field knows more.
    }
    for (UIView *view in s.subviews) if (view != field.superview && !view.hidden) [all addObject:view];
    s.accessibilityElements = all;
    if (layoutChanged) {
        UIAccessibilityPostNotification(UIAccessibilityLayoutChangedNotification, nil);
    }
    return 1;
}

uint64_t blood_ui_a11y_announce(uint64_t h, const uint8_t *p, uint64_t n, uint64_t polite) {
    VenuleSurface *s = surface(h);
    if (!s || !p || !n || n > UINT32_MAX) return 0;
    NSString *msg = span(p, n, 0, (uint32_t)n);
    if (!msg.length) return 0;
    NSAttributedString *attr = [[NSAttributedString alloc]
        initWithString:msg
            attributes:@{UIAccessibilitySpeechAttributeQueueAnnouncement: @(polite != 0)}];
    UIAccessibilityPostNotification(UIAccessibilityAnnouncementNotification, attr);
    return 1;
}

static int32_t fixed(CGFloat x) { return (int32_t)lrint(x * 16); }

@implementation VenuleSurface
+ (Class)layerClass { return CAMetalLayer.class; }
- (BOOL)canBecomeFirstResponder { return YES; }

- (void)traceEmitPrefix:(NSString *)prefix object:(NSDictionary *)obj {
    if (!_traceEnabled) return;
    NSError *error = nil;
    NSData *jsonData = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&error];
    if (!jsonData) return;
    NSString *jsonText = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];
    if (!jsonText) return;
    if (_traceFile) {
        fprintf(_traceFile, "%s %s\n", prefix.UTF8String, jsonText.UTF8String);
        fflush(_traceFile);
    }
    if (_traceToLog) {
        NSLog(@"%@ %@", prefix, jsonText);
    }
}

- (uint64_t)traceNextAtUs:(uint64_t)rawUs {
    uint64_t atUs = rawUs < _traceLastAtUs ? _traceLastAtUs : rawUs;
    _traceLastAtUs = atUs;
    return atUs;
}

- (void)traceEnsureLaunched {
    if (!_traceEnabled || _traceLaunched) return;
    NSInteger fps = self.window.screen.maximumFramesPerSecond;
    uint64_t budgetUs = fps > 0 ? (uint64_t)lrint(1000000.0 / (double)fps) : 16667uLL;
    NSString *app = NSBundle.mainBundle.bundleIdentifier;
    if (app.length == 0) app = NSProcessInfo.processInfo.processName;
    if (app.length == 0) app = @"venule";
    NSString *osVersion = UIDevice.currentDevice.systemVersion;
    if (osVersion.length == 0) osVersion = @"unknown";
    [self traceEmitPrefix:@"VENULE_BENCH_META" object:@{
        @"protocol": @1,
        @"source": venuleBenchTraceSource(),
        @"frame_budget_us": @(budgetUs),
        @"capture": @{
            @"platform": @"ios",
            @"device": venuleBenchDeviceName(),
            @"os_version": osVersion,
            @"app": app,
            @"build_mode": venuleBenchBuildMode(),
            @"clock": @"clock_uptime_raw",
            @"captured_at": venuleBenchUtcIsoTimestamp(),
        },
    }];
    uint64_t launchUs = _traceLaunchAtUs;
    _traceLastAtUs = launchUs;
    _traceLastPresentedUs = launchUs;
    _traceLaunched = YES;
    [self traceEmitPrefix:@"VENULE_BENCH_EVENT" object:@{@"kind": @"launch", @"at_us": @(launchUs)}];
}

- (void)traceRecordResume {
    if (!_traceEnabled || !self.window || _traceResumed) return;
    [self traceEnsureLaunched];
    uint64_t atUs = [self traceNextAtUs:venuleBenchNowUs()];
    _traceResumed = YES;
    [self traceEmitPrefix:@"VENULE_BENCH_EVENT" object:@{@"kind": @"resume", @"at_us": @(atUs)}];
}

- (void)traceRecordSuspend {
    if (!_traceEnabled || !_traceResumed) return;
    uint64_t atUs = [self traceNextAtUs:venuleBenchNowUs()];
    _traceResumed = NO;
    [self traceEmitPrefix:@"VENULE_BENCH_EVENT" object:@{@"kind": @"suspend", @"at_us": @(atUs)}];
}

- (void)traceRecordInput {
    if (!_traceEnabled || !_traceResumed) return;
    uint64_t atUs = [self traceNextAtUs:venuleBenchNowUs()];
    [self traceEmitPrefix:@"VENULE_BENCH_EVENT" object:@{@"kind": @"input", @"at_us": @(atUs)}];
}

- (void)traceRecordFrameStartUs:(uint64_t)startUs endUs:(uint64_t)endUs {
    if (!_traceEnabled || !_traceResumed) return;
    uint64_t atUs = [self traceNextAtUs:startUs];
    uint64_t presentedUs = endUs < atUs ? atUs : endUs;
    if (presentedUs < _traceLastPresentedUs) presentedUs = _traceLastPresentedUs;
    _traceLastPresentedUs = presentedUs;
    [self traceEmitPrefix:@"VENULE_BENCH_EVENT" object:@{
        @"kind": @"frame",
        @"at_us": @(atUs),
        @"presented_us": @(presentedUs),
    }];
    uint64_t memBytes = venuleBenchMemoryBytes();
    if (memBytes > 0uLL) {
        uint64_t memAtUs = [self traceNextAtUs:venuleBenchNowUs()];
        [self traceEmitPrefix:@"VENULE_BENCH_EVENT" object:@{
            @"kind": @"memory",
            @"at_us": @(memAtUs),
            @"bytes": @(memBytes),
        }];
    }
}

- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame])) return nil;
    const char *tracePath = getenv("VENULE_BENCH_TRACE_PATH");
    const char *traceFlag = getenv("VENULE_BENCH_TRACE");
    BOOL wantsLog = traceFlag && (strcmp(traceFlag, "1") == 0 || strcmp(traceFlag, "log") == 0 || strcmp(traceFlag, "true") == 0);
    if ((tracePath && tracePath[0] != '\0') || wantsLog) {
        if (tracePath && tracePath[0] != '\0') {
            _traceFile = fopen(tracePath, "a");
            if (!_traceFile) NSLog(@"Venule iOS: cannot open VENULE_BENCH_TRACE_PATH=%s", tracePath);
        }
        _traceToLog = wantsLog;
        if (_traceFile || _traceToLog) {
            _traceEnabled = YES;
            _traceLaunchAtUs = venuleBenchProcessStartUs();
        }
    }
    [self registerForTraitChanges:@[UITraitUserInterfaceStyle.class, UITraitPreferredContentSizeCategory.class]
                      withHandler:^(VenuleSurface *surface, UITraitCollection *previous) {
        (void)previous;
        [surface sendAppearance];
    }];
    __weak VenuleSurface *weakSelf = self;
    _typing = [[PhoneTyping alloc] initOn:self edited:^(NSString *text, CGFloat top, CGFloat bottom, CGFloat height) {
        [weakSelf typed:text caretFrom:top to:bottom height:height];
    } returned:^{
        [weakSelf send:Key mods:0 a:UI_KEY_ENTER b:0 text:nil];
    }];
    _typing.dragged = ^(UIGestureRecognizerState state, CGPoint at) { [weakSelf dragged:state at:at]; };
    _waiting = [NSMutableArray array];
    self.multipleTouchEnabled = YES;
    [self addGestureRecognizer:[[UIHoverGestureRecognizer alloc] initWithTarget:self action:@selector(hover:)]];
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(suspend:) name:UIApplicationWillResignActiveNotification object:nil];
    [nc addObserver:self selector:@selector(resume:) name:UIApplicationDidBecomeActiveNotification object:nil];
    return self;
}

- (void)didMoveToWindow {
    [super didMoveToWindow];
    [_link invalidate];
    _link = nil;
    if (!self.window) { [self suspend:nil]; return; }
    _link = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
    _link.paused = YES;
    [_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    [self resume:nil];
}

- (void)dealloc {
    [self traceRecordSuspend];
    if (_traceFile) {
        fflush(_traceFile);
        fclose(_traceFile);
        _traceFile = NULL;
    }
    if (_handle) blood_ios_close(_handle);
    if (_renderer) ui_metal_destroy(_renderer);
}

- (void)suspend:(NSNotification *)notification {
    (void)notification;
    if (_finger && !_suspended) [self touch:TouchCancel];
    _finger = _secondFinger = nil;
    if (!_suspended && _handle) [self send:PhoneBackground mods:0 a:0 b:0 text:nil];
    _suspended = _wasSuspended = YES;
    _link.paused = YES;
    [self traceRecordSuspend];
}

- (void)resume:(NSNotification *)notification {
    (void)notification;
    _suspended = NO;
    _size = CGSizeZero;
    [self traceRecordResume];
    [self setNeedsLayout];
}

- (void)layoutSubviews {
    [super layoutSubviews];
    CGSize size = CGSizeMake(floor(self.bounds.size.width), floor(self.bounds.size.height));
    CGFloat scale = self.window.screen.scale;
    if (_failed || _suspended || !self.window || size.width < 1 || size.height < 1 || scale <= 0) return;
    if (_handle && _renderer && CGSizeEqualToSize(_size, size) && _scale == scale) return;
    _finger = _secondFinger = nil;
    if (!_handle) {
        NSData *data = [NSData dataWithContentsOfURL:_snapshotURL];
        _handle = blood_ios_open(data.bytes, data.length);
        if (!_handle || blood_last_trap_code()) { [self fail]; return; }
        _newApp = YES;
    }
    if (!_renderer) {
        _renderer = ui_metal_create((__bridge void *)self.layer, size.width, size.height, scale, false);
        if (!_renderer) { NSLog(@"Cannot initialize Metal"); return; }
        [self registerFonts];
    } else {
        ui_metal_resize(_renderer, size.width, size.height, scale);
    }
    _size = size;
    _scale = scale;
    // The phone may have switched between light and dark while the app was paused and couldn't be told.
    if (_newApp || _wasSuspended) [self sendAppearance];
    _newApp = NO;
    [self send:Resize mods:0 a:fixed(size.width) b:fixed(size.height) text:nil];
    if (_wasSuspended) [self send:PhoneForeground mods:0 a:0 b:0 text:nil];
    _wasSuspended = NO;
    NSArray<void (^)(void)> *waiting = [_waiting copy];
    [_waiting removeAllObjects];
    for (void (^reply)(void) in waiting) reply();
}

/// The app's fonts, from assets/fonts. A name such as 16-Inter.ttf makes it face 16.
- (void)registerFonts {
    NSURL *folder = [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:@"assets/fonts"];
    for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:folder.path error:nil]) {
        const char *path = [folder URLByAppendingPathComponent:name].path.UTF8String;
        if (name.intValue > 0 && !ui_metal_register_face(_renderer, (uint32_t)name.intValue, (const uint8_t *)path, strlen(path), 0))
            NSLog(@"Can't use the font %@. Faces are 16 to 31.", name);
    }
}

- (void)sendAppearance {
    CGFloat percent = [UIFontMetrics.defaultMetrics scaledValueForValue:100 compatibleWithTraitCollection:self.traitCollection];
    BOOL dark = self.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
    [self send:PhoneAppearance mods:0 a:dark b:(int32_t)lround(percent) text:nil];
}

- (void)deliverReply:(uint32_t)request state:(PhoneState)state bytes:(NSData *)bytes {
    if (_suspended || !_renderer) {
        __weak VenuleSurface *weakSelf = self;
        [_waiting addObject:^{ [weakSelf deliverReply:request state:state bytes:bytes]; }];
        return;
    }
    [self send:PhoneReply mods:0 a:(int32_t)request b:(int32_t)state text:bytes];
}

- (void)reopenAppAfter:(void (^)(void))swap {
    NSMutableData *saved = [NSMutableData dataWithLength:_handle && !_failed ? blood_ios_snapshot(_handle, NULL, 0) : 0];
    if (saved.length) blood_ios_snapshot(_handle, saved.mutableBytes, saved.length);
    [self reopenAppWith:_failed ? [NSData dataWithContentsOfURL:_snapshotURL] : saved after:swap];
}

- (void)reopenAppWith:(NSData *)saved after:(void (^)(void))swap {
    PhoneClose(self);
    [_waiting removeAllObjects];
    [_typing place:@[] body:NSData.data];
    [_typing updateWhileHeld:NO light:_light];
    if (_handle) blood_ios_close(_handle);
    if (swap) swap();
    _failed = NO;
    _handle = blood_ios_open(saved.bytes, saved.length);
    if (!_handle || blood_last_trap_code()) { [self fail]; return; }
    _size = CGSizeZero; // Forces the next layout to send a resize.
    _newApp = YES;
    _clockSynced = NO;
    [self setNeedsLayout];
}

/// The app's own code failed. What happens then is described in examples/host/crashes.blood.
- (void)fail {
    NSString *message = @(blood_last_trap_msg() ?: "failed");
    NSLog(@"The app failed: %@", message);
    PhoneRecordCrash(message);
    _failed = YES;
    _link.paused = YES;
    CFTimeInterval now = CACurrentMediaTime();
    _failures = now - _lastFailure < 10 ? _failures + 1 : 1;
    _lastFailure = now;
    __weak VenuleSurface *weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf recover]; });
}

- (void)recover {
    if (!_failed) return; // `venule dev` was quicker.
    if (_failures > 2) {
        UIAlertController *alert = [UIAlertController alertControllerWithTitle:nil message:@"Something went wrong."
            preferredStyle:UIAlertControllerStyleAlert];
        __weak VenuleSurface *weakSelf = self;
        [alert addAction:[UIAlertAction actionWithTitle:@"Try again" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
            (void)action;
            weakSelf.failures = 0;
            [weakSelf reopenAppWith:[NSData dataWithContentsOfURL:weakSelf.snapshotURL] after:nil];
        }]];
        [self.presenter presentViewController:alert animated:YES completion:nil];
        return;
    }
    if (_failures == 2) {
        NSURL *aside = [_snapshotURL URLByAppendingPathExtension:@"failed"];
        if ([NSFileManager.defaultManager fileExistsAtPath:_snapshotURL.path]) {
            [NSFileManager.defaultManager removeItemAtURL:aside error:nil];
            [NSFileManager.defaultManager moveItemAtURL:_snapshotURL toURL:aside error:nil];
        }
    }
    [self reopenAppWith:[NSData dataWithContentsOfURL:_snapshotURL] after:nil];
}

- (UIViewController *)presenter {
    UIViewController *top = self.window.rootViewController;
    while (top.presentedViewController) top = top.presentedViewController;
    return top;
}

- (uint32_t)setImage:(uint32_t)image rgba:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height {
    if (!_renderer) return 0;
    if (rgba) return ui_metal_upload_image(_renderer, image, rgba.bytes, rgba.length, width, height);
    ui_metal_release_image(_renderer, image);
    return 0;
}

- (void)tick:(CADisplayLink *)link {
    (void)link;
    [self send:_retry ? Resize : Tick mods:0 a:fixed(_size.width) b:fixed(_size.height) text:nil];
}

- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text {
    if (_failed || _suspended || !_renderer || !_handle || _inFlight || !NSThread.isMainThread) return NO;
    uint64_t handle = _handle;
    NSNumber *key = @(handle);
    NSMapTable<NSNumber *, VenuleSurface *> *active = activeSurfaces();
    if ([active objectForKey:key]) return NO;
    if (_traceEnabled && venuleBenchIsInputEvent(kind)) {
        [self traceRecordInput];
    }
    if (_traceEnabled) _traceEventStartUs = venuleBenchNowUs();
    _inFlight = YES;
    [active setObject:self forKey:key];
    uint64_t nowNs = (uint64_t)(CACurrentMediaTime() * 1e9);
    bool reduceMotion = UIAccessibilityIsReduceMotionEnabled();
    int64_t wallMs = (int64_t)llround(NSDate.date.timeIntervalSince1970 * 1000.0);
    int64_t offsetMs = wallMs - (int64_t)(nowNs / 1000000uLL);
    if (!_clockSynced || llabs(offsetMs - _clockOffsetMs) > 500) {
        blood_ios_event(handle, PhoneClock, 0, (int32_t)(uint32_t)wallMs,
                        (int32_t)(uint32_t)((uint64_t)wallMs >> 32), nowNs, reduceMotion, NULL, 0);
        _clockSynced = YES;
        _clockOffsetMs = offsetMs;
    }
    uint32_t requests = blood_ios_event(handle, kind, mods, a, b, nowNs, reduceMotion, text.bytes, text.length);
    if ([active objectForKey:key] == self) [active removeObjectForKey:key];
    _inFlight = NO;
    if (blood_last_trap_code()) { [self fail]; return NO; }
    _link.paused = !_retry && !(requests & WantsFrame);
    if (requests & Snapshot) [self saveState];
    _handlesBack = (requests & HandlesBack) != 0;
    if (_light != ((requests & Light) != 0)) {
        _light = !_light;
        [self.window.rootViewController setNeedsStatusBarAppearanceUpdate];
    }
    [_typing updateWhileHeld:_finger != nil light:_light];
    return YES;
}

- (void)saveState {
    NSError *error = nil;
    NSMutableData *data = [NSMutableData dataWithLength:blood_ios_snapshot(_handle, NULL, 0)];
    if (data.length) {
        blood_ios_snapshot(_handle, data.mutableBytes, data.length);
        if (![data writeToURL:_snapshotURL options:NSDataWritingAtomic error:&error]) NSLog(@"Cannot save app state: %@", error);
    } else {
        [NSFileManager.defaultManager removeItemAtURL:_snapshotURL error:nil];
    }
}

- (void)point:(uint32_t)kind at:(CGPoint)p {
    [self send:kind mods:0 a:fixed(p.x) b:fixed(p.y) text:nil];
}
- (void)hover:(UIHoverGestureRecognizer *)recognizer {
    if (!_finger) [self point:Move at:recognizer.state == UIGestureRecognizerStateEnded ? CGPointMake(-1, -1) : [recognizer locationInView:self]];
}
// examples/host/touch.blood decides what fingers mean, so they are reported as they are.
- (void)touch:(uint32_t)phase { [self touch:phase by:_finger]; }
- (void)touch:(uint32_t)phase by:(UITouch *)finger {
    CGPoint p = [finger locationInView:self];
    [self send:PhoneTouch mods:phase a:fixed(p.x) b:fixed(p.y) text:nil];
}
- (void)touchesBegan:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    (void)event;
    for (UITouch *touch in touches) {
        if (!_finger) {
            _finger = touch;
            [_typing finish];
            [self touch:_handlesBack && [_finger locationInView:self].x < 24 ? TouchDown | TouchEdge : TouchDown];
        } else if (!_secondFinger) {
            _secondFinger = touch;
            [self touch:TouchDown | TouchSecond by:touch];
        }
    }
}
- (void)touchesMoved:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    (void)event;
    if (_finger && [touches containsObject:_finger]) [self touch:TouchMove];
    if (_secondFinger && [touches containsObject:_secondFinger]) [self touch:TouchMove | TouchSecond by:_secondFinger];
}
- (void)touchesEnded:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    (void)event;
    [self lift:touches phase:TouchUp];
}
- (void)touchesCancelled:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    (void)event;
    [self lift:touches phase:TouchCancel];
}
- (void)lift:(NSSet<UITouch *> *)touches phase:(uint32_t)phase {
    if (_secondFinger && [touches containsObject:_secondFinger]) {
        [self touch:phase | TouchSecond by:_secondFinger];
        _secondFinger = nil;
    }
    if (!_finger || ![touches containsObject:_finger]) return;
    [self touch:phase];
    _finger = nil;
    [_typing updateWhileHeld:NO light:_light];
}
- (BOOL)accessibilityScroll:(UIAccessibilityScrollDirection)direction {
    if (direction != UIAccessibilityScrollDirectionDown && direction != UIAccessibilityScrollDirectionUp) return NO;
    [self point:Move at:CGPointMake(_size.width / 2, _size.height / 2)];
    CGFloat delta = _size.height / 3 * (direction == UIAccessibilityScrollDirectionDown ? -1 : 1);
    [self send:Scroll mods:0 a:0 b:fixed(delta) text:nil];
    UIAccessibilityPostNotification(UIAccessibilityPageScrolledNotification, nil);
    return YES;
}
/// A finger that started on the field being typed in, but moves what is around it.
- (void)dragged:(UIGestureRecognizerState)state at:(CGPoint)p {
    if (_finger) return;
    uint32_t phase = state == UIGestureRecognizerStateBegan ? TouchDown : state == UIGestureRecognizerStateChanged ? TouchMove
        : state == UIGestureRecognizerStateEnded ? TouchUp : TouchCancel;
    if (phase == TouchDown && _handlesBack && p.x < 24) phase |= TouchEdge;
    [self send:PhoneTouch mods:phase a:fixed(p.x) b:fixed(p.y) text:nil];
}
- (void)typed:(NSString *)text caretFrom:(CGFloat)top to:(CGFloat)bottom height:(CGFloat)height {
    if ([self send:PhoneEdit mods:(uint32_t)fixed(height) a:fixed(top) b:fixed(bottom) text:[text dataUsingEncoding:NSUTF8StringEncoding]] || _suspended) return;
    __weak VenuleSurface *weakSelf = self; // The app is in the middle of an event. Tell it after that.
    dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf typed:text caretFrom:top to:bottom height:height]; });
}
- (void)placeTyping:(PhoneCall *)call {
    [_typing place:call.args body:call.body];
    if (!_inFlight) [_typing updateWhileHeld:_finger != nil light:_light];
}
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event {
    UIKey *key = presses.anyObject.key;
    if (key && (key.keyCode == UIKeyboardHIDUsageKeyboardEscape || key.keyCode == UIKeyboardHIDUsageKeyboardTab ||
                key.keyCode == UIKeyboardHIDUsageKeyboardReturnOrEnter)) {
        int code = key.keyCode == UIKeyboardHIDUsageKeyboardEscape ? UI_KEY_ESCAPE :
            key.keyCode == UIKeyboardHIDUsageKeyboardTab ? UI_KEY_TAB : UI_KEY_ENTER;
        [self send:Key mods:key.modifierFlags & UIKeyModifierShift ? 2 : 0 a:code b:0 text:nil];
    } else [super pressesBegan:presses withEvent:event];
}
@end

__attribute__((constructor)) static void registerTyping(void) {
    PhoneRegister(@"typing.place", ^(PhoneCall *call) { [(VenuleSurface *)call.canvas placeTyping:call]; });
}

@implementation VenuleViewController {
    NSURL *_url;
    VenuleSurface *_surface;
}
- (instancetype)initWithSnapshotURL:(NSURL *)url {
    if ((self = [super initWithNibName:nil bundle:nil])) _url = url;
    return self;
}
- (void)viewDidLoad {
    [super viewDidLoad];
    VenuleSurface *surface = [[VenuleSurface alloc] initWithFrame:CGRectZero];
    surface.snapshotURL = _url;
    surface.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:surface];
    _surface = surface;
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [surface.topAnchor constraintEqualToAnchor:safe.topAnchor],
        [surface.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],
        [surface.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [surface.bottomAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor]
    ]];
}
- (void)reopenAppAfter:(void (^)(void))swap { [_surface reopenAppAfter:swap]; }
- (UIStatusBarStyle)preferredStatusBarStyle {
    return _surface.light ? UIStatusBarStyleDarkContent : UIStatusBarStyleLightContent;
}
@end
