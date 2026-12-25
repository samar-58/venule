#import <UIKit/UIKit.h>
#import "VenuleViewController.h"
#import "PhoneServices.h"

/// There is one app, however often iOS takes its window away in the background and makes a new one, and whether
/// or not it started with one. Its sound, location and sockets go on meanwhile, and belong to it.
static VenuleViewController *theApp(void) {
    static VenuleViewController *controller;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSURL *support = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory
            inDomain:NSUserDomainMask appropriateForURL:nil create:YES error:nil];
        controller = [[VenuleViewController alloc] initWithSnapshotURL:[support URLByAppendingPathComponent:@"venule-state"]];
    });
    return controller;
}

/// The app's one window.
@interface VenuleScene : UIResponder <UIWindowSceneDelegate>
@property(nonatomic) UIWindow *window;
@end

@implementation VenuleScene
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    (void)session;
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    self.window.rootViewController = theApp();
    [self.window makeKeyAndVisible];
    // The link that opened the app comes here, and later ones to the methods below.
    [self scene:scene openURLContexts:options.URLContexts];
    for (NSUserActivity *activity in options.userActivities) [self scene:scene continueUserActivity:activity];
}
- (void)sceneDidDisconnect:(UIScene *)scene {
    (void)scene;
    self.window.rootViewController = nil;
    self.window = nil;
}
- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)contexts {
    (void)scene;
    for (UIOpenURLContext *context in contexts) PhoneLinkOpened(context.URL);
}
/// Universal links: https addresses the app's website says belong to it.
- (void)scene:(UIScene *)scene continueUserActivity:(NSUserActivity *)activity {
    (void)scene;
    if ([activity.activityType isEqualToString:NSUserActivityTypeBrowsingWeb] && activity.webpageURL) PhoneLinkOpened(activity.webpageURL);
}
@end

@interface VenuleAppDelegate : UIResponder <UIApplicationDelegate>
@end

@implementation VenuleAppDelegate
/// The library that wants to hear this, if any. The host itself doesn't mention pushes and the like, because Apple
/// asks every app that does to have them.
static id listenerFor(SEL selector) {
    for (id<UIApplicationDelegate> part in PhoneAppDelegates()) if ([part respondsToSelector:selector]) return part;
    return nil;
}
- (BOOL)respondsToSelector:(SEL)selector { return [super respondsToSelector:selector] || listenerFor(selector) != nil; }
- (id)forwardingTargetForSelector:(SEL)selector { return listenerFor(selector) ?: [super forwardingTargetForSelector:selector]; }
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    (void)application;
    PhoneSetHiddenApp(^(void (^done)(void)) { [theApp() runHidden:done]; });
    PhoneNotificationsPrepare();
    PhoneBackgroundPrepare();
    PhoneLocationPrepare();
    if (options[UIApplicationLaunchOptionsLocationKey]) PhoneRunHidden(^{});
    return YES;
}
/// Someone swiped the app away while it was running in the background. iOS says nothing when it ends one by itself.
- (void)applicationWillTerminate:(UIApplication *)application {
    (void)application;
    PhoneLocationEnd();
}
- (UISceneConfiguration *)application:(UIApplication *)application
    configurationForConnectingSceneSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    (void)application;
    (void)options;
    UISceneConfiguration *scene = [[UISceneConfiguration alloc] initWithName:nil sessionRole:session.role];
    scene.delegateClass = VenuleScene.class;
    return scene;
}
- (void)application:(UIApplication *)application
    handleEventsForBackgroundURLSession:(NSString *)identifier
                      completionHandler:(void (^)(void))completionHandler {
    (void)application;
    PhoneTransfersHandleBackgroundSession(identifier, completionHandler);
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass(VenuleAppDelegate.class));
    }
}
