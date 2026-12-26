#import <UIKit/UIKit.h>

/// How a reply leaves its call. The app sees these numbers: see EV_REPLY in framework/core/app.blood.
typedef NS_ENUM(uint32_t, PhoneState) { PhoneFailed = 0, PhoneDone = 1, PhoneMore = 2 };

/// One request from the app. `args` and `body` mean whatever the service says they do. Finish each
/// call exactly once, from any thread; the reply reaches the app on the main thread. Before that it
/// may send any number of partial replies, for example one for every location fix.
@interface PhoneCall : NSObject
@property(nonatomic, readonly) NSArray<NSString *> *args;
@property(nonatomic, readonly) NSData *body;
/// For a call that is answered by itself within seconds, such as one to storage or a server: an app at work in the
/// background waits for those. Set it first thing. Not for what people have to answer, nor for what is watched.
@property(nonatomic) BOOL answersSoon;
/// The argument at `index`, or an empty string.
- (NSString *)arg:(NSUInteger)index;
- (void)replyWithValues:(NSArray<NSString *> *)values body:(NSData *)body;
- (void)failWithReason:(NSString *)reason;
/// Sends a partial reply and keeps the call open.
- (void)sendValues:(NSArray<NSString *> *)values body:(NSData *)body;
/// What to stop when the app cancels the call or closes. The call has already been answered by then.
@property(nonatomic, copy) void (^onCancel)(void);
/// Answered, cancelled or closed. A service that had to wait looks at it before it shows anything.
@property(nonatomic, readonly) BOOL over;
/// For services that show system UI. Main thread only.
- (UIViewController *)presenter;
/// The view the app draws in, for native views to sit on. Main thread only.
- (UIView *)canvas;
/// Hands pixels (RGBA, 8 bits a channel, straight alpha) to the renderer and returns the image's id,
/// or 0. Main thread only.
- (uint32_t)uploadImage:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height;
/// Frees an uploaded image. Main thread only.
- (void)freeImage:(uint32_t)image;
@end

/// Takes a screen the app no longer wants off the phone, with all that is on top of it. Main thread only.
void PhoneDismiss(UIViewController *screen);
/// Whether `screen` is on its way out, or will be as soon as iOS allows it.
BOOL PhoneIsLeaving(UIViewController *screen);

typedef void (^PhoneService)(PhoneCall *call);

/// Registers the handler for `name`. Call it from a constructor so linking a file is enough:
///
///     __attribute__((constructor)) static void registerEcho(void) {
///         PhoneRegister(@"echo", ^(PhoneCall *call) { [call replyWithValues:call.args body:call.body]; });
///     }
///
/// Handlers run on the main thread and must not block it. An unknown name fails with "unknown service".
void PhoneRegister(NSString *name, PhoneService service);

/// App Review turns down apps that contain code for the camera, location and so on without a reason for it in
/// their Info.plist, even when it never runs. So ios/build.sh sets VENULE_WITHOUT_CAMERA, _LOCATION, _MICROPHONE,
/// _BIOMETRICS, _PHOTOS, _CALENDAR and _MOTION for what an app doesn't declare, and the code is left out.
static inline void PhoneRefuse(NSString *name) {
    PhoneRegister(name, ^(PhoneCall *call) { [call failWithReason:@"permission denied"]; });
}

/// Says whose services a build left out, for a call to one to be told so. Called from what the build writes.
void PhoneLeftOut(NSString *module, NSString *service);

/// What a surface does for calls made by its app.
@protocol PhoneSurface <NSObject>
- (void)deliverReply:(uint32_t)request state:(PhoneState)state bytes:(NSData *)bytes;
- (UIViewController *)presenter;
- (uint32_t)setImage:(uint32_t)image rgba:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height;
@end

/// Starts one request for `surface`. `args` is packed as in framework/core/phone.blood.
void PhoneStart(id<PhoneSurface> surface, uint32_t request, NSString *service, NSData *args, NSData *body);

/// Drops every call `surface` made, stopping their work. Its app has closed.
void PhoneClose(id<PhoneSurface> surface);

/// Whether `surface`'s app waits for an answer that comes by itself within seconds, such as one from storage or a
/// server. What people have to answer, and what is watched, doesn't count. Main thread only.
BOOL PhoneIsBusy(id<PhoneSurface> surface);

/// For work iOS started or woke the app for: opens the app without a screen unless it is running, and calls `done`
/// once it has been quiet for a moment and has saved, or has had 25 seconds. If the app is on the screen, `done` is
/// called at once. Main thread only.
void PhoneRunHidden(void (^done)(void));
/// Says how. main.m sets it at launch.
void PhoneSetHiddenApp(void (^run)(void (^done)(void)));

/// Adds work to run once the hidden app has been set up, in constructor order.
void PhoneAtLaunch(void (^work)(void));
/// Runs the launch work and makes the launch options available to it.
void PhoneRunAtLaunch(NSDictionary *options);
/// The options from the current launch, or nil before launch work runs.
NSDictionary *PhoneLaunchOptions(void);
/// Adds work to run when the app is terminated.
void PhoneAtEnd(void (^work)(void));
/// Runs the termination work.
void PhoneRunAtEnd(void);
/// Adds work to run after a surface closes.
void PhoneAtClose(void (^work)(void));

/// Lets a library hear what iOS only tells the app delegate, such as `application:didReceiveRemoteNotification:..`.
/// Call it from a constructor or `registerServices`: iOS asks what the app listens to once, as it starts. What the
/// host answers itself stays with the host, and of two libraries that want the same the first gets it.
void PhoneAddAppDelegate(id<UIApplicationDelegate> part);
NSArray<id<UIApplicationDelegate>> *PhoneAppDelegates(void);

/// For a library that hears of notifications itself: puts the delegate for the app's own in place, if it isn't there
/// yet, for the library to keep and pass those on to. Implemented in PhoneNotifications.m.
void PhoneNotificationsPrepare(void);

/// Tells the app a link opened it. Implemented in PhoneDevice.m.
void PhoneLinkOpened(NSURL *url);

/// Keeps a report of a failure in the app's own code. Implemented in PhoneCrashes.m.
void PhoneRecordCrash(NSString *message);
/// Moves saved data the app can't be opened from to where it is never written over. Also in PhoneCrashes.m.
void PhoneSetAside(NSURL *saved);
