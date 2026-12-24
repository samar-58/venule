#import <UIKit/UIKit.h>
#import "VenuleViewController.h"
#import "PhoneServices.h"

@interface VenuleAppDelegate : UIResponder <UIApplicationDelegate>
@property(nonatomic) UIWindow *window;
@end

@implementation VenuleAppDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    (void)application;
    (void)options;
    PhoneNotificationsPrepare();
    self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    NSURL *support = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory
        inDomain:NSUserDomainMask appropriateForURL:nil create:YES error:nil];
    self.window.rootViewController =
        [[VenuleViewController alloc] initWithSnapshotURL:[support URLByAppendingPathComponent:@"venule-state"]];
    [self.window makeKeyAndVisible];
    return YES;
}
- (BOOL)application:(UIApplication *)application openURL:(NSURL *)url options:(NSDictionary *)options {
    (void)application;
    (void)options;
    PhoneLinkOpened(url);
    return YES;
}
/// Universal links: https addresses the app's website says belong to it.
- (BOOL)application:(UIApplication *)application continueUserActivity:(NSUserActivity *)activity
    restorationHandler:(void (^)(NSArray<id<UIUserActivityRestoring>> *))restore {
    (void)application;
    (void)restore;
    if (![activity.activityType isEqualToString:NSUserActivityTypeBrowsingWeb] || !activity.webpageURL) return NO;
    PhoneLinkOpened(activity.webpageURL);
    return YES;
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass(VenuleAppDelegate.class));
    }
}
