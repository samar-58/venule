#import <UIKit/UIKit.h>

/// One request from the app. `args` and `body` mean whatever the service says they do. Finish each
/// call exactly once, from any thread; the reply reaches the app on the main thread.
@interface PhoneCall : NSObject
@property(nonatomic, readonly) NSArray<NSString *> *args;
@property(nonatomic, readonly) NSData *body;
/// The argument at `index`, or an empty string.
- (NSString *)arg:(NSUInteger)index;
- (void)replyWithValues:(NSArray<NSString *> *)values body:(NSData *)body;
- (void)failWithReason:(NSString *)reason;
/// For services that show system UI. Main thread only.
- (UIViewController *)presenter;
/// Hands pixels (RGBA, 8 bits a channel, straight alpha) to the renderer and returns the image's id,
/// or 0. Main thread only.
- (uint32_t)uploadImage:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height;
/// Frees an uploaded image. Main thread only.
- (void)freeImage:(uint32_t)image;
@end

typedef void (^PhoneService)(PhoneCall *call);

/// Registers the handler for `name`. Call it from a constructor so linking a file is enough:
///
///     __attribute__((constructor)) static void registerEcho(void) {
///         PhoneRegister(@"echo", ^(PhoneCall *call) { [call replyWithValues:call.args body:call.body]; });
///     }
///
/// Handlers run on the main thread and must not block it. An unknown name fails with "unknown service".
void PhoneRegister(NSString *name, PhoneService service);

/// What a surface does for calls made by its app.
@protocol PhoneSurface <NSObject>
- (void)deliverReply:(uint32_t)request ok:(BOOL)ok bytes:(NSData *)bytes;
- (UIViewController *)presenter;
- (uint32_t)setImage:(uint32_t)image rgba:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height;
@end

/// Starts one request for `surface`. `args` is packed as in examples/host/phone.blood.
void PhoneStart(id<PhoneSurface> surface, uint32_t request, NSString *service, NSData *args, NSData *body);
