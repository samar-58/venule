// Runs an app's own code on the Mac for a phone that has the rest: see ios/VenuleLive.m. One of these for each phone.
//
// usage: VENULE_LIVE_TOKEN=<32 characters> brain <phone's address> <folder> [<folder with the app's fonts>]
//
// <folder>/current names the library to run, as for the simulator: `venule dev` replaces it after each build.
#import <Foundation/Foundation.h>
#import <arpa/inet.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <netdb.h>
#import "ui_abi.h"
#import "VenuleLive.h"

static int phone = -1;
static UiMetal *letters; // Only measures text. The Mac has the iPhone's typeface, and reads the app's own from its files.
static NSString *folder;

static struct {
    uint64_t (*open)(const uint8_t *, size_t);
    bool (*close)(uint64_t);
    uint32_t (*event)(uint64_t, uint32_t, uint32_t, int32_t, int32_t, uint64_t, bool, const uint8_t *, size_t);
    uint64_t (*snapshot)(uint64_t, uint8_t *, size_t);
    int32_t (*trapCode)(void);
    const char *(*trapMessage)(void);
} app;

static void quit(const char *why) { fprintf(stderr, "live: %s\n", why); exit(1); }
static void say(uint32_t type, const struct iovec *parts, int count) { if (!liveSend(phone, type, parts, count)) quit("the phone went away"); }

// ---- What the app calls. Nothing waits for the phone here, so an event takes one trip there and back however much it draws.

__attribute__((used, visibility("default")))
uint64_t blood_ui_present_frame(uint64_t h, const QuadInst *q, uint64_t nq, const TriInst *tri, uint64_t nt, const IconRun *icons, uint64_t ni,
    const TextRun *runs, uint64_t nr, const uint8_t *bytes, uint64_t nb, const StrokeInst *lines, uint64_t nl, const ImageInst *images, uint64_t nm,
    const ClipRect *clips, uint64_t nc, uint64_t flags, uint64_t sidebar) {
    LiveFrame f = { h, flags, sidebar, { (uint32_t)nq, (uint32_t)nt, (uint32_t)ni, (uint32_t)nr, (uint32_t)nl, (uint32_t)nm, (uint32_t)nc, (uint32_t)nb }, 0 };
    // The text comes last, because its length isn't a multiple of 16.
    bool sent = liveSendSmall(phone, LivePresent, (struct iovec[]){ { &f, sizeof f }, { (void *)q, nq * sizeof *q }, { (void *)tri, nt * sizeof *tri }, { (void *)icons, ni * sizeof *icons },
        { (void *)runs, nr * sizeof *runs }, { (void *)lines, nl * sizeof *lines }, { (void *)images, nm * sizeof *images }, { (void *)clips, nc * sizeof *clips },
        { (void *)bytes, nb } }, 9);
    if (!sent) quit("the phone went away");
    return 1; // How long it took, which the phone only knows later. 0 would mean it failed.
}
__attribute__((used, visibility("default")))
float blood_ui_measure_text(uint64_t h, const uint8_t *p, uint64_t n, float size, uint64_t weight, const uint8_t *family, uint64_t length) {
    (void)h;
    return ui_metal_measure_text(letters, p, n, size, (uint32_t)weight, family, length);
}
__attribute__((used, visibility("default")))
uint64_t blood_ui_font_metrics(uint64_t h, float size, uint64_t face, float *out, uint64_t room) {
    (void)h;
    float m[4] = { 0 };
    if (!out || room < 4 || face > UINT32_MAX || !ui_metal_font_metrics(letters, size, (uint32_t)face, m)) return 0;
    memcpy(out, m, sizeof m);
    return 4;
}
__attribute__((used, visibility("default")))
uint64_t blood_ui_a11y_update(uint64_t h, const UiA11yNode *nodes, uint64_t count, const uint64_t *removed, uint64_t gone, const uint8_t *p, uint64_t n, uint64_t focus, uint64_t moved) {
    (void)nodes; (void)count; (void)removed; (void)gone; (void)p; (void)n; (void)focus; (void)moved;
    say(LiveElements, &(struct iovec){ &h, sizeof h }, 1);
    return 1;
}
__attribute__((used, visibility("default")))
void venule_request(uint64_t h, uint32_t request, const uint8_t *service, size_t serviceLength, const uint8_t *args, size_t argsLength, const uint8_t *body, size_t bodyLength) {
    LiveAsk ask = { h, request, (uint32_t)serviceLength, (uint32_t)argsLength, (uint32_t)bodyLength };
    say(LiveRequest, (struct iovec[]){ { &ask, sizeof ask }, { (void *)service, serviceLength }, { (void *)args, argsLength }, { (void *)body, bodyLength } }, 4);
}

// ---- Which code runs

static NSString *current(void) {
    NSString *name = [NSString stringWithContentsOfFile:[folder stringByAppendingPathComponent:@"current"] encoding:NSUTF8StringEncoding error:nil];
    return [name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static bool load(NSString *name) {
    void *code = name.length ? dlopen([folder stringByAppendingPathComponent:name].fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL) : NULL;
    if (!code) { fprintf(stderr, "live: %s\n", name.length ? dlerror() : "there is no build yet"); return false; }
    app.open = dlsym(code, "blood_ios_open");
    app.close = dlsym(code, "blood_ios_close");
    app.event = dlsym(code, "blood_ios_event");
    app.snapshot = dlsym(code, "blood_ios_snapshot");
    app.trapCode = dlsym(code, "blood_last_trap_code");
    app.trapMessage = dlsym(code, "blood_last_trap_msg");
    return app.open && app.close && app.event && app.snapshot && app.trapCode && app.trapMessage;
}

// ---- The conversation

static void answer(uint64_t value, const void *bytes, size_t length) {
    int32_t trap = app.trapCode();
    if (trap) { bytes = app.trapMessage() ?: "failed"; length = strlen(bytes); }
    LiveAnswer a = { value, trap, (uint32_t)length };
    say(LiveReturn, (struct iovec[]){ { &a, sizeof a }, { (void *)bytes, length } }, 2);
}

static bool reach(const char *address) {
    struct addrinfo *found = NULL, hints = { .ai_socktype = SOCK_STREAM };
    if (getaddrinfo(address, [NSString stringWithFormat:@"%d", LIVE_PORT].UTF8String, &hints, &found)) return false;
    for (struct addrinfo *at = found; at && phone < 0; at = at->ai_next) {
        phone = socket(at->ai_family, SOCK_STREAM, 0);
        if (connect(phone, at->ai_addr, at->ai_addrlen)) { close(phone); phone = -1; }
    }
    freeaddrinfo(found);
    return phone >= 0;
}

int main(int count, char **words) {
    @autoreleasepool {
        const char *token = getenv("VENULE_LIVE_TOKEN");
        if (count < 3 || !token || strlen(token) != LIVE_TOKEN) quit("usage: VENULE_LIVE_TOKEN=<32 characters> brain <address> <folder> [<fonts>]");
        folder = @(words[2]);
        letters = ui_metal_create(NULL, 1, 1, 3, true);
        if (!letters) quit("this Mac has no Metal");
        for (NSString *name in count > 3 ? [NSFileManager.defaultManager contentsOfDirectoryAtPath:@(words[3]) error:nil] : @[]) {
            const char *path = [@(words[3]) stringByAppendingPathComponent:name].UTF8String;
            if (name.intValue > 0) ui_metal_register_face(letters, (uint32_t)name.intValue, (const uint8_t *)path, strlen(path), 0);
        }
        NSString *running = current(), *told = running;
        if (!load(running)) quit("can't run the app's code");
        for (int i = 0; i < 100 && !reach(words[1]); i++) usleep(100000);
        if (phone < 0) quit("can't reach the phone");
        liveTune(phone, 0);
        if (send(phone, token, LIVE_TOKEN, 0) != LIVE_TOKEN) quit("the phone went away");
        LiveMessage in = { 0 };
        uint64_t events = 0, worked = 0, longest = 0;
        for (;;) @autoreleasepool {
            struct pollfd now = { .fd = phone, .events = POLLIN };
            if (poll(&now, 1, 100) <= 0) { // Quiet, or at least between two frames.
                NSString *next = current();
                if (next.length && ![next isEqualToString:told]) { told = next; say(LiveReload, NULL, 0); }
                continue;
            }
            if (!liveReceive(phone, &in)) break;
            uint64_t handle = in.head.length >= 8 ? *(uint64_t *)in.bytes : 0;
            switch (in.head.type) {
                case LiveOpen: answer(app.open(in.bytes, in.head.length), NULL, 0); break;
                case LiveClose: answer(app.close(handle), NULL, 0); break;
                case LiveEvent: {
                    LiveStep *s = (LiveStep *)in.bytes;
                    if (in.head.length < sizeof *s || s->length != in.head.length - sizeof *s) quit("an event was cut short");
                    uint64_t begun = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
                    uint32_t wants = app.event(s->handle, s->kind, s->mods, s->a, s->b, s->now, s->calm, (uint8_t *)(s + 1), s->length);
                    uint64_t took = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) - begun;
                    events++; worked += took; longest = MAX(longest, took);
                    answer(wants, NULL, 0);
                    break;
                }
                case LiveSnapshot: {
                    NSMutableData *saved = [NSMutableData dataWithLength:app.snapshot(handle, NULL, 0)];
                    if (saved.length) app.snapshot(handle, saved.mutableBytes, saved.length);
                    answer(saved.length, saved.bytes, saved.length);
                    break;
                }
                case LiveSwap: {
                    NSString *next = current();
                    bool ok = load(next);
                    if (ok) running = told = next;
                    fprintf(stderr, "live: %s %s\n", ok ? "now runs" : "still runs", running.UTF8String);
                    answer(ok, NULL, 0);
                    break;
                }
                default: quit("the phone has another version of Venule");
            }
        }
        fprintf(stderr, "live: the phone went away after %llu events, %.2f ms each and %.1f ms at most in the app's code\n", events, events ? worked / 1e6 / events : 0, longest / 1e6);
    }
    return 0;
}
