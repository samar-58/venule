// Decodes pictures off the main thread and hands them to the renderer. Wire format: framework/core/images.blood.
#import "PhoneImages.h"
#import "PhoneServices.h"
#import "PhoneStorage.h"
#import <ImageIO/ImageIO.h>

CGImageRef PhoneCreateImage(NSData *encoded, uint32_t maxSide) {
    CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)encoded, NULL);
    if (!source) return NULL;
    // A "thumbnail" is the only decode that both shrinks while reading and applies EXIF orientation.
    NSMutableDictionary *options = [@{
        (id)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
        (id)kCGImageSourceCreateThumbnailWithTransform: @YES,
    } mutableCopy];
    if (maxSide > 0) options[(id)kCGImageSourceThumbnailMaxPixelSize] = @(maxSide);
    CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
    CFRelease(source);
    return image;
}

/// Redraws `image` as sRGB RGBA with straight alpha.
static NSData *copyPixels(CGImageRef image, size_t width, size_t height) {
    NSMutableData *pixels = [NSMutableData dataWithLength:width * height * 4];
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(pixels.mutableBytes, width, height, 8, width * 4, space,
        (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(space);
    if (!context) return nil;
    CGContextDrawImage(context, CGRectMake(0, 0, width, height), image);
    CGContextRelease(context);
    // Core Graphics only draws premultiplied, and the renderer wants straight alpha.
    uint8_t *bytes = pixels.mutableBytes;
    for (size_t i = 0; i < width * height * 4; i += 4) {
        uint32_t alpha = bytes[i + 3];
        if (alpha == 0 || alpha == 255) continue;
        for (size_t c = 0; c < 3; c += 1) bytes[i + c] = (uint8_t)MIN(255u, (bytes[i + c] * 255u + alpha / 2) / alpha);
    }
    return pixels;
}

static void loadImage(PhoneCall *call) {
    NSString *key = [call arg:0];
    uint32_t maxSide = (uint32_t)[call arg:1].longLongValue;
    __block BOOL cancelled = NO; // Main thread only.
    call.onCancel = ^{ cancelled = YES; };
    // Reading the file and making pixels of it both take too long for the thread that draws.
    void (^decode)(NSData *(^)(void)) = ^(NSData *(^read)(void)) {
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            NSData *encoded = read();
            if (!encoded) { [call failWithReason:@"missing"]; return; }
            CGImageRef image = PhoneCreateImage(encoded, maxSide);
            if (!image) { [call failWithReason:@"not an image"]; return; }
            size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
            NSData *pixels = copyPixels(image, width, height);
            CGImageRelease(image);
            if (!pixels) { [call failWithReason:@"out of memory"]; return; }
            dispatch_async(dispatch_get_main_queue(), ^{
                if (cancelled) return; // Nobody would free it.
                uint32_t uploaded = [call uploadImage:pixels width:(uint32_t)width height:(uint32_t)height];
                if (!uploaded) { [call failWithReason:@"too many images"]; return; }
                [call replyWithValues:@[@(uploaded).stringValue, @(width).stringValue, @(height).stringValue] body:nil];
            });
        });
    };
    if ([call arg:2].length) {
        decode(^{ return [NSData dataWithContentsOfURL:[NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:
            [@"assets/" stringByAppendingString:key]]]; });
    } else if (key.length) {
        PhoneStorageRead(key, ^(NSData *encoded) { decode(^{ return encoded; }); });
    } else {
        NSData *encoded = call.body;
        decode(^{ return encoded; });
    }
}

__attribute__((constructor)) static void registerImages(void) {
    PhoneRegister(@"image.load", ^(PhoneCall *call) { call.answersSoon = YES; loadImage(call); });
    PhoneRegister(@"image.free", ^(PhoneCall *call) {
        call.answersSoon = YES;
        [call freeImage:(uint32_t)[call arg:0].longLongValue];
        [call replyWithValues:@[] body:nil];
    });
}
