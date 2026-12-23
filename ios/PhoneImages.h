#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>

/// Decodes an encoded image, upright and with its longer side at most `maxSide`, or full size when that
/// is 0. NULL if it isn't an image. The caller releases the result. Any thread.
CGImageRef PhoneCreateImage(NSData *encoded, uint32_t maxSide) CF_RETURNS_RETAINED;
