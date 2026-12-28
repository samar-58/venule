#import "VenuleViewController.h"
#import "VenuleApp.h"
#import "PhoneServices.h"
#import "PhoneLanguages.h"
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
// Venule's own events, numbered as in framework/core/app.blood.
enum { PhoneReply = 100, PhoneBack, PhoneForeground, PhoneAppBackground, PhoneTouch, PhoneAppearance, PhoneEdit, PhoneClock, PhoneAssist, PhoneEdges = 111, PhoneAgain };
enum { TouchDown, TouchMove, TouchUp, TouchCancel, TouchEdge = 256, TouchSecond = 512 };
enum { StepHidden = 1 << 30 }; // In the mods of any event: hear it, but draw nothing.
enum { StepLater = 1 << 29 }; // The same, because a tick follows that draws.
enum : uint32_t { WantsFrame = 1, Snapshot = 4, Turned = 0x20000000, HandlesBack = 0x40000000, Light = 0x80000000 };
// What a screen reader can ask for, and what it is told: see framework/core/accessible.blood.
enum { AskElements, AskPress, AskReveal, AskForward, AskBack, AskMore, AskLess, AskAction = 16 };
enum { RoleText, RoleHeading, RoleButton, RoleLink, RoleImage, RoleSwitch, RoleTab, RoleField, RoleAdjustable, RoleList, RolePages, RoleSheet };
enum { CanPress = 1, Disabled = 2, Selected = 4, CanBeOn = 8, IsOn = 16, CanOpen = 32, IsOpen = 64, ReadOnly = 128, Secret = 256,
    SeveralLines = 512, CanAdjust = 1024, Seen = 2048, Sideways = 4096, CanGoForward = 8192, CanGoBack = 16384 };

// Kinds and flags of what Blood draws. See `placeGlass`.
enum { VenuleQuadGlassPill = 3, VenuleQuadOverlay = 4 };

/// In ios/metal_mac.patch.
void venule_metal_prepare(UiMetal *renderer, bool (^alive)(void));
void venule_metal_load_font(UiMetal *renderer, NSString *text, float size, uint32_t face);
void venule_metal_load_symbol(UiMetal *renderer, NSString *name);
void venule_metal_moving(UiMetal *renderer, bool moving);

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

/// With VENULE_BENCH_SHOWN set, the app says on stderr when it got where, in microseconds since the process started.
/// tools/bench/twin compares that with a native app that says the same.
static BOOL venuleBenchShows(void) {
    static int shows = -1;
    if (shows < 0) shows = getenv("VENULE_BENCH_SHOWN") != NULL;
    return shows;
}
static void venuleBenchMark(const char *name) {
    if (venuleBenchShows()) fprintf(stderr, "VENULE_BENCH_MARK %llu %s\n", venuleBenchNowUs() - venuleBenchProcessStartUs(), name);
}
__attribute__((constructor)) static void venuleBenchLoaded(void) { venuleBenchMark("loaded"); }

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

#if VENULE_BENCH
#import "VenuleBench.h"
#endif

static NSNotificationName const VenuleSymbolReady = @"VenuleSymbolReady";

/// Knows how long the last frame waited for one of its three buffers. It only does when all are on their way to the screen.
@interface VenuleLayer : CAMetalLayer
@property(nonatomic) CFTimeInterval waited;
/// The texts in the frame that is being drawn. Only set while measuring, and then it is reported when they are seen.
@property(nonatomic) NSUInteger texts;
@end
@implementation VenuleLayer
- (id<CAMetalDrawable>)nextDrawable {
    CFTimeInterval start = CACurrentMediaTime();
    id<CAMetalDrawable> drawable = [super nextDrawable];
    _waited = CACurrentMediaTime() - start;
#if VENULE_BENCH && !TARGET_OS_SIMULATOR
    if (venuleBenchPlays()) {
        int frame = venuleBenchFrameCount;
        venuleBenchFrames[frame].waited = _waited;
        [drawable addPresentedHandler:^(id<MTLDrawable> shown) { venuleBenchFrames[frame].seen = shown.presentedTime; }];
    }
#endif
#if !TARGET_OS_SIMULATOR
    if (_texts > 0) {
        NSUInteger texts = _texts;
        [drawable addPresentedHandler:^(id<MTLDrawable> shown) {
            if (shown.presentedTime == 0) return; // It never was.
            fprintf(stderr, "VENULE_BENCH_SHOWN %.0f %lu %llu\n", shown.presentedTime * 1e6 - venuleBenchProcessStartUs(), (unsigned long)texts, venuleBenchMemoryBytes());
        }];
    }
#endif
    return drawable;
}
@end

@interface VenuleSurface : UIView <PhoneSurface>
@property(nonatomic) uint64_t handle;
@property(nonatomic) UiMetal *renderer;
@property(nonatomic) NSURL *snapshotURL;
@property(nonatomic) CADisplayLink *link;
@property(nonatomic) CFTimeInterval lastDrawn;
@property(nonatomic) PhoneTyping *typing;
@property(nonatomic) BOOL handlesBack, newApp;
@property(nonatomic) BOOL light; // The app is drawn in light mode.
@property(nonatomic) BOOL turned; // It is drawn from right to left.
@property(nonatomic) NSMutableArray<void (^)(void)> *waiting; // Replies that arrived while paused.
@property(nonatomic, copy) void (^typedLate)(void); // The last text that did.
@property(nonatomic) NSMutableArray<void (^)(void)> *resting; // To call when the app has nothing left to do while hidden.
@property(nonatomic) UIBackgroundTaskIdentifier unfinished; // What keeps iOS from stopping it until then.
@property(nonatomic) CFTimeInterval lastHeard, busySince;
@property(nonatomic) NSUInteger turn; // Counts hidden steps. Each says anew when to wake the app.
@property(nonatomic) BOOL recoverLater;
@property(nonatomic) BOOL wasSuspended;
@property(nonatomic, weak) UITouch *finger;
@property(nonatomic, weak) UITouch *secondFinger; // For making pictures larger.
@property(nonatomic) BOOL suspended, retry, inFlight, clockSynced, failed, catchingUp;
@property(nonatomic) CFTimeInterval lastSave, saveCost, saveDue; // Since when there is something to save, or 0.
@property(nonatomic) NSUInteger savedLength;
@property(nonatomic) CFTimeInterval lastFailure;
@property(nonatomic) int failures;
@property(nonatomic) BOOL fromSaved; // It was opened with saved data, and hasn't been drawn since.
@property(nonatomic) int64_t clockOffsetMs;
@property(nonatomic) CFTimeInterval drawnFor; // When the last tick's frame was to be on the screen.
@property(nonatomic) NSUInteger mayCatchUp; // For how many more ticks. See `tick:`.
@property(nonatomic) CGSize size;
@property(nonatomic) UIEdgeInsets edges, toldEdges; // What content stays clear of, and what the app was last told.
@property(nonatomic, weak) UIView *clear; // Takes up the room that is left. See `clearMoved`.
@property(nonatomic) BOOL follows; // The keyboard is on its way, and the app moves with it.
@property(nonatomic) CGFloat scale;
@property(nonatomic) BOOL traceEnabled, traceToLog, traceLaunched, traceResumed;
@property(nonatomic) FILE *traceFile;
@property(nonatomic) uint64_t traceEventStartUs, traceLaunchAtUs, traceLastAtUs, traceLastPresentedUs;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text;
- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text time:(CFTimeInterval)time;
- (void)reopenAppAfter:(void (^)(void))swap;
- (void)traceRecordFrameStartUs:(uint64_t)startUs endUs:(uint64_t)endUs;
- (BOOL)ask:(uint32_t)what of:(uint64_t)element;
- (void)elementsChanged;
- (void)focused:(uint64_t)element;
- (BOOL)scroll:(UIAccessibilityScrollDirection)direction from:(uint64_t)list;
- (void)placeGlass:(QuadInst *)quads count:(uint64_t)count;
- (void)clearMoved;
@end

@interface VenuleOverlayView : UIView
@end

@implementation VenuleOverlayView
+ (Class)layerClass { return CAMetalLayer.class; }
@end

/// Something Blood drew, as VoiceOver knows it. Lists and sheets are kept too, but not shown to it.
@interface VenuleElement : UIAccessibilityElement
@property(nonatomic) uint64_t node, list;
@property(nonatomic) uint32_t role, bits;
@property(nonatomic) NSArray<NSString *> *actions;
@end

/// The traits of a real text field, which make VoiceOver call it one. There is no public name for them.
static UIAccessibilityTraits fieldTraits(BOOL secret) {
    static UIAccessibilityTraits plain, hidden;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        UITextField *field = [[UITextField alloc] init];
        plain = field.accessibilityTraits;
        field.secureTextEntry = YES;
        hidden = field.accessibilityTraits;
    });
    return secret ? hidden : plain;
}

/// Such as "1 of 4".
static NSString *placeWords(uint32_t position, uint32_t of) {
    NSString *words = PhoneWord(@"place", @"{position} of {count}");
    words = [words stringByReplacingOccurrencesOfString:@"{position}" withString:[NSString stringWithFormat:@"%u", position]];
    return [words stringByReplacingOccurrencesOfString:@"{count}" withString:[NSString stringWithFormat:@"%u", of]];
}

static UIAccessibilityTraits traitsFor(uint32_t role, uint32_t bits) {
    UIAccessibilityTraits traits = UIAccessibilityTraitNone;
    switch (role) {
        case RoleText: traits = bits & CanPress ? UIAccessibilityTraitButton : UIAccessibilityTraitStaticText; break;
        case RoleHeading: traits = UIAccessibilityTraitHeader; break;
        case RoleButton: case RoleTab: traits = UIAccessibilityTraitButton; break;
        case RoleLink: traits = UIAccessibilityTraitLink; break;
        case RoleImage: traits = UIAccessibilityTraitImage; break;
        case RoleSwitch: traits = UIAccessibilityTraitButton | UIAccessibilityTraitToggleButton; break;
        case RoleField: traits = fieldTraits((bits & Secret) != 0); break;
        default: break;
    }
    if (role != RoleText && role != RoleField && role != RoleSwitch && bits & CanPress) traits |= UIAccessibilityTraitButton;
    if (bits & CanAdjust || role == RolePages) traits |= UIAccessibilityTraitAdjustable;
    if (bits & Disabled) traits |= UIAccessibilityTraitNotEnabled;
    if (bits & Selected) traits |= UIAccessibilityTraitSelected;
    return traits;
}

@implementation VenuleElement
- (VenuleSurface *)surface { return self.accessibilityContainer; }
- (BOOL)accessibilityActivate { return _bits & CanPress && [self.surface ask:AskPress of:_node]; }
- (void)accessibilityIncrement { [self.surface ask:_role == RolePages ? AskForward : AskMore of:_node]; }
- (void)accessibilityDecrement { [self.surface ask:_role == RolePages ? AskBack : AskLess of:_node]; }
- (void)accessibilityElementDidBecomeFocused { [self.surface focused:_node]; }
- (BOOL)accessibilityScroll:(UIAccessibilityScrollDirection)direction {
    return [self.surface scroll:direction from:_role == RolePages ? _node : _list];
}
- (NSArray<UIAccessibilityCustomAction *> *)accessibilityCustomActions {
    NSMutableArray *all = [NSMutableArray array];
    __weak VenuleElement *weakSelf = self;
    for (NSUInteger i = 0; i < _actions.count; i++) {
        [all addObject:[[UIAccessibilityCustomAction alloc] initWithName:_actions[i] actionHandler:^BOOL(UIAccessibilityCustomAction *action) {
            (void)action;
            VenuleElement *element = weakSelf;
            return element && [element.surface ask:AskAction + (uint32_t)i of:element.node];
        }]];
    }
    return all;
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
    // The app stays clear of the status bar and the home indicator, but its page color belongs behind them too.
    // As in hosts/android/app_host.c.
    CGFloat top = s.toldEdges.top, bottom = s.size.height - s.toldEdges.bottom;
    for (uint64_t i = 0; i < nq && i < 4; i++) {
        QuadInst *part = (QuadInst *)&q[i]; // Blood fills this list again before it is next used.
        if (part->fill[3] < 1 || part->rect[0] >= 1 || part->rect[2] <= s.size.width - 1 ||
            fabs(part->rect[1] - top) >= 1 || fabs(part->rect[1] + part->rect[3] - bottom) >= 1) continue;
        part->rect[1] = 0;
        part->rect[3] = (float)s.size.height;
        if (part->clip[2] > 0) { // All zeros means it isn't clipped.
            part->clip[1] = 0;
            part->clip[3] = (float)s.size.height;
        }
    }
    // What is behind the surface shows for a moment when the phone is turned. Same linear sRGB as Metal.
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
    if (!offscreen) [s placeGlass:(QuadInst *)q count:nq];
    bool record_trace = s.traceEnabled && s.traceResumed && !offscreen;
    if (venuleBenchShows()) ((VenuleLayer *)s.layer).texts = offscreen ? 0 : MAX(nr, 1);
    ParagraphFrame words = {
        .runs = runs, .run_count = (uint32_t)nr, .icons = icons, .icon_count = (uint32_t)ni,
        .text = bytes, .text_length = nb, .clips = clips, .clip_count = (uint32_t)nc,
    };
    PhoneColorEmoji(s.renderer, (float)s.scale, &words);
    venule_metal_moving(s.renderer, CACurrentMediaTime() - s.lastDrawn < 0.05);
    uint64_t dropped = ui_metal_dropped_frames(s.renderer);
    uint64_t us = ui_metal_render_frame(s.renderer, q, (uint32_t)nq, tri, (uint32_t)nt, words.icons, words.icon_count,
        words.runs, words.run_count, words.text, words.text_length, lines, (uint32_t)nl, images, (uint32_t)nm, clips, (uint32_t)nc,
        0, UI_METAL_FRAME_NO_GLYPH_BUDGET | (sync_tx ? UI_METAL_FRAME_SYNC : 0u) | (offscreen ? UI_METAL_FRAME_OFFSCREEN : 0u));
    static int marked;
    if (marked < 4 && venuleBenchShows()) { marked++; venuleBenchMark("frame drawn"); }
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

/// Called after every frame that changed something. What is on the screen is only looked at when it is asked for.
uint64_t blood_ui_a11y_update(uint64_t h, const UiA11yNode *nodes, uint64_t count,
    const uint64_t *removed, uint64_t removedCount, const uint8_t *p, uint64_t n, uint64_t focus, uint64_t focusChanged) {
    (void)nodes; (void)count; (void)removed; (void)removedCount; (void)p; (void)n; (void)focus; (void)focusChanged;
    [surface(h) elementsChanged];
    return 1;
}

uint64_t blood_ui_a11y_announce(uint64_t h, const uint8_t *p, uint64_t n, uint64_t polite) {
    if (!surface(h) || !p || !n) return 0;
    NSString *text = [[NSString alloc] initWithBytes:p length:n encoding:NSUTF8StringEncoding];
    if (!text.length) return 0;
    UIAccessibilityPostNotification(UIAccessibilityAnnouncementNotification, [[NSAttributedString alloc] initWithString:text
        attributes:@{UIAccessibilitySpeechAttributeQueueAnnouncement: @(polite != 0)}]);
    return 1;
}

/// Reads the body of `accessible.elements`. Past its end everything is 0 or empty.
typedef struct { const uint8_t *at, *end; } Reader;
static uint32_t readU32(Reader *in) {
    uint32_t value = 0;
    if (in->end - in->at < 4) { in->at = in->end; return 0; }
    memcpy(&value, in->at, 4);
    in->at += 4;
    return value;
}
static uint64_t readU64(Reader *in) { uint64_t low = readU32(in); return low | (uint64_t)readU32(in) << 32; }
static CGFloat readFloat(Reader *in) { uint32_t bits = readU32(in); float value; memcpy(&value, &bits, 4); return value; }
static NSString *readText(Reader *in) {
    uint32_t length = readU32(in);
    if (length > in->end - in->at) length = (uint32_t)(in->end - in->at);
    NSString *text = [[NSString alloc] initWithBytes:in->at length:length encoding:NSUTF8StringEncoding];
    in->at += length;
    return text ?: @"";
}

static int32_t fixed(CGFloat x) { return (int32_t)lrint(x * 16); }

/// Two edges in one number, as `EV_EDGES` in framework/core/app.blood has them.
static int32_t twoEdges(CGFloat low, CGFloat high) { return (int32_t)((uint32_t)fixed(low) | (uint32_t)fixed(high) << 16); }

@implementation VenuleSurface {
    // For VoiceOver: everything in the last answer by its number, and what of that it is shown.
    NSDictionary<NSNumber *, VenuleElement *> *_elements;
    NSArray *_spoken;
    BOOL _stale, _watched, _lookPosted;
    uint64_t _screen, _start, _focus, _spokenField;
    NSMutableDictionary<NSNumber *, NSNumber *> *_left; // Where it was on each screen, to go back there.
    VenuleOverlayView *_overlayView;
    NSMutableArray<UIView *> *_glass; // See `placeGlass`.
#if VENULE_BENCH
    NSArray<NSString *> *_steps; // See `play`.
    NSUInteger _step;
    int _stepFrame;
#endif
    BOOL _dropDue; // See `dropSpareImagesSoon`.
    NSUInteger _withoutGlass; // Frames since there was any.
}
+ (Class)layerClass { return VenuleLayer.class; }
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
    _resting = [NSMutableArray array];
    _unfinished = UIBackgroundTaskInvalid;
    _left = [NSMutableDictionary dictionary];
    _glass = [NSMutableArray array];
    _stale = YES;
    self.multipleTouchEnabled = YES;
    [self addGestureRecognizer:[[UIHoverGestureRecognizer alloc] initWithTarget:self action:@selector(hover:)]];
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(drawAgain:) name:VenuleSymbolReady object:nil];
    [nc addObserver:self selector:@selector(suspend:) name:UIApplicationWillResignActiveNotification object:nil];
    // Drawn as the app is about to be seen, like UIKit's own. It only becomes active some 200 ms after that.
    [nc addObserver:self selector:@selector(willBeSeen:) name:UISceneWillEnterForegroundNotification object:nil];
    [nc addObserver:self selector:@selector(resume:) name:UIApplicationDidBecomeActiveNotification object:nil];
    [nc addObserver:self selector:@selector(leftScreen:) name:UIApplicationDidEnterBackgroundNotification object:nil];
    return self;
}

- (void)didMoveToWindow {
    [super didMoveToWindow];
    [_link invalidate];
    _link = nil;
    if (!self.window) { [self suspend:nil]; return; }
    _link = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
    _link.paused = YES;
    _link.preferredFrameRateRange = CAFrameRateRangeMake(80, 120, 120); // Phones that can't do it use what they have.
    [_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    // iOS may give the app a window in the background, where it must not draw. It becomes active later.
    if (UIApplication.sharedApplication.applicationState == UIApplicationStateBackground) _suspended = _wasSuspended = YES;
    else [self resume:nil];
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

/// Puts Apple's glass where Blood drew a `glass_pill`: a solid capsule, and in it a box of kind `VenuleQuadGlassPill` that
/// draws nothing. The capsule is taken out of the frame, so that nothing of ours is over the glass but its contents.
///
/// Those are drawn in a second layer, above the glass, which costs memory and work for every frame. So it is only there
/// while there is glass on the screen. Before iOS 26 the solid capsule stays.
- (void)placeGlass:(QuadInst *)quads count:(uint64_t)count {
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 260000 // Xcode 16 doesn't know UIGlassEffect.
    if (@available(iOS 26.0, *)) {
        NSUInteger used = 0;
        for (uint64_t i = 0; i < count; i++) {
            QuadInst *mark = &quads[i];
            if (mark->kind != VenuleQuadGlassPill || !(mark->flags & VenuleQuadOverlay)) continue;
            CGRect all = CGRectMake(mark->rect[0], mark->rect[1], mark->rect[2], mark->rect[3]), seen = all;
            if (mark->clip[2] > 0) seen = CGRectIntersection(all, CGRectMake(mark->clip[0], mark->clip[1], mark->clip[2], mark->clip[3])); // All zeros means it isn't clipped.
            QuadInst *solid = i > 0 ? &quads[i - 1] : NULL;
            if (solid && fabsf(solid->rect[0] - mark->rect[0]) < 1 && fabsf(solid->rect[1] - mark->rect[1]) < 1 &&
                fabsf(solid->rect[2] - mark->rect[2]) < 1 && fabsf(solid->rect[3] - mark->rect[3]) < 1) solid->rect[0] = -100000;
            mark->rect[0] = -100000; // Blood fills this list again before it is next used.
            if (CGRectIsEmpty(seen)) continue;
            [self showOverlay:YES];
            if (used == _glass.count) {
                UIView *part = [[UIView alloc] init];
                part.userInteractionEnabled = NO;
                part.accessibilityElementsHidden = YES;
                UIVisualEffectView *glass = [[UIVisualEffectView alloc] initWithEffect:[UIGlassEffect effectWithStyle:UIGlassEffectStyleRegular]];
                glass.cornerConfiguration = [UICornerConfiguration capsuleConfiguration];
                [part addSubview:glass];
                [self insertSubview:part belowSubview:_overlayView];
                [_glass addObject:part];
            }
            UIView *part = _glass[used++];
            part.hidden = NO;
            part.clipsToBounds = !CGRectEqualToRect(seen, all); // Cut off where its contents are, such as at the edge of a page.
            part.frame = seen;
            part.subviews.firstObject.frame = CGRectOffset(all, -seen.origin.x, -seen.origin.y);
        }
        for (NSUInteger i = used; i < _glass.count; i++) _glass[i].hidden = YES;
        [self lightGlass];
        _withoutGlass = used > 0 ? 0 : _withoutGlass + 1;
        if (_withoutGlass == 60) [self showOverlay:NO]; // Not at once: it may only have been scrolled away.
    }
#endif
}

/// The app says whether it is light or dark when its frame has been drawn. An app can be either on any phone.
- (void)lightGlass {
    UIUserInterfaceStyle style = _light ? UIUserInterfaceStyleLight : UIUserInterfaceStyleDark;
    for (UIView *part in _glass) if (part.overrideUserInterfaceStyle != style) part.overrideUserInterfaceStyle = style;
}

/// An iPhone shows a frame two refreshes after it was begun. So there have to be three images for the layer, as the one
/// below has. With the two that ui gives it, every frame waited for one of them, and there were only 30 in a second.
- (void)drawOverlay {
    ui_metal_set_overlay_layer(_renderer, (__bridge void *)_overlayView.layer);
    ((CAMetalLayer *)_overlayView.layer).maximumDrawableCount = 3;
}

- (void)showOverlay:(BOOL)shown {
    if (shown == (_overlayView != nil)) return;
    if (shown) {
        _overlayView = [[VenuleOverlayView alloc] initWithFrame:self.bounds];
        _overlayView.userInteractionEnabled = NO;
        _overlayView.backgroundColor = UIColor.clearColor;
        _overlayView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [self insertSubview:_overlayView atIndex:0]; // Below text fields, web pages and videos, which are above all of it.
        if (_renderer) [self drawOverlay];
    } else {
        for (UIView *part in _glass) [part removeFromSuperview];
        [_glass removeAllObjects];
        if (_renderer) ui_metal_set_overlay_layer(_renderer, NULL);
        [_overlayView removeFromSuperview];
        _overlayView = nil;
    }
}

- (void)suspend:(NSNotification *)notification {
    (void)notification;
    if (_finger && !_suspended) [self touch:TouchCancel];
    _finger = _secondFinger = nil;
    if (!_suspended && _handle) [self send:PhoneAppBackground mods:0 a:0 b:0 text:nil];
    [self saveIfDue];
    dispatch_sync(saving(), ^{}); // The system may end the app from here on.
    _suspended = _wasSuspended = YES;
    _link.paused = YES;
    [self traceRecordSuspend];
}

#if VENULE_BENCH
/// Plays VENULE_BENCH_PLAY. See VenuleBench.h.
- (void)play {
    if (_steps || !getenv("VENULE_BENCH_PLAY")) return;
    _steps = [@(getenv("VENULE_BENCH_PLAY")) componentsSeparatedByString:@"|"];
    CADisplayLink *link = [CADisplayLink displayLinkWithTarget:self selector:@selector(playFrame:)];
    link.preferredFrameRateRange = CAFrameRateRangeMake(80, 120, 120);
    [link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    venuleBenchWatch();
}
- (void)playFrame:(CADisplayLink *)link {
    venuleBenchLastStep = _step == _steps.count ? 0 : CACurrentMediaTime();
    if (_step == _steps.count) {
        [link invalidate];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 2), dispatch_get_main_queue(), ^{
            for (int i = 0; i < venuleBenchFrameCount; i++) {
                VenuleBenchFrame f = venuleBenchFrames[i];
                fprintf(stderr, "PLAY frame %.3f %.3f %.3f %.3f\n", f.tick * 1e3, (f.done - f.begun) * 1e3, f.waited * 1e3, f.seen * 1e3);
            }
            fprintf(stderr, "PLAY done\n");
        });
        return;
    }
    NSArray<NSString *> *step = [[_steps[_step] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet] componentsSeparatedByString:@" "];
    int frame = _stepFrame++, last = 0;
    if (frame == 0) fprintf(stderr, "PLAY step %.3f worked %.1f %s\n", link.timestamp * 1e3, venuleBenchWorked(), _steps[_step].UTF8String);
    if ([step[0] isEqualToString:@"wait"]) last = step[1].intValue;
    if ([step[0] isEqualToString:@"memory"]) venuleBenchMemory();
    if ([step[0] isEqualToString:@"tap"]) {
        last = 5;
        if (frame == 0 || frame == last) [self touch:frame ? TouchUp : TouchDown at:CGPointMake(step[1].doubleValue, step[2].doubleValue) time:link.timestamp];
    }
    if ([step[0] isEqualToString:@"drag"]) {
        last = step[4].intValue;
        CGFloat from = step[2].doubleValue, to = step[3].doubleValue;
        [self touch:frame == 0 ? TouchDown : frame == last ? TouchUp : TouchMove at:CGPointMake(step[1].doubleValue, from + (to - from) * frame / last) time:link.timestamp];
    }
    if (frame >= last) { _step++; _stepFrame = 0; }
}
#endif

- (void)willBeSeen:(NSNotification *)notification {
    if (notification.object != self.window.windowScene) return;
    venuleBenchMark("will be seen");
    if (venuleBenchShows()) UIApplication.sharedApplication.idleTimerDisabled = YES; // A phone that locks can't be measured.
    [self resume:nil];
    [self.window layoutIfNeeded];
#if VENULE_BENCH
    UIApplication.sharedApplication.idleTimerDisabled = YES;
    [self play];
#endif
}

- (void)resume:(NSNotification *)notification {
    (void)notification;
    _suspended = NO;
    _size = CGSizeZero;
    [self clearMoved]; // The keyboard may have gone in the meantime.
    [self traceRecordResume];
    if (_recoverLater) {
        _recoverLater = NO;
        [self recover];
    }
    [self setNeedsLayout];
}

- (void)layoutSubviews {
    [super layoutSubviews];
    if (_overlayView) _overlayView.frame = self.bounds;
    CGSize size = CGSizeMake(floor(self.bounds.size.width), floor(self.bounds.size.height));
    CGFloat scale = self.window.screen.scale;
    if (_failed || _suspended || !self.window || size.width < 1 || size.height < 1 || scale <= 0) return;
    if (_handle && _renderer && CGSizeEqualToSize(_size, size) && _scale == scale) { [self tellEdges]; return; }
    _finger = _secondFinger = nil;
    if (!_handle) {
        [self openWith:[self savedState:nil]];
        if (_failed) return;
    }
    if (!_renderer) {
        if (![self createRenderer:size scale:scale]) return;
    } else {
        ui_metal_resize(_renderer, size.width, size.height, scale);
    }
    _size = size;
    _scale = scale;
    // The phone may have switched between light and dark while the app was paused and couldn't be told.
    if (_newApp || _wasSuspended) [self sendAppearance:StepHidden]; // The resize draws it all, once.
    _newApp = NO;
    if (_wasSuspended) [self send:PhoneForeground mods:StepHidden a:0 b:0 text:nil];
    _toldEdges = UIEdgeInsetsMake(-1, -1, -1, -1); // The app may be another one than before.
    [self tellEdges];
    [self send:Resize mods:0 a:fixed(size.width) b:fixed(size.height) text:nil];
    _wasSuspended = NO;
    [self deliverWaiting];
}

/// The next tick draws what it changes.
- (void)tellEdges {
    if (UIEdgeInsetsEqualToEdgeInsets(_edges, _toldEdges)) return;
    UIEdgeInsets edges = _edges;
    if ([self send:PhoneEdges mods:StepLater a:twoEdges(edges.left, edges.top) b:twoEdges(edges.right, edges.bottom) text:nil]) _toldEdges = edges;
    else if (_inFlight) dispatch_async(dispatch_get_main_queue(), ^{ [self setNeedsLayout]; }); // In the middle of an event.
}

static UIEdgeInsets edgesAround(CGRect clear, CGSize all) {
    return UIEdgeInsetsMake(MAX(0, CGRectGetMinY(clear)), MAX(0, CGRectGetMinX(clear)),
                            MAX(0, all.height - CGRectGetMaxY(clear)), MAX(0, all.width - CGRectGetMaxX(clear)));
}

/// UIKit has given `clear` another place. When the keyboard comes or goes, it says at once where that ends, and moves
/// there with it. The app does the same, a frame at a time. When the phone is turned, it is there at once.
- (void)clearMoved {
    UIEdgeInsets to = edgesAround(_clear.frame, self.superview.bounds.size);
    BOOL upright = to.top == _edges.top && to.left == _edges.left && to.right == _edges.right;
    _follows = upright && _clear.layer.animationKeys.count > 0 && !self.paused && CGSizeEqualToSize(_size, self.superview.bounds.size);
    if (_follows) { _link.paused = NO; return; }
    _edges = to;
    [self setNeedsLayout];
}

- (void)followKeyboard {
    CALayer *shown = _clear.layer.presentationLayer;
    _follows = shown && _clear.layer.animationKeys.count > 0;
    _edges = edgesAround(_follows ? shown.frame : _clear.frame, self.superview.bounds.size);
    [self tellEdges];
}

- (void)openWith:(NSData *)saved {
    _fromSaved = saved.length > 0;
    _handle = blood_ios_open(saved.bytes, saved.length);
    venuleBenchMark("app open");
    if (!_handle || blood_last_trap_code()) { [self fail]; return; }
    _newApp = YES;
}

/// Called on another thread, by a renderer that may be going away.
static void symbolReady(__unused void *context) {
    dispatch_async(dispatch_get_main_queue(), ^{ [NSNotificationCenter.defaultCenter postNotificationName:VenuleSymbolReady object:nil]; });
}

- (BOOL)createRenderer:(CGSize)size scale:(CGFloat)scale {
    _renderer = ui_metal_create((__bridge void *)self.layer, size.width, size.height, scale, false);
    venuleBenchMark("renderer made");
    if (!_renderer) { NSLog(@"Cannot initialize Metal"); return NO; }
    if (_overlayView) [self drawOverlay];
    [self registerFonts];
    // When the first frames are on their way, so that it doesn't slow them down.
    __weak VenuleSurface *weakSelf = self;
    UiMetal *renderer = _renderer;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 4), dispatch_get_main_queue(), ^{
        if (weakSelf.renderer != renderer) return;
        venule_metal_prepare(renderer, ^{ return (bool)(weakSelf.renderer == renderer); });
        [weakSelf loadFonts];
        // From now on new symbols may come a frame later, and say so. The first frames have all of them.
        ui_metal_set_icon_ready_cb(renderer, symbolReady, NULL);
    });
    return YES;
}

- (void)drawAgain:(NSNotification *)notification {
    if ([self send:PhoneAgain mods:StepLater a:0 b:0 text:nil]) return;
    if (_inFlight) dispatch_async(dispatch_get_main_queue(), ^{ [self drawAgain:notification]; }); // In the middle of an event.
}

/// What most screens have, ready before one is opened: the symbols the framework draws itself, and the letters of
/// `Look.standard` in the size the phone's owner wants. An app with a look of its own loads its fonts as it draws them.
- (void)loadFonts {
    for (NSString *name in @[@"chevron.left", @"chevron.right", @"xmark", @"checkmark.circle.fill"]) venule_metal_load_symbol(_renderer, name);
    double scale = [UIFontMetrics.defaultMetrics scaledValueForValue:100 compatibleWithTraitCollection:self.traitCollection] / 100;
    NSString *letters = @"etaoinshrdlucmfwypvbgkjqxzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,:'’!?-";
    double fonts[][2] = {{17, 0}, {17, 2}, {14, 0}, {20, 2}, {14, 2}}; // Their size and weight.
    for (size_t i = 0; i < sizeof fonts / sizeof *fonts; i++) venule_metal_load_font(_renderer, letters, (float)(fonts[i][0] * scale), (uint32_t)fonts[i][1]);
    // An app in several languages lets people choose one by its name, which is in its own letters.
    venule_metal_load_font(_renderer, PhoneLanguageNames(), (float)(14 * scale), 2);
}

// ---- While the app isn't on the screen ----
//
// It hears replies and its timers go on for as long as iOS lets the process run, but nothing is drawn: iOS allows
// no GPU work then. See framework/modules/background/background.blood.

- (BOOL)offScreen { return _suspended && UIApplication.sharedApplication.applicationState == UIApplicationStateBackground; }

- (void)leftScreen:(NSNotification *)notification {
    (void)notification;
    if (!_suspended) [self suspend:nil]; // It was about to be seen, but never became active.
    if (!_handle || !self.offScreen) return;
    NSArray<void (^)(void)> *waiting = [_waiting copy];
    [_waiting removeAllObjects];
    for (void (^tell)(void) in waiting) tell();
    [self tickHidden];
    [self goOn];
}

- (void)tickHidden { [self send:Tick mods:StepHidden a:0 b:0 text:nil]; }

- (void)wakeIn:(uint32_t)milliseconds {
    NSUInteger turn = ++_turn;
    if (!milliseconds) return;
    __weak VenuleSurface *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(milliseconds * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        VenuleSurface *surface = weakSelf;
        if (surface.turn == turn && surface.offScreen) [surface tickHidden];
    });
}

- (void)runHidden:(void (^)(void))done {
    if (UIApplication.sharedApplication.applicationState != UIApplicationStateBackground || _failed) { done(); return; }
    if (!_handle) {
        _suspended = _wasSuspended = YES;
        NSError *error = nil;
        NSData *saved = [self savedState:&error];
        // Until the phone is first unlocked after a restart its files can't be read. The app would start empty then,
        // and save that over them.
        if (!saved && !([error.domain isEqual:NSCocoaErrorDomain] && error.code == NSFileReadNoSuchFileError)) { done(); return; }
        [self openWith:saved];
        if (_failed) { done(); return; }
        [self tickHidden]; // Starts what it asks for as it opens.
    }
    [_resting addObject:[done copy]];
    [self goOn];
}

/// Keeps iOS from stopping the app until it has been quiet for a moment, or has had its time.
- (void)goOn {
    _lastHeard = CACurrentMediaTime();
    if (_unfinished != UIBackgroundTaskInvalid) return;
    _busySince = _lastHeard;
    __weak VenuleSurface *weakSelf = self;
    _unfinished = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"Venule" expirationHandler:^{ [weakSelf rest]; }];
    [self restWhenQuiet];
}

- (void)restWhenQuiet {
    CFTimeInterval now = CACurrentMediaTime();
    BOOL quiet = now - _lastHeard >= 0.5 && !_saveDue && !PhoneIsBusy(self);
    if (quiet || !self.offScreen || now - _busySince > 25) { [self rest]; return; }
    __weak VenuleSurface *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 250 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        VenuleSurface *surface = weakSelf;
        if (surface.unfinished != UIBackgroundTaskInvalid || surface.resting.count) [surface restWhenQuiet];
    });
}

- (void)rest {
    [self saveIfDue];
    dispatch_sync(saving(), ^{});
    NSArray<void (^)(void)> *resting = [_resting copy];
    [_resting removeAllObjects];
    for (void (^done)(void) in resting) done();
    UIBackgroundTaskIdentifier unfinished = _unfinished;
    _unfinished = UIBackgroundTaskInvalid;
    if (unfinished != UIBackgroundTaskInvalid) [UIApplication.sharedApplication endBackgroundTask:unfinished];
}

/// Whether the app can't be told anything yet: `layoutSubviews` first has to tell it that it is back.
- (BOOL)paused { return _suspended || _wasSuspended || !_renderer; }

/// A picker or dialog is on its way out. iOS shows nothing that is opened before it has gone, so the app hears
/// about what was picked after that.
- (BOOL)screenLeaving { return PhoneIsLeaving(self.presenter); }

/// Tells the app everything that arrived while it was paused, replies in the order they came.
- (void)deliverWaiting {
    if (self.paused) return;
    if (self.screenLeaving) {
        __weak VenuleSurface *weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ [weakSelf deliverWaiting]; });
        return;
    }
    void (^typedLate)(void) = _typedLate;
    _typedLate = nil;
    if (typedLate) typedLate();
    NSArray<void (^)(void)> *waiting = [_waiting copy];
    [_waiting removeAllObjects];
    for (void (^tell)(void) in waiting) {
        _catchingUp = tell != waiting.lastObject;
        tell();
    }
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

- (void)sendAppearance { [self sendAppearance:0]; }
- (void)sendAppearance:(uint32_t)mods {
    CGFloat percent = [UIFontMetrics.defaultMetrics scaledValueForValue:100 compatibleWithTraitCollection:self.traitCollection];
    BOOL dark = self.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
    [self send:PhoneAppearance mods:mods a:dark b:(int32_t)lround(percent) text:nil];
}

- (void)deliverReply:(uint32_t)request state:(PhoneState)state bytes:(NSData *)bytes {
    if (self.offScreen) {
        [self send:PhoneReply mods:StepHidden a:(int32_t)request b:(int32_t)state text:bytes];
        [self goOn];
        return;
    }
    // Once one waits, so do the ones after it.
    if (self.paused || self.screenLeaving || _waiting.count) {
        __weak VenuleSurface *weakSelf = self;
        [_waiting addObject:^{ [weakSelf deliverReply:request state:state bytes:bytes]; }];
        if (_waiting.count == 1) [self deliverWaiting];
        return;
    }
    [self send:PhoneReply mods:_catchingUp a:(int32_t)request b:(int32_t)state text:bytes];
}

- (void)reopenAppAfter:(void (^)(void))swap {
    NSMutableData *saved = [NSMutableData dataWithLength:_handle && !_failed ? blood_ios_snapshot(_handle, NULL, 0) : 0];
    if (saved.length) blood_ios_snapshot(_handle, saved.mutableBytes, saved.length);
    [self reopenAppWith:_failed ? [self savedState:nil] : saved after:swap];
}

- (void)reopenAppWith:(NSData *)saved after:(void (^)(void))swap {
    PhoneClose(self);
    [_waiting removeAllObjects];
    _typedLate = nil;
    [_typing place:@[] body:NSData.data];
    [_typing updateWhileHeld:NO light:_light];
    if (_handle) blood_ios_close(_handle);
    if (swap) swap();
    _failed = NO;
    _clockSynced = NO;
    [self openWith:saved];
    if (_failed) return;
    _size = CGSizeZero; // Forces the next layout to send a resize.
    [self setNeedsLayout];
    if (!self.offScreen) return;
    [self tickHidden]; // It asks again for what must go on.
    [self goOn];
}

/// The app's own code failed. What happens then is described in framework/core/crashes.blood.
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
    // Out of sight it gets one more chance. Starting it empty, or asking, can wait for its user.
    if (self.offScreen && _failures > 1) { _recoverLater = YES; return; }
    if (_failures > 2) {
        UIAlertController *alert = [UIAlertController alertControllerWithTitle:nil message:PhoneWord(@"something_wrong", @"Something went wrong.")
            preferredStyle:UIAlertControllerStyleAlert];
        __weak VenuleSurface *weakSelf = self;
        [alert addAction:[UIAlertAction actionWithTitle:PhoneWord(@"try_again", @"Try again") style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
            (void)action;
            weakSelf.failures = 0;
            [weakSelf reopenAppWith:[NSData dataWithContentsOfURL:weakSelf.snapshotURL] after:nil];
        }]];
        [self.presenter presentViewController:alert animated:YES completion:nil];
        return;
    }
    if (_failures == 2 && _fromSaved) PhoneSetAside(_snapshotURL);
    [self reopenAppWith:[self savedState:nil] after:nil];
}

- (UIViewController *)presenter {
    UIViewController *top = self.window.rootViewController;
    while (top.presentedViewController) top = top.presentedViewController;
    return top;
}

- (uint32_t)setImage:(uint32_t)image rgba:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height {
    // An app opened without a screen loads its pictures too. Only drawing them has to wait.
    if (!_renderer && (!self.offScreen || ![self createRenderer:UIScreen.mainScreen.bounds.size scale:UIScreen.mainScreen.scale])) return 0;
    if (rgba) return ui_metal_upload_image(_renderer, image, rgba.bytes, rgba.length, width, height);
    ui_metal_release_image(_renderer, image);
    return 0;
}

/// Things are drawn where they will be when the frame is seen, not where they are when this happens to run.
- (void)tick:(CADisplayLink *)link {
    // One frame too many, such as one drawn between two ticks, makes all that follow wait behind it and be seen late.
    // Leaving out a tick catches up. That is only done as a finger comes down, when it matters and nobody sees it.
    if (_mayCatchUp && _mayCatchUp-- && ((VenuleLayer *)self.layer).waited > 0.001) {
        _mayCatchUp = 0;
        return;
    }
    _drawnFor = link.targetTimestamp;
    if (_follows) [self followKeyboard];
#if VENULE_BENCH
    CFTimeInterval begun = CACurrentMediaTime();
#endif
    [self send:_retry ? Resize : Tick mods:0 a:fixed(_size.width) b:fixed(_size.height) text:nil time:_drawnFor];
#if VENULE_BENCH
    if (!venuleBenchPlays()) return;
    VenuleBenchFrame *frame = &venuleBenchFrames[venuleBenchFrameCount++];
    frame->tick = link.timestamp;
    frame->begun = begun;
    frame->done = CACurrentMediaTime();
#endif
}

- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text {
    // While ticks come anyway, one of them draws what a reply changes.
    if (kind == PhoneReply && !_link.paused && !(mods & StepHidden)) mods |= StepLater;
    return [self send:kind mods:mods a:a b:b text:text time:MAX(CACurrentMediaTime(), _drawnFor)];
}

- (BOOL)send:(uint32_t)kind mods:(uint32_t)mods a:(int32_t)a b:(int32_t)b text:(NSData *)text time:(CFTimeInterval)time {
    BOOL drawn = !(mods & StepHidden);
    if (_failed || !_handle || _inFlight || !NSThread.isMainThread || (drawn && (_suspended || !_renderer))) return NO;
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
    uint64_t nowNs = (uint64_t)(time * 1e9);
    bool reduceMotion = UIAccessibilityIsReduceMotionEnabled();
    int64_t wallMs = (int64_t)llround(NSDate.date.timeIntervalSince1970 * 1000.0);
    uint64_t clockNs = (uint64_t)(CACurrentMediaTime() * 1e9); // `time` can be a touch's, from before the app was busy.
    int64_t offsetMs = wallMs - (int64_t)(clockNs / 1000000uLL);
    if (!_clockSynced || llabs(offsetMs - _clockOffsetMs) > 500) {
        blood_ios_event(handle, PhoneClock, 0, (int32_t)(uint32_t)wallMs,
                        (int32_t)(uint32_t)((uint64_t)wallMs >> 32), clockNs, reduceMotion, NULL, 0);
        _clockSynced = YES;
        _clockOffsetMs = offsetMs;
    }
    // The clock runs the app's code as well, and another call would clear what went wrong in it.
    uint32_t requests = blood_last_trap_code() ? 0 : blood_ios_event(handle, kind, mods, a, b, nowNs, reduceMotion, text.bytes, text.length);
    if ([active objectForKey:key] == self) [active removeObjectForKey:key];
    _inFlight = NO;
    if (blood_last_trap_code()) { [self fail]; return NO; }
    if (kind == Resize || self.offScreen) _fromSaved = NO; // Out of sight, opening and hearing something is all there is.
    if (!drawn) {
        if (requests & Snapshot) [self saveSoon];
        [self wakeIn:requests >> 8];
        return YES;
    }
    if (mods & StepLater) { _link.paused = NO; return YES; }
    if (kind == PhoneReply && mods) return YES; // Another follows, and its answer counts.
    _link.paused = !_retry && !_follows && !(requests & WantsFrame);
    [self dropSpareImagesSoon];
    if (requests & Snapshot) [self saveSoon];
    _handlesBack = (requests & HandlesBack) != 0;
    _turned = (requests & Turned) != 0;
    if (_light != ((requests & Light) != 0)) {
        _light = !_light;
        [self lightGlass];
        [self.window.rootViewController setNeedsStatusBarAppearanceUpdate];
    }
    [_typing updateWhileHeld:_finger != nil light:_light];
    return YES;
}

/// Three images as large as the screen are most of the memory an app has here, and only something that moves needs them
/// all. So once it has been still for a moment, those that aren't on the screen go. The next frame gets new ones.
- (void)dropSpareImagesSoon {
    _lastDrawn = CACurrentMediaTime();
    if (_dropDue || !_link.paused) return;
    _dropDue = YES;
    __weak VenuleSurface *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [weakSelf dropSpareImages]; });
}

- (void)dropSpareImages {
    _dropDue = NO;
    if (!_link.paused || !_renderer) return; // It starts over when the app is still again.
    if (CACurrentMediaTime() - _lastDrawn < 0.9) { [self dropSpareImagesSoon]; return; }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    for (CALayer *each in _overlayView ? @[self.layer, _overlayView.layer] : @[self.layer]) {
        CAMetalLayer *layer = (CAMetalLayer *)each;
        CGSize size = layer.drawableSize;
        layer.drawableSize = CGSizeMake(1, 1); // Another size makes a layer let go of its images. What is seen stays.
        layer.drawableSize = size;
    }
    [CATransaction commit];
}

/// Where files are written, one after the other. The thread that draws only waits for it when the app may end next.
static dispatch_queue_t saving(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ queue = dispatch_queue_create("venule.saving", DISPATCH_QUEUE_SERIAL); });
    return queue;
}

/// An app that follows a sensor or a sound changes many times in a second, and putting all it remembers in one piece
/// takes a while when that is much. So it is saved at most once a second, or in one fiftieth of the time, and not while
/// something moves, which would stand still then. After five seconds it is saved all the same.
- (void)saveSoon {
    if (_saveDue) return;
    _saveDue = CACurrentMediaTime();
    [self saveIn:MAX(0.25, _lastSave + MAX(1, _saveCost * 50) - _saveDue)];
}

- (void)saveIn:(CFTimeInterval)wait {
    __weak VenuleSurface *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        VenuleSurface *surface = weakSelf;
        if (surface) [surface saveWhenStill];
    });
}

- (void)saveWhenStill {
    if (!_saveDue) return;
    BOOL still = _link.paused && !_finger && CACurrentMediaTime() - _lastDrawn > 0.1;
    if (!still && !_suspended && CACurrentMediaTime() - _saveDue < 5) [self saveIn:0.25];
    else [self saveIfDue];
}

- (void)saveIfDue {
    if (!_saveDue) return;
    _saveDue = 0;
    if (_handle && !_failed) [self saveState];
}

- (void)saveState {
    CFTimeInterval start = CACurrentMediaTime();
    // It is about as much as the last time. Only when there isn't room for it, it has to be done again.
    NSMutableData *data = [NSMutableData dataWithLength:_savedLength + _savedLength / 8 + 4096];
    uint64_t length = blood_ios_snapshot(_handle, data.mutableBytes, data.length);
    if (length > data.length && !blood_last_trap_code()) {
        data = [NSMutableData dataWithLength:length];
        length = blood_ios_snapshot(_handle, data.mutableBytes, data.length);
    }
    // The app's `save` can fail as well. That isn't the same as having nothing to save.
    if (blood_last_trap_code()) { [self fail]; return; }
    data.length = _savedLength = length;
    _lastSave = CACurrentMediaTime();
    _saveCost = _lastSave - start;
#if VENULE_BENCH
    fprintf(stderr, "PLAY saved %lu bytes at %.0f in %.1f ms\n", (unsigned long)length, start * 1e3, _saveCost * 1e3);
#endif
    NSURL *url = _snapshotURL;
    dispatch_async(saving(), ^{
        NSError *error = nil;
        if (!data.length) [NSFileManager.defaultManager removeItemAtURL:url error:nil];
        else if (![data writeToURL:url options:NSDataWritingAtomic error:&error]) NSLog(@"Cannot save app state: %@", error);
    });
}

/// What was saved, with everything that is still being written.
- (NSData *)savedState:(NSError **)error {
    dispatch_sync(saving(), ^{});
    return [NSData dataWithContentsOfURL:_snapshotURL options:0 error:error];
}

- (void)point:(uint32_t)kind at:(CGPoint)p {
    [self send:kind mods:0 a:fixed(p.x) b:fixed(p.y) text:nil];
}
- (void)hover:(UIHoverGestureRecognizer *)recognizer {
    if (!_finger) [self point:Move at:recognizer.state == UIGestureRecognizerStateEnded ? CGPointMake(-1, -1) : [recognizer locationInView:self]];
}
// framework/core/touch.blood decides what fingers mean, so they are reported as they are.
- (void)touch:(uint32_t)phase { [self touch:phase by:_finger]; }
- (void)touch:(uint32_t)phase by:(UITouch *)finger {
    [self touch:phase at:[finger locationInView:self] time:finger.timestamp];
}
/// The next tick draws what it changes. Drawing here as well made two frames for one refresh, so that the finger
/// was followed in every other one only.
- (void)touch:(uint32_t)phase at:(CGPoint)p time:(CFTimeInterval)time {
    if ((phase & 3) == TouchDown) _mayCatchUp = 2;
    [self send:PhoneTouch mods:phase | StepLater a:fixed(p.x) b:fixed(p.y) text:nil time:time];
}
/// The edge where screens come from is the other one in languages written from right to left.
- (BOOL)goesBackFrom:(CGPoint)p { return _handlesBack && (_turned ? p.x > self.bounds.size.width - 24 : p.x < 24); }
- (void)touchesBegan:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    (void)event;
    for (UITouch *touch in touches) {
        if (!_finger) {
            _finger = touch;
            [_typing finish];
            [self touch:[self goesBackFrom:[_finger locationInView:self]] ? TouchDown | TouchEdge : TouchDown];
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

// ---- VoiceOver, and other tools that look at the screen ----

- (BOOL)ask:(uint32_t)what of:(uint64_t)element {
    return [self send:PhoneAssist mods:what a:(int32_t)(uint32_t)element b:(int32_t)(uint32_t)(element >> 32) text:nil];
}

- (NSArray *)accessibilityElements {
    _watched = YES;
    // Blood answers at once, with `placeElements`. In the middle of an event, or paused, the last answer has to do.
    if (_stale) [self ask:AskElements of:0];
    return _spoken;
}

/// Animations draw constantly, so what changed is only looked at ten times a second, and only if anyone cares.
- (void)elementsChanged {
    _stale = YES;
    if (!_watched || _lookPosted) return;
    _lookPosted = YES;
    __weak VenuleSurface *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ [weakSelf lookAgain]; });
}

- (void)lookAgain {
    _lookPosted = NO;
    if (!UIAccessibilityIsVoiceOverRunning() && !UIAccessibilityIsSwitchControlRunning()) {
        _watched = NO; // Until something looks again.
        UIAccessibilityPostNotification(UIAccessibilityLayoutChangedNotification, nil);
        return;
    }
    uint64_t screen = _screen, field = _spokenField;
    if (_stale && ![self ask:AskElements of:0]) return;
    id next = nil;
    if (_screen != screen && screen) {
        if (_left.count > 64) [_left removeAllObjects];
        _left[@(screen)] = @(_focus);
        // On a tab bar, for one, the element is still there, and its user stays on it.
        if (!_elements[@(_focus)]) next = [self spokenFor:_left[@(_screen)].unsignedLongLongValue] ?: [self spokenFor:_start];
        if (next) { UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, next); return; }
    }
    if (_spokenField != field) next = [self spokenFor:_spokenField ?: field]; // Typing starts and ends in another view.
    UIAccessibilityPostNotification(UIAccessibilityLayoutChangedNotification, next);
}

- (id)spokenFor:(uint64_t)element {
    if (element && element == _typing.field && _typing.view) return _typing.view;
    VenuleElement *found = _elements[@(element)];
    return [_spoken containsObject:found] ? found : nil;
}

- (void)placeElements:(NSData *)body {
    Reader in = { body.bytes, (const uint8_t *)body.bytes + body.length };
    uint32_t count = readU32(&in);
    _screen = readU64(&in);
    _start = readU64(&in);
    NSMutableDictionary<NSNumber *, VenuleElement *> *next = [NSMutableDictionary dictionary];
    NSMutableArray *spoken = [NSMutableArray array];
    UIView *field = _typing.view;
    _spokenField = field ? _typing.field : 0;
    for (uint32_t i = 0; i < count && in.at < in.end; i++) {
        uint64_t node = readU64(&in);
        VenuleElement *e = _elements[@(node)] ?: [[VenuleElement alloc] initWithAccessibilityContainer:self];
        e.node = node;
        e.list = readU64(&in);
        CGFloat x = readFloat(&in), y = readFloat(&in), w = readFloat(&in), h = readFloat(&in);
        e.role = readU32(&in);
        uint32_t bits = readU32(&in), position = readU32(&in), of = readU32(&in);
        NSString *label = readText(&in), *value = readText(&in), *hint = readText(&in);
        uint32_t names = readU32(&in);
        NSMutableArray<NSString *> *actions = [NSMutableArray array];
        for (uint32_t k = 0; k < names && in.at < in.end; k++) [actions addObject:readText(&in)];
        e.bits = bits;
        e.actions = actions;
        // Pages are turned by swiping up or down on the last points of them, which is where dots usually are.
        if (e.role == RolePages) { y += MAX(0, h - 32); h = MIN(h, 32); }
        NSMutableArray<NSString *> *values = [NSMutableArray array];
        if (value.length) [values addObject:value];
        if (bits & CanBeOn) [values addObject:e.role == RoleSwitch ? (bits & IsOn ? @"1" : @"0") : (bits & IsOn ? PhoneWord(@"on", @"on") : PhoneWord(@"off", @"off"))];
        if (@available(iOS 18.0, *)) {
            e.accessibilityExpandedStatus = !(bits & CanOpen) ? UIAccessibilityExpandedStatusUnsupported
                : bits & IsOpen ? UIAccessibilityExpandedStatusExpanded : UIAccessibilityExpandedStatusCollapsed;
        } else if (bits & CanOpen) [values addObject:bits & IsOpen ? PhoneWord(@"expanded", @"expanded") : PhoneWord(@"collapsed", @"collapsed")];
        if (e.role == RoleTab) [values addObject:PhoneWord(@"tab", @"tab")];
        if (of) [values addObject:placeWords(position, of)];
        e.accessibilityLabel = label.length || e.role != RolePages ? label : PhoneWord(@"page", @"Page");
        e.accessibilityValue = values.count ? [values componentsJoinedByString:@", "] : nil;
        e.accessibilityHint = hint.length ? hint : nil;
        e.accessibilityTraits = traitsFor(e.role, bits);
        e.accessibilityFrameInContainerSpace = CGRectMake(x, y, w, h);
        next[@(node)] = e;
        if (e.role != RoleList && e.role != RoleSheet) [spoken addObject:field && node == _typing.field ? field : e]; // The system's own field knows more.
    }
    // Web pages and videos sit on the surface as views and speak for themselves.
    for (UIView *view in self.subviews) if (view != field.superview && !view.hidden) [spoken addObject:view];
    _elements = next;
    _spoken = spoken;
    _stale = NO;
}

/// VoiceOver goes on past the end of what can be seen, so the list has to follow it.
- (void)focused:(uint64_t)element {
    _focus = element;
    [self ask:AskReveal of:element];
}

/// The names of the vertical directions say where the list goes, and those of the others where the fingers do.
- (BOOL)scroll:(UIAccessibilityScrollDirection)direction from:(uint64_t)list {
    UIAccessibilityScrollDirection on = _turned ? UIAccessibilityScrollDirectionRight : UIAccessibilityScrollDirectionLeft;
    BOOL forward = direction == UIAccessibilityScrollDirectionDown || direction == on || direction == UIAccessibilityScrollDirectionNext;
    BOOL sideways = direction == UIAccessibilityScrollDirectionLeft || direction == UIAccessibilityScrollDirectionRight;
    BOOL either = direction == UIAccessibilityScrollDirectionNext || direction == UIAccessibilityScrollDirectionPrevious;
    for (VenuleElement *e = _elements[@(list)]; e; e = e.list ? _elements[@(e.list)] : nil) {
        if ((!either && sideways != ((e.bits & Sideways) != 0)) || !(e.bits & (forward ? CanGoForward : CanGoBack))) continue;
        if (![self ask:forward ? AskForward : AskBack of:e.node]) return NO;
        [self ask:AskElements of:0];
        UIAccessibilityPostNotification(UIAccessibilityPageScrolledNotification, _elements[@(e.node)].accessibilityValue);
        return YES;
    }
    return NO;
}

- (BOOL)accessibilityPerformEscape { return _handlesBack && [self send:PhoneBack mods:0 a:0 b:0 text:nil]; }

/// A finger that started on the field being typed in, but moves what is around it.
- (void)dragged:(UIGestureRecognizerState)state at:(CGPoint)p {
    if (_finger) return;
    uint32_t phase = state == UIGestureRecognizerStateBegan ? TouchDown : state == UIGestureRecognizerStateChanged ? TouchMove
        : state == UIGestureRecognizerStateEnded ? TouchUp : TouchCancel;
    if (phase == TouchDown && [self goesBackFrom:p]) phase |= TouchEdge;
    [self touch:phase at:p time:CACurrentMediaTime()];
}
- (void)typed:(NSString *)text caretFrom:(CGFloat)top to:(CGFloat)bottom height:(CGFloat)height {
    __weak VenuleSurface *weakSelf = self;
    void (^again)(void) = ^{ [weakSelf typed:text caretFrom:top to:bottom height:height]; };
    if (self.paused) { _typedLate = again; return; } // Such as a password filled in behind the Face ID prompt.
    if ([self send:PhoneEdit mods:(uint32_t)fixed(height) a:fixed(top) b:fixed(bottom) text:[text dataUsingEncoding:NSUTF8StringEncoding]] || _failed) return;
    dispatch_async(dispatch_get_main_queue(), again); // The app is in the middle of an event. Tell it after that.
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

__attribute__((constructor)) static void registerElements(void) {
    PhoneRegister(@"accessible.elements", ^(PhoneCall *call) { [(VenuleSurface *)call.canvas placeElements:call.body]; });
}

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
    // Where nothing covers the app. UIKit works that out, the keyboard included.
    UIView *clear = [[UIView alloc] init];
    clear.hidden = YES;
    clear.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:clear];
    surface.clear = clear;
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [surface.topAnchor constraintEqualToAnchor:self.view.topAnchor],
        [surface.leftAnchor constraintEqualToAnchor:self.view.leftAnchor],
        [surface.rightAnchor constraintEqualToAnchor:self.view.rightAnchor],
        [surface.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
        [clear.topAnchor constraintEqualToAnchor:safe.topAnchor],
        [clear.leftAnchor constraintEqualToAnchor:safe.leftAnchor],
        [clear.rightAnchor constraintEqualToAnchor:safe.rightAnchor],
        [clear.bottomAnchor constraintEqualToAnchor:self.view.keyboardLayoutGuide.topAnchor]
    ]];
}
/// The app draws on the whole screen, and is told how far its content stays from the edges, as on Android.
- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    [_surface clearMoved];
}
- (void)reopenAppAfter:(void (^)(void))swap { [_surface reopenAppAfter:swap]; }
- (void)runHidden:(void (^)(void))done {
    [self loadViewIfNeeded];
    [_surface runHidden:done];
}
- (UIStatusBarStyle)preferredStatusBarStyle {
    return _surface.light ? UIStatusBarStyleDarkContent : UIStatusBarStyleLightContent;
}
@end
