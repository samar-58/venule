#import "PhoneServices.h"

/// Shows `content` where the app draws the `v.surface` numbered by the call's first argument, until the call is
/// cancelled, which runs `stop`. `controller` is the one `content` belongs to, if any. `shown`, if any, says when
/// the app stops drawing that surface and when it does again; it starts out as shown. Main thread only.
void PhoneShowEmbed(PhoneCall *call, UIView *content, UIViewController *controller, void (^shown)(BOOL on), void (^stop)(void));
