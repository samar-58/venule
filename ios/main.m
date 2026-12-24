#import <UIKit/UIKit.h>
#import "VenuleViewController.h"
#import "PhoneServices.h"

/// The app's one window.
@interface VenuleScene : UIResponder <UIWindowSceneDelegate>
@property(nonatomic) UIWindow *window;
@end

@implementation VenuleScene
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    (void)session;
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    // There is one app, however often iOS takes its window away in the background and makes a new one. Its sound,
    // location and sockets go on meanwhile, and belong to it.
    static VenuleViewController *controller;
    if (!controller) {
        NSURL *support = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory
            inDomain:NSUserDomainMask appropriateForURL:nil create:YES error:nil];
        controller = [[VenuleViewController alloc] initWithSnapshotURL:[support URLByAppendingPathComponent:@"venule-state"]];
    }
    self.window.rootViewController = controller;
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
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    (void)application;
    (void)options;
    PhoneNotificationsPrepare();
    PhoneBackgroundPrepare();
    return YES;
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
