// A phone without a phone, for tests and measuring: opens an app, plays a finger on it, and says how long each event took.
// With `remote` it links ios/VenuleLive.m and so waits for `brain`; with `here`, it runs the library itself, for comparison.
//
// usage: pretend_phone remote|here <library, for here> <fonts> <where pictures go> <frames of dragging> [<state>]
#import <Foundation/Foundation.h>
#import <dlfcn.h>
#import "ui_abi.h"

extern uint64_t blood_ios_open(const uint8_t *, size_t);
extern bool blood_ios_close(uint64_t);
extern uint32_t blood_ios_event(uint64_t, uint32_t, uint32_t, int32_t, int32_t, uint64_t, bool, const uint8_t *, size_t);
extern uint64_t blood_ios_snapshot(uint64_t, uint8_t *, size_t);
extern int32_t blood_last_trap_code(void);
extern const char *blood_last_trap_msg(void);
#ifdef HERE
extern void hereLoad(const char *);
#endif

enum { Tick = 1, Resize, PhoneReply = 100, PhoneTouch = 104, PhoneAppearance = 105, PhoneClock = 107, PhoneEdges = 111, Later = 1 << 29 };
enum { Width = 430, Height = 932 };
static UiMetal *screen;
static uint64_t frames, bytes, app, drawing;
static uint64_t clockNow = 1000000000uLL; // Pretended, so that two runs draw the same.
static NSMutableArray<void (^)(void)> *replies;
static void (^reopen)(void);

static uint64_t now(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW); }

__attribute__((used, visibility("default")))
uint64_t blood_ui_present_frame(uint64_t h, const QuadInst *q, uint64_t nq, const TriInst *tri, uint64_t nt, const IconRun *icons, uint64_t ni,
    const TextRun *runs, uint64_t nr, const uint8_t *text, uint64_t nb, const StrokeInst *lines, uint64_t nl, const ImageInst *images, uint64_t nm,
    const ClipRect *clips, uint64_t nc, uint64_t flags, uint64_t sidebar) {
    (void)h; (void)flags; (void)sidebar;
    frames++;
    bytes += nq * sizeof *q + nt * sizeof *tri + ni * sizeof *icons + nr * sizeof *runs + nb + nl * sizeof *lines + nm * sizeof *images + nc * sizeof *clips;
    uint64_t begun = now();
    uint64_t us = ui_metal_render_frame(screen, q, (uint32_t)nq, tri, (uint32_t)nt, icons, (uint32_t)ni, runs, (uint32_t)nr, text, nb,
        lines, (uint32_t)nl, images, (uint32_t)nm, clips, (uint32_t)nc, 0, UI_METAL_FRAME_NO_GLYPH_BUDGET);
    drawing += now() - begun;
    return us;
}
__attribute__((used, visibility("default")))
float blood_ui_measure_text(uint64_t h, const uint8_t *p, uint64_t n, float size, uint64_t weight, const uint8_t *family, uint64_t length) {
    (void)h;
    return ui_metal_measure_text(screen, p, n, size, (uint32_t)weight, family, length);
}
__attribute__((used, visibility("default")))
uint64_t blood_ui_font_metrics(uint64_t h, float size, uint64_t face, float *out, uint64_t room) {
    (void)h;
    return room >= 4 && ui_metal_font_metrics(screen, size, (uint32_t)face, out) ? 4 : 0;
}
__attribute__((used, visibility("default")))
uint64_t blood_ui_a11y_update(uint64_t h, const UiA11yNode *a, uint64_t b, const uint64_t *c, uint64_t d, const uint8_t *e, uint64_t f, uint64_t g, uint64_t i) {
    (void)h; (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; (void)g; (void)i;
    return 1;
}
__attribute__((used, visibility("default")))
void venule_request(uint64_t h, uint32_t request, const uint8_t *service, size_t length, const uint8_t *args, size_t an, const uint8_t *body, size_t bn) {
    (void)args; (void)an; (void)body; (void)bn;
    NSString *name = [[NSString alloc] initWithBytes:service length:length encoding:NSUTF8StringEncoding];
    fprintf(stderr, "asked for %s\n", name.UTF8String);
    if (!request) return;
    // Everything fails here, which an app has to cope with anyway: no values but the reason.
    NSString *why = @"not on this phone";
    uint32_t head[2] = { 1, (uint32_t)why.length };
    NSMutableData *reply = [NSMutableData dataWithBytes:head length:sizeof head];
    [reply appendData:[why dataUsingEncoding:NSUTF8StringEncoding]];
    [replies addObject:^{ blood_ios_event(h, PhoneReply, Later, (int32_t)request, 0, clockNow, false, reply.bytes, reply.length); }];
}
void venuleLiveReopen(void (^swap)(void)) {
    reopen = ^{
        NSMutableData *saved = [NSMutableData dataWithLength:blood_ios_snapshot(app, NULL, 0)];
        if (saved.length) blood_ios_snapshot(app, saved.mutableBytes, saved.length);
        fprintf(stderr, "new code, with %lu bytes of state\n", (unsigned long)saved.length);
        blood_ios_close(app);
        swap();
        app = blood_ios_open(saved.bytes, saved.length);
    };
    reopen();
}

static void check(const char *what) {
    if (!blood_last_trap_code()) return;
    fprintf(stderr, "%s failed: %s\n", what, blood_last_trap_msg());
    exit(1);
}

static void begin(void) {
    blood_ios_event(app, PhoneClock, 0, (int32_t)(uint32_t)1798500000000, (int32_t)(1798500000000 >> 32), clockNow, false, NULL, 0);
    blood_ios_event(app, PhoneAppearance, 1 << 30, 1, 100, clockNow, false, NULL, 0);
    blood_ios_event(app, PhoneEdges, Later, 59 << 16, 34 << 16, clockNow, false, NULL, 0);
    blood_ios_event(app, Resize, 0, Width * 16, Height * 16, clockNow, false, NULL, 0);
    check("opening");
}

static int byTime(const void *a, const void *b) { double x = *(double *)a, y = *(double *)b; return x < y ? -1 : x > y; }

static void play(const char *name, int count, bool drag) {
    double *times = calloc((size_t)count, sizeof(double));
    uint64_t before = frames, sent = bytes, drew = drawing;
    for (int i = 0; i < count; i++) @autoreleasepool {
        NSArray *due = [replies copy];
        [replies removeAllObjects];
        for (void (^reply)(void) in due) reply();
        clockNow += 16666667;
        uint64_t begun = now(), drawn = drawing;
        if (drag) blood_ios_event(app, PhoneTouch, i == 0 ? 0 : i == count - 1 ? 2 : 1, (int32_t)((330 - 200.0 * i / count) * 16), 420 * 16, clockNow, false, NULL, 0);
        blood_ios_event(app, Tick, 0, Width * 16, Height * 16, clockNow, false, NULL, 0);
        times[i] = (now() - begun - (drawing - drawn)) / 1e6; // Without drawing, which is the phone's and not this Mac's.
        check(name);
    }
    qsort(times, (size_t)count, sizeof(double), byTime);
    uint64_t made = frames - before;
    printf("%-8s %4d refreshes, %4llu frames of %5.1f KB: %5.2f ms median, %5.2f p95, %5.2f at most, and %.2f ms to draw\n", name, count, made,
        made ? (bytes - sent) / 1024.0 / made : 0, times[count / 2], times[count * 95 / 100], times[count - 1], made ? (drawing - drew) / 1e6 / made : 0);
    free(times);
}

int main(int count, char **words) {
    @autoreleasepool {
        if (count < 6) return 64;
        replies = [NSMutableArray array];
        screen = ui_metal_create(NULL, Width, Height, 3, true);
        for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:@(words[3]) error:nil]) {
            const char *path = [@(words[3]) stringByAppendingPathComponent:name].UTF8String;
            if (name.intValue > 0) ui_metal_register_face(screen, (uint32_t)name.intValue, (const uint8_t *)path, strlen(path), 0);
        }
#ifdef HERE
        hereLoad(words[2]);
#endif
        NSData *saved = count > 6 ? [NSData dataWithContentsOfFile:@(words[6])] : nil;
        app = blood_ios_open(saved.bytes, saved.length);
        check("starting");
        begin();
        int most = atoi(words[5]);
        play("still", most, false);
        play("drag", most, true);
        play("after", most, false);
        char path[1024];
        snprintf(path, sizeof path, "%s-before.png", words[4]);
        ui_metal_save_png(screen, path);
        if (getenv("WAIT_FOR_CODE")) {
            fprintf(stderr, "waiting for new code\n");
            NSDate *until = [NSDate dateWithTimeIntervalSinceNow:atof(getenv("WAIT_FOR_CODE"))];
            while (!reopen && until.timeIntervalSinceNow > 0) [NSRunLoop.mainRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
            if (!reopen) { fprintf(stderr, "none came\n"); return 1; }
            begin();
            play("reopened", most, false);
            snprintf(path, sizeof path, "%s-after.png", words[4]);
            ui_metal_save_png(screen, path);
        }
        blood_ios_close(app);
    }
    return 0;
}
