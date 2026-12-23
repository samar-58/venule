#import <UIKit/UIKit.h>

/// One Blood window per controller. Link the app's generated BloodApp.h and
/// archive, this adapter, and mac/metal_mac.m. Main thread only.
@interface BloodViewController : UIViewController
- (instancetype)initWithSnapshotURL:(NSURL *)url;
/// Closes the app, runs `swap`, then opens it again from the state it saved. For hot reload.
- (void)reopenAppAfter:(void (^)(void))swap;
@end
