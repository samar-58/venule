// The app's own code runs on the Mac, and this phone does everything else: it sends what happens, draws the frames that
// come back, and does what the app asks a phone for. iOS doesn't load code that wasn't in the app when it was installed,
// so this is how a real iPhone changes when a file is saved. Linked instead of the app's code. See tools/live.
//
// The phone listens and the Mac comes to it, with the token the phone was started with. Main thread only, as the app is.
#import <Foundation/Foundation.h>
#import <arpa/inet.h>
#import "ui_abi.h"
#import "VenuleLive.h"

void venule_request(uint64_t, uint32_t, const uint8_t *, size_t, const uint8_t *, size_t, const uint8_t *, size_t);
#if TARGET_OS_IOS
#import "VenuleViewController.h"
/// Opens the app again from what it remembers, and calls `swap` in between.
static void venuleLiveReopen(void (^swap)(void)) {
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:UIWindowScene.class]) continue;
        VenuleViewController *app = (VenuleViewController *)((UIWindowScene *)scene).windows.firstObject.rootViewController;
        if ([app isKindOfClass:VenuleViewController.class]) [app reopenAppAfter:swap];
    }
}
#else
void venuleLiveReopen(void (^swap)(void)); // In tools/live/pretend_phone.m.
#endif

static int listener = -1, mac = -1;
static LiveMessage in;
static int32_t trapCode;
static char trapMessage[512];
static dispatch_source_t idle;
static bool waiting; // For an answer.

/// With VENULE_LIVE_TIMES set, says how long the phone waited for the Mac, without what it did itself meanwhile.
static void count(uint64_t waited) {
    static int says = -1;
    static float times[240];
    static int at;
    if (says < 0) says = getenv("VENULE_LIVE_TIMES") != NULL;
    if (!says) return;
    times[at++] = waited / 1e6f;
    if (at < 240) return;
    at = 0;
    qsort_b(times, 240, sizeof *times, ^(const void *a, const void *b) { float x = *(float *)a, y = *(float *)b; return x < y ? -1 : x > y; });
    fprintf(stderr, "LIVE waited %.2f ms median, %.2f p95, %.2f at most\n", times[120], times[228], times[239]);
}

static void lost(const char *why) {
    if (idle) { dispatch_source_cancel(idle); idle = nil; } // Which closes the socket.
    else if (mac >= 0) close(mac);
    mac = -1;
    trapCode = 1;
    strlcpy(trapMessage, why, sizeof trapMessage);
}

static uint64_t ask(uint32_t type, struct iovec *parts, int length);

/// Does what a message says. False when it was the answer.
static bool handle(void) {
    uint8_t *at = in.bytes, *end = in.bytes + in.head.length;
    if (in.head.type == LivePresent && in.head.length >= sizeof(LiveFrame)) {
        LiveFrame *f = (LiveFrame *)at;
        static const size_t sizes[9] = { sizeof(QuadInst), sizeof(TriInst), sizeof(IconRun), sizeof(TextRun), sizeof(StrokeInst),
            sizeof(ImageInst), sizeof(ClipRect), 1, 0 };
        uint8_t *parts[8];
        at += sizeof *f;
        for (int i = 0; i < 8; i++) {
            size_t length = f->counts[i] * sizes[i];
            if (length > (size_t)(end - at)) return true;
            parts[i] = at;
            at += length;
        }
        blood_ui_present_frame(f->handle, (void *)parts[0], f->counts[0], (void *)parts[1], f->counts[1], (void *)parts[2], f->counts[2],
            (void *)parts[3], f->counts[3], parts[7], f->counts[7], (void *)parts[4], f->counts[4], (void *)parts[5], f->counts[5],
            (void *)parts[6], f->counts[6], f->flags, f->sidebar);
    } else if (in.head.type == LiveRequest && in.head.length >= sizeof(LiveAsk)) {
        LiveAsk *ask = (LiveAsk *)at;
        at += sizeof *ask;
        if ((uint64_t)ask->service + ask->args + ask->body > (uint64_t)(end - at)) return true;
        venule_request(ask->handle, ask->request, at, ask->service, at + ask->service, ask->args, at + ask->service + ask->args, ask->body);
    } else if (in.head.type == LiveElements && in.head.length >= 8) {
        blood_ui_a11y_update(*(uint64_t *)at, NULL, 0, NULL, 0, NULL, 0, 0, 0); // The host only wants to know that they changed.
    } else if (in.head.type == LiveReload) {
        dispatch_async(dispatch_get_main_queue(), ^{
            venuleLiveReopen(^{
                ask(LiveSwap, NULL, 0);
            });
        });
    } else if (in.head.type == LiveReturn && in.head.length >= sizeof(LiveAnswer)) return false;
    return true;
}

/// Asks the Mac, and does all it says until it has answered. What came with the answer is in `in`.
static uint64_t ask(uint32_t type, struct iovec *parts, int length) {
    if (mac < 0 || waiting) return 0;
    trapCode = 0;
    waiting = true;
    uint64_t begun = clock_gettime_nsec_np(CLOCK_UPTIME_RAW), own = 0;
    bool ok = liveSend(mac, type, parts, length), more = true;
    while (ok && more) if ((ok = liveReceive(mac, &in))) {
        uint64_t since = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        more = handle();
        own += clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - since;
    }
    waiting = false;
    if (type == LiveEvent) count(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - begun - own);
    if (!ok) { lost("The Mac went away. Is venule dev still running?"); return 0; }
    LiveAnswer *answer = (LiveAnswer *)in.bytes;
    trapCode = answer->trap;
    if (trapCode) snprintf(trapMessage, sizeof trapMessage, "%.*s", (int)MIN(answer->length, in.head.length - sizeof *answer), (char *)(answer + 1));
    return answer->value;
}

/// Hears of new code while nothing else goes on.
static void listenWhileIdle(void) {
    int fd = mac;
    idle = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)fd, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(idle, ^{
        struct pollfd now = { .fd = fd, .events = POLLIN };
        if (waiting || fd != mac || poll(&now, 1, 0) <= 0) return; // An answer that has been read since.
        if (!liveReceive(mac, &in)) { lost("The Mac went away. Is venule dev still running?"); return; }
        handle();
    });
    dispatch_source_set_cancel_handler(idle, ^{ close(fd); });
    dispatch_resume(idle);
}

__attribute__((constructor)) static void startLive(void) {
    listener = socket(AF_INET6, SOCK_STREAM, 0);
    int on = 1, off = 0;
    setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
    setsockopt(listener, IPPROTO_IPV6, IPV6_V6ONLY, &off, sizeof off);
    struct sockaddr_in6 at = { .sin6_len = sizeof at, .sin6_family = AF_INET6, .sin6_port = htons(LIVE_PORT), .sin6_addr = in6addr_any };
    if (bind(listener, (struct sockaddr *)&at, sizeof at) || listen(listener, 4)) NSLog(@"Venule live: can't listen: %s", strerror(errno));
}

/// Waits for the Mac. Anybody on the network could knock, so only who knows the token is let in.
static bool letIn(void) {
    const char *token = getenv("VENULE_LIVE_TOKEN");
    if (!token || strlen(token) != LIVE_TOKEN) { lost("Start this app with venule dev."); return false; }
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:10];
    while (mac < 0) {
        int left = (int)(until.timeIntervalSinceNow * 1000);
        struct pollfd knock = { .fd = listener, .events = POLLIN };
        if (left <= 0 || poll(&knock, 1, left) <= 0) { lost("No Mac came. Is venule dev still running?"); return false; }
        int fd = accept(listener, NULL, NULL);
        if (fd < 0) continue;
        liveTune(fd, 5);
        uint8_t said[LIVE_TOKEN], wrong = 0;
        if (!liveReadAll(fd, said, sizeof said)) { close(fd); continue; }
        for (int i = 0; i < LIVE_TOKEN; i++) wrong |= said[i] ^ (uint8_t)token[i];
        if (wrong) { close(fd); continue; }
        mac = fd;
        listenWhileIdle();
    }
    return true;
}

uint64_t blood_ios_open(const uint8_t *saved, size_t length) {
    if (mac < 0 && !letIn()) return 0;
    return ask(LiveOpen, &(struct iovec){ (void *)saved, length }, 1);
}
bool blood_ios_close(uint64_t handle) { return ask(LiveClose, &(struct iovec){ &handle, sizeof handle }, 1) != 0; }
uint32_t blood_ios_event(uint64_t handle, uint32_t kind, uint32_t mods, int32_t a, int32_t b, uint64_t now, bool calm, const uint8_t *text, size_t length) {
    LiveStep step = { handle, now, kind, mods, a, b, calm, (uint32_t)length };
    return (uint32_t)ask(LiveEvent, (struct iovec[]){ { &step, sizeof step }, { (void *)text, length } }, 2);
}
uint64_t blood_ios_snapshot(uint64_t handle, uint8_t *out, size_t capacity) {
    uint64_t length = ask(LiveSnapshot, &(struct iovec){ &handle, sizeof handle }, 1);
    if (length && length <= capacity && in.head.length >= sizeof(LiveAnswer) + length) memcpy(out, in.bytes + sizeof(LiveAnswer), length);
    return length;
}
int32_t blood_last_trap_code(void) { return trapCode; }
const char *blood_last_trap_msg(void) { return trapMessage; }
