#import "PhoneImages.h"
#import "PhoneServices.h"
#import <AVFoundation/AVFoundation.h>
#import <ImageIO/ImageIO.h>
#import <PhotosUI/PhotosUI.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <math.h>
#import <stdlib.h>

static NSData *encodeDownsampledJpegFromData(NSData *rawData, uint32_t maxSide, uint32_t *outWidth, uint32_t *outHeight) {
    if (!rawData || rawData.length == 0) return nil;
    CGImageRef image = PhoneCreateImage(rawData, maxSide);
    if (!image) return nil;

    size_t w = CGImageGetWidth(image);
    size_t h = CGImageGetHeight(image);
    NSMutableData *jpeg = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)jpeg, (__bridge CFStringRef)UTTypeJPEG.identifier, 1, NULL);
    if (!dest) {
        CGImageRelease(image);
        return nil;
    }
    NSDictionary *encOpts = @{ (__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.85 };
    CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)encOpts);
    BOOL ok = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    CGImageRelease(image);
    if (!ok || jpeg.length == 0 || w == 0 || h == 0) return nil;
    *outWidth = (uint32_t)w;
    *outHeight = (uint32_t)h;
    return jpeg;
}

#if !VENULE_WITHOUT_CAMERA
static NSData *encodeDownsampledJpegFromUIImage(UIImage *image, uint32_t maxSide, uint32_t *outWidth, uint32_t *outHeight) {
    if (!image) return nil;
    CGFloat pxW = round(image.size.width * image.scale);
    CGFloat pxH = round(image.size.height * image.scale);
    if (pxW <= 0 || pxH <= 0) return nil;
    CGFloat longest = pxW > pxH ? pxW : pxH;
    CGFloat scale = (maxSide > 0 && longest > (CGFloat)maxSide) ? ((CGFloat)maxSide / longest) : 1.0;
    NSUInteger targetW = (NSUInteger)fmax(1.0, round(pxW * scale));
    NSUInteger targetH = (NSUInteger)fmax(1.0, round(pxH * scale));

    UIGraphicsImageRendererFormat *format = [[UIGraphicsImageRendererFormat alloc] init];
    format.scale = 1.0;
    format.opaque = YES;
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(targetW, targetH)
                                                                               format:format];
    // Drawing UIImage applies its EXIF imageOrientation into upright pixels.
    UIImage *normalized = [renderer imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
        (void)ctx;
        [image drawInRect:CGRectMake(0, 0, targetW, targetH)];
    }];
    NSData *jpeg = UIImageJPEGRepresentation(normalized, 0.85);
    if (!jpeg || jpeg.length == 0) return nil;
    *outWidth = (uint32_t)targetW;
    *outHeight = (uint32_t)targetH;
    return jpeg;
}
#endif

// ---- Camera capture & picker session ------------------------------------------------------------

@interface VenuleCameraSession : NSObject <
#if !VENULE_WITHOUT_CAMERA
    UIImagePickerControllerDelegate,
    UINavigationControllerDelegate,
#endif
    PHPickerViewControllerDelegate,
    UIAdaptivePresentationControllerDelegate
>
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic) uint32_t maxSide;
@property(nonatomic) BOOL finished;
@property(nonatomic, copy) void (^onFinish)(VenuleCameraSession *session);
- (void)present:(UIViewController *)picker on:(UIViewController *)presenter;
@end

@implementation VenuleCameraSession
- (void)finishWithJpeg:(NSData *)jpeg width:(uint32_t)width height:(uint32_t)height {
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    _call = nil;
    void (^done)(VenuleCameraSession *) = _onFinish;
    _onFinish = nil;
    [call replyWithValues:@[
        [NSString stringWithFormat:@"%u", width],
        [NSString stringWithFormat:@"%u", height],
    ] body:jpeg];
    if (done) done(self);
}

- (void)finishWithError:(NSString *)reason {
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    _call = nil;
    void (^done)(VenuleCameraSession *) = _onFinish;
    _onFinish = nil;
    [call failWithReason:reason];
    if (done) done(self);
}

- (void)present:(UIViewController *)picker on:(UIViewController *)presenter {
    picker.presentationController.delegate = self;
    __weak VenuleCameraSession *weakSelf = self;
    __weak UIViewController *weakPicker = picker;
    _call.onCancel = ^{
        [weakSelf finishWithError:@"cancelled"]; // It has been told already. This lets go of the call.
        PhoneDismiss(weakPicker);
    };
    [presenter presentViewController:picker animated:YES completion:nil];
}

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    (void)presentationController;
    [self finishWithError:@"cancelled"];
}

#if !VENULE_WITHOUT_CAMERA
- (void)imagePickerControllerDidCancel:(UIImagePickerController *)picker {
    [picker dismissViewControllerAnimated:YES completion:^{
        [self finishWithError:@"cancelled"];
    }];
}

- (void)imagePickerController:(UIImagePickerController *)picker
didFinishPickingMediaWithInfo:(NSDictionary<UIImagePickerControllerInfoKey, id> *)info {
    UIImage *image = info[UIImagePickerControllerOriginalImage];
    uint32_t maxSide = _maxSide;
    [picker dismissViewControllerAnimated:YES completion:^{
        if (!image) {
            [self finishWithError:@"no image captured"];
            return;
        }
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            uint32_t w = 0, h = 0;
            NSData *jpeg = encodeDownsampledJpegFromUIImage(image, maxSide, &w, &h);
            dispatch_async(dispatch_get_main_queue(), ^{
                if (jpeg) [self finishWithJpeg:jpeg width:w height:h];
                else [self finishWithError:@"failed to encode photo"];
            });
        });
    }];
}
#endif

- (void)picker:(PHPickerViewController *)picker didFinishPicking:(NSArray<PHPickerResult *> *)results {
    PHPickerResult *result = results.firstObject;
    uint32_t maxSide = _maxSide;
    [picker dismissViewControllerAnimated:YES completion:^{
        if (!result) {
            [self finishWithError:@"cancelled"];
            return;
        }
        NSItemProvider *provider = result.itemProvider;
        if (![provider hasItemConformingToTypeIdentifier:UTTypeImage.identifier]) {
            [self finishWithError:@"selected item is not an image"];
            return;
        }
        [provider loadDataRepresentationForTypeIdentifier:UTTypeImage.identifier
                                        completionHandler:^(NSData *data, NSError *error) {
            if (!data || error) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    [self finishWithError:error.localizedDescription ?: @"failed to load photo"];
                });
                return;
            }
            uint32_t w = 0, h = 0;
            NSData *jpeg = encodeDownsampledJpegFromData(data, maxSide, &w, &h);
            dispatch_async(dispatch_get_main_queue(), ^{
                if (jpeg) [self finishWithJpeg:jpeg width:w height:h];
                else [self finishWithError:@"failed to decode photo"];
            });
        }];
    }];
}
@end

static NSMutableSet<VenuleCameraSession *> *activeCameraSessions(void) {
    static NSMutableSet<VenuleCameraSession *> *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}

static uint32_t parseMaxSide(PhoneCall *call) {
    unsigned long long value = strtoull([call arg:0].UTF8String, NULL, 10);
    return value > UINT32_MAX ? UINT32_MAX : (uint32_t)value;
}

#if !VENULE_WITHOUT_CAMERA
static void presentCamera(PhoneCall *call, uint32_t maxSide) {
    if (call.over) return; // Cancelled while iOS asked for permission.
    UIViewController *presenter = call.presenter;
    if (!presenter || presenter.presentedViewController) { [call failWithReason:@"unavailable"]; return; }
    VenuleCameraSession *session = [[VenuleCameraSession alloc] init];
    session.call = call;
    session.maxSide = maxSide;
    session.onFinish = ^(VenuleCameraSession *done) {
        [activeCameraSessions() removeObject:done];
    };
    [activeCameraSessions() addObject:session];

    UIImagePickerController *picker = [[UIImagePickerController alloc] init];
    picker.sourceType = UIImagePickerControllerSourceTypeCamera;
    picker.mediaTypes = @[UTTypeImage.identifier];
    picker.delegate = session;
    [session present:picker on:presenter];
}

static void handleTakePhoto(PhoneCall *call) {
    if (![UIImagePickerController isSourceTypeAvailable:UIImagePickerControllerSourceTypeCamera]) {
        [call failWithReason:@"unavailable"];
        return;
    }
    uint32_t maxSide = parseMaxSide(call);
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
    if (status == AVAuthorizationStatusRestricted) {
        [call failWithReason:@"permission restricted"];
        return;
    }
    if (status == AVAuthorizationStatusDenied) {
        [call failWithReason:@"permission denied"];
        return;
    }
    if (status == AVAuthorizationStatusNotDetermined) {
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (granted) presentCamera(call, maxSide);
                else [call failWithReason:@"permission denied"];
            });
        }];
        return;
    }
    presentCamera(call, maxSide);
}
#endif

static void handlePickPhoto(PhoneCall *call) {
    UIViewController *presenter = call.presenter;
    if (!presenter || presenter.presentedViewController) { [call failWithReason:@"unavailable"]; return; }
    VenuleCameraSession *session = [[VenuleCameraSession alloc] init];
    session.call = call;
    session.maxSide = parseMaxSide(call);
    session.onFinish = ^(VenuleCameraSession *done) {
        [activeCameraSessions() removeObject:done];
    };
    [activeCameraSessions() addObject:session];

    PHPickerConfiguration *config = [[PHPickerConfiguration alloc] init];
    config.selectionLimit = 1;
    config.filter = [PHPickerFilter imagesFilter];
    PHPickerViewController *picker = [[PHPickerViewController alloc] initWithConfiguration:config];
    picker.delegate = session;
    [session present:picker on:presenter];
}

__attribute__((constructor)) static void registerCameraServices(void) {
#if VENULE_WITHOUT_CAMERA
    PhoneRefuse(@"camera.take");
#else
    PhoneRegister(@"camera.take", ^(PhoneCall *call) { handleTakePhoto(call); });
#endif
    PhoneRegister(@"camera.pick", ^(PhoneCall *call) { handlePickPhoto(call); });
}
