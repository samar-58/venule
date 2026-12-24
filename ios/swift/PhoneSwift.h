#import "PhoneServices.h"

/// Swift can't run code just because a file was linked, as the constructors in ios/Phone*.m do. A class that
/// follows this protocol is found when the app starts, and asked to register its services.
@protocol PhoneServices <NSObject>
+ (void)registerServices NS_SWIFT_NAME(registerServices());
@end
