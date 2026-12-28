// The Journal's scripted finger, for an app of UIKit. The touches are made with what UIKit keeps to itself, as testing
// tools do, and go through the window like real ones. It is never in an app for others.
//
// UIKit doesn't say when a frame is seen. So whenever the list has moved, a small dot is drawn with Metal and handed over
// in the same transaction as the list. iOS shows both in the same frame, and says when that was. VENULE_BENCH_DOT=0
// leaves the dot out, to see what the app costs without it.
#import "Finger.h"
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#include <dlfcn.h>
#include <mach/mach.h>
#include <sys/resource.h>

@interface UITouch (Finger)
- (void)setPhase:(UITouchPhase)phase;
- (void)setTimestamp:(NSTimeInterval)time;
- (void)setTapCount:(NSUInteger)count;
- (void)setWindow:(UIWindow *)window;
- (void)setView:(UIView *)view;
- (void)_setLocationInWindow:(CGPoint)place resetPrevious:(BOOL)reset;
- (void)_setIsFirstTouchForView:(BOOL)first;
- (void)_setHidEvent:(CFTypeRef)event;
@end
@interface UIEvent (Finger)
- (void)_clearTouches;
- (void)_addTouch:(UITouch *)touch forDelayedDelivery:(BOOL)delayed;
- (void)_setHIDEvent:(CFTypeRef)event;
@end
@interface UIApplication (Finger)
- (UIEvent *)_touchesEvent;
@end

typedef CFTypeRef (*MakeHand)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double, bool, bool, uint32_t);
typedef CFTypeRef (*MakeFinger)(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t, double, double, double, double, double, double, double, double, double, double, bool, bool, uint32_t);
typedef void (*Append)(CFTypeRef, CFTypeRef, uint32_t);
typedef void (*SetWhole)(CFTypeRef, uint32_t, CFIndex);

typedef struct { double tick, begun, done, waited, seen; } Frame;
static Frame frames[16384];
static int frameCount;

@implementation Finger {
    NSArray<NSString *> *_steps;
    NSUInteger _step;
    int _stepFrame;
    UITouch *_touch;
    CAMetalLayer *_dot;
    id<MTLCommandQueue> _queue;
    UIScrollView *_list;
    CGPoint _shown;
    double _tick, _woke;
}

+ (void)play {
    static Finger *finger;
    const char *steps = getenv("VENULE_BENCH_PLAY");
    if (finger || !steps) return;
    finger = [Finger new];
    finger->_steps = [@(steps) componentsSeparatedByString:@"|"];
    [finger start];
}

- (UIWindow *)window {
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes)
        if ([scene isKindOfClass:UIWindowScene.class]) for (UIWindow *window in ((UIWindowScene *)scene).windows) if (window.isKeyWindow) return window;
    return nil;
}

static UIScrollView *largestList(UIView *view) {
    UIScrollView *found = [view isKindOfClass:UICollectionView.class] ? (UIScrollView *)view : nil;
    for (UIView *child in view.subviews) {
        UIScrollView *other = largestList(child);
        if (other.contentSize.height > found.contentSize.height) found = other;
    }
    return found;
}

- (void)start {
    UIApplication.sharedApplication.idleTimerDisabled = YES;
    CADisplayLink *link = [CADisplayLink displayLinkWithTarget:self selector:@selector(playFrame:)];
    link.preferredFrameRateRange = CAFrameRateRangeMake(80, 120, 120);
    [link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    __weak Finger *me = self;
    CFRunLoopObserverRef woke = CFRunLoopObserverCreateWithHandler(NULL, kCFRunLoopAfterWaiting, true, LONG_MIN, ^(CFRunLoopObserverRef o, CFRunLoopActivity a) { [me woke]; });
    // Core Animation hands over what changed at 2000000, so this is just before it, and the other after it.
    CFRunLoopObserverRef change = CFRunLoopObserverCreateWithHandler(NULL, kCFRunLoopBeforeWaiting, true, 1999999, ^(CFRunLoopObserverRef o, CFRunLoopActivity a) { [me changed]; });
    CFRunLoopObserverRef done = CFRunLoopObserverCreateWithHandler(NULL, kCFRunLoopBeforeWaiting, true, LONG_MAX, ^(CFRunLoopObserverRef o, CFRunLoopActivity a) { [me done]; });
    CFRunLoopAddObserver(CFRunLoopGetMain(), woke, kCFRunLoopCommonModes);
    CFRunLoopAddObserver(CFRunLoopGetMain(), change, kCFRunLoopCommonModes);
    CFRunLoopAddObserver(CFRunLoopGetMain(), done, kCFRunLoopCommonModes);
}

- (void)woke { _woke = CACurrentMediaTime(); }

- (void)changed {
    if (!_list.window) { _list = largestList(self.window); _shown = _list.contentOffset; }
    if (!_list || CGPointEqualToPoint(_shown, _list.contentOffset) || frameCount == 16384) return;
    _shown = _list.contentOffset;
    int frame = frameCount++;
    frames[frame].tick = _tick;
    frames[frame].begun = _woke;
    const char *dots = getenv("VENULE_BENCH_DOT");
    if (dots && dots[0] == '0') return;
    if (!_dot) {
        _dot = [CAMetalLayer layer];
        _dot.device = MTLCreateSystemDefaultDevice();
        _queue = [_dot.device newCommandQueue];
        _dot.frame = CGRectMake(0, 0, 8, 8);
        _dot.drawableSize = CGSizeMake(8, 8);
        _dot.zPosition = 1000;
        _dot.presentsWithTransaction = YES;
        [self.window.layer addSublayer:_dot];
    }
    double asked = CACurrentMediaTime();
    id<CAMetalDrawable> drawable = [_dot nextDrawable];
    frames[frame].waited = CACurrentMediaTime() - asked;
    if (!drawable) return;
    MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
    pass.colorAttachments[0].texture = drawable.texture;
    pass.colorAttachments[0].loadAction = MTLLoadActionClear;
    pass.colorAttachments[0].clearColor = MTLClearColorMake(frame & 1, 0, 0, 1);
    id<MTLCommandBuffer> commands = [_queue commandBuffer];
    [[commands renderCommandEncoderWithDescriptor:pass] endEncoding];
    [drawable addPresentedHandler:^(id<MTLDrawable> shown) { frames[frame].seen = shown.presentedTime; }];
    [commands commit];
    [commands waitUntilScheduled];
    [drawable present];
}

- (void)done {
    if (frameCount && frames[frameCount - 1].done == 0) frames[frameCount - 1].done = CACurrentMediaTime();
}

static double worked(void) {
    struct rusage usage;
    getrusage(RUSAGE_SELF, &usage);
    return (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1e3 + (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1e3;
}

- (void)playFrame:(CADisplayLink *)link {
    _tick = link.timestamp;
    if (_step == _steps.count) {
        [link invalidate];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 2), dispatch_get_main_queue(), ^{
            for (int i = 0; i < frameCount; i++) {
                Frame f = frames[i];
                fprintf(stderr, "PLAY frame %.3f %.3f %.3f %.3f\n", f.tick * 1e3, (f.done - f.begun) * 1e3, f.waited * 1e3, f.seen * 1e3);
            }
            fprintf(stderr, "PLAY done\n");
        });
        return;
    }
    NSArray<NSString *> *step = [[_steps[_step] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet] componentsSeparatedByString:@" "];
    int frame = _stepFrame++, last = 0;
    if (frame == 0) fprintf(stderr, "PLAY step %.3f worked %.1f %s\n", link.timestamp * 1e3, worked(), _steps[_step].UTF8String);
    if ([step[0] isEqualToString:@"wait"]) last = step[1].intValue;
    if ([step[0] isEqualToString:@"memory"]) {
        task_vm_info_data_t info;
        mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
        task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count);
        fprintf(stderr, "PLAY memory all %.1f peak %.1f\n", info.phys_footprint / 1e6, info.ledger_phys_footprint_peak / 1e6);
    }
    if ([step[0] isEqualToString:@"tap"]) {
        last = 5;
        if (frame == 0 || frame == last) [self touch:frame ? UITouchPhaseEnded : UITouchPhaseBegan at:CGPointMake(step[1].doubleValue, step[2].doubleValue)];
    }
    if ([step[0] isEqualToString:@"drag"]) {
        last = step[4].intValue;
        CGFloat from = step[2].doubleValue, to = step[3].doubleValue;
        [self touch:frame == 0 ? UITouchPhaseBegan : frame == last ? UITouchPhaseEnded : UITouchPhaseMoved
                 at:CGPointMake(step[1].doubleValue, from + (to - from) * frame / last)];
    }
    if (frame >= last) { _step++; _stepFrame = 0; }
}

/// What the screen's driver would have sent for this finger.
static CFTypeRef hardwareEvent(CGPoint at, UITouchPhase phase) {
    static MakeHand makeHand; static MakeFinger makeFinger; static Append append; static SetWhole setWhole;
    if (!makeHand) {
        void *kit = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW);
        makeHand = dlsym(kit, "IOHIDEventCreateDigitizerEvent");
        makeFinger = dlsym(kit, "IOHIDEventCreateDigitizerFingerEventWithQuality");
        append = dlsym(kit, "IOHIDEventAppendEvent");
        setWhole = dlsym(kit, "IOHIDEventSetIntegerValue");
    }
    if (!makeHand || !makeFinger || !append || !setWhole) return NULL;
    uint64_t now = mach_absolute_time();
    bool down = phase != UITouchPhaseEnded;
    uint32_t what = phase == UITouchPhaseMoved ? 4 : 3; // Its place, or whether it is there at all.
    CFTypeRef hand = makeHand(NULL, now, 3, 0, 0, what, 0, 0, 0, 0, 0, 0, false, down, 0);
    setWhole(hand, 0xB0019, 1); // On the phone's own screen.
    CFTypeRef finger = makeFinger(NULL, now, 1, 2, what, at.x, at.y, 0, 0, 0, 5, 5, 1, 1, 1, down, down, 0);
    append(hand, finger, 0);
    CFRelease(finger);
    return hand;
}

- (void)touch:(UITouchPhase)phase at:(CGPoint)at {
    UIWindow *window = self.window;
    if (phase == UITouchPhaseBegan) {
        _touch = [UITouch new];
        [_touch setWindow:window];
        [_touch setTapCount:1];
        [_touch _setLocationInWindow:at resetPrevious:YES];
        [_touch setView:[window hitTest:at withEvent:nil]];
        if ([_touch respondsToSelector:@selector(_setIsFirstTouchForView:)]) [_touch _setIsFirstTouchForView:YES];
    } else [_touch _setLocationInWindow:at resetPrevious:NO];
    [_touch setPhase:phase];
    [_touch setTimestamp:NSProcessInfo.processInfo.systemUptime];
    CFTypeRef hardware = hardwareEvent(at, phase);
    if ([_touch respondsToSelector:@selector(_setHidEvent:)]) [_touch _setHidEvent:hardware];
    UIEvent *event = [UIApplication.sharedApplication _touchesEvent];
    [event _clearTouches];
    [event _setHIDEvent:hardware];
    [event _addTouch:_touch forDelayedDelivery:NO];
    [UIApplication.sharedApplication sendEvent:event];
    if (hardware) CFRelease(hardware);
}
@end
