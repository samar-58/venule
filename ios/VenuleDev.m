// Hot reload for the iOS simulator, linked only by `venule dev`. The app's Blood code lives in a dylib
// instead of the executable, so a new build can replace it while the app keeps running.
//
// VENULE_DEV_DIR is a folder on the Mac. Its file `current` names the dylib to run; `venule dev` replaces
// that file after each successful build. Physical iPhones refuse to load code this way.
#import "VenuleApp.h"
#import "VenuleViewController.h"
#import <dlfcn.h>

static struct {
    typeof(&blood_ios_open) open;
    typeof(&blood_ios_close) close;
    typeof(&blood_ios_event) event;
    typeof(&blood_ios_snapshot) snapshot;
    typeof(&blood_last_trap_code) trapCode;
    typeof(&blood_last_trap_msg) trapMessage;
} app;

static NSString *devFolder(void) { return NSProcessInfo.processInfo.environment[@"VENULE_DEV_DIR"]; }

static NSString *currentBuild(void) {
    NSString *name = [NSString stringWithContentsOfFile:[devFolder() stringByAppendingPathComponent:@"current"]
                                               encoding:NSUTF8StringEncoding error:nil];
    return [name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static BOOL loadBuild(NSString *name) {
    void *image = dlopen([devFolder() stringByAppendingPathComponent:name].fileSystemRepresentation, RTLD_NOW | RTLD_LOCAL);
    if (!image) { NSLog(@"Venule dev: %s", dlerror()); return NO; }
    app.open = dlsym(image, "blood_ios_open");
    app.close = dlsym(image, "blood_ios_close");
    app.event = dlsym(image, "blood_ios_event");
    app.snapshot = dlsym(image, "blood_ios_snapshot");
    app.trapCode = dlsym(image, "blood_last_trap_code");
    app.trapMessage = dlsym(image, "blood_last_trap_msg");
    return YES;
}

__attribute__((constructor)) static void startDev(void) {
    __block NSString *running = currentBuild();
    if (!running.length || !loadBuild(running)) {
        NSLog(@"Venule dev: no build in %@. Start the app with `venule dev`.", devFolder());
        exit(1);
    }
    [NSTimer scheduledTimerWithTimeInterval:0.2 repeats:YES block:^(NSTimer *timer) {
        (void)timer;
        NSString *next = currentBuild();
        if (!next.length || [next isEqualToString:running]) return;
        running = next;
        for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
            if (![scene isKindOfClass:UIWindowScene.class]) continue;
            VenuleViewController *app = (VenuleViewController *)((UIWindowScene *)scene).windows.firstObject.rootViewController;
            if ([app isKindOfClass:VenuleViewController.class]) [app reopenAppAfter:^{ loadBuild(next); }];
        }
    }];
}

// The host calls these by name; forward to the running build.
uint64_t blood_ios_open(const uint8_t *saved, size_t length) { return app.open(saved, length); }
bool blood_ios_close(uint64_t handle) { return app.close(handle); }
uint32_t blood_ios_event(uint64_t handle, uint32_t kind, uint32_t mods, int32_t a, int32_t b, uint64_t now,
                         bool reduceMotion, const uint8_t *text, size_t length) {
    return app.event(handle, kind, mods, a, b, now, reduceMotion, text, length);
}
uint64_t blood_ios_snapshot(uint64_t handle, uint8_t *out, size_t capacity) { return app.snapshot(handle, out, capacity); }
int32_t blood_last_trap_code(void) { return app.trapCode(); }
const char *blood_last_trap_msg(void) { return app.trapMessage(); }
