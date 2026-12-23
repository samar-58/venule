#import "PhoneServices.h"

static NSMutableDictionary<NSString *, PhoneService> *services(void) {
    static NSMutableDictionary<NSString *, PhoneService> *table;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ table = [NSMutableDictionary dictionary]; });
    return table;
}

void PhoneRegister(NSString *name, PhoneService service) { services()[name] = [service copy]; }

static BOOL readU32(NSData *data, NSUInteger *at, uint32_t *value) {
    if (data.length - *at < 4) return NO;
    [data getBytes:value range:NSMakeRange(*at, 4)];
    *value = CFSwapInt32LittleToHost(*value);
    *at += 4;
    return YES;
}

static NSArray<NSString *> *unpackStrings(NSData *data) {
    NSMutableArray<NSString *> *items = [NSMutableArray array];
    NSUInteger at = 0;
    uint32_t count = 0, size = 0;
    if (!readU32(data, &at, &count)) return items;
    for (uint32_t i = 0; i < count; i++) {
        if (!readU32(data, &at, &size) || size > data.length - at) break;
        NSString *item = [[NSString alloc] initWithData:[data subdataWithRange:NSMakeRange(at, size)]
                                               encoding:NSUTF8StringEncoding];
        [items addObject:item ?: @""];
        at += size;
    }
    return items;
}

static void appendU32(NSMutableData *out, NSUInteger value) {
    uint32_t wire = CFSwapInt32HostToLittle((uint32_t)value);
    [out appendBytes:&wire length:4];
}

static NSData *packReply(NSArray<NSString *> *values, NSData *body) {
    NSMutableData *out = [NSMutableData data];
    appendU32(out, values.count);
    for (NSString *value in values) {
        NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
        appendU32(out, bytes.length);
        [out appendData:bytes];
    }
    if (body) [out appendData:body];
    return out;
}

@implementation PhoneCall {
    __weak id<PhoneSurface> _surface;
    uint32_t _request;
    BOOL _finished;
}

- (instancetype)initWithSurface:(id<PhoneSurface>)surface request:(uint32_t)request args:(NSArray<NSString *> *)args body:(NSData *)body {
    if ((self = [super init])) {
        _surface = surface;
        _request = request;
        _args = args;
        _body = body;
    }
    return self;
}

- (NSString *)arg:(NSUInteger)index { return index < _args.count ? _args[index] : @""; }

- (void)finish:(BOOL)ok bytes:(NSData *)bytes {
    // Always hop, even from the main thread: the app may still be inside the event that made the request.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self->_finished) { NSLog(@"Blood iOS: request %u finished twice", self->_request); return; }
        self->_finished = YES;
        [self->_surface deliverReply:self->_request ok:ok bytes:bytes];
    });
}

- (void)replyWithValues:(NSArray<NSString *> *)values body:(NSData *)body { [self finish:YES bytes:packReply(values, body)]; }
- (void)failWithReason:(NSString *)reason { [self finish:NO bytes:packReply(@[reason ?: @"failed"], nil)]; }
- (UIViewController *)presenter { return [_surface presenter]; }
- (uint32_t)uploadImage:(NSData *)rgba width:(uint32_t)width height:(uint32_t)height {
    return [_surface setImage:0 rgba:rgba width:width height:height];
}
- (void)freeImage:(uint32_t)image { if (image) [_surface setImage:image rgba:nil width:0 height:0]; }
@end

void PhoneStart(id<PhoneSurface> surface, uint32_t request, NSString *service, NSData *args, NSData *body) {
    PhoneCall *call = [[PhoneCall alloc] initWithSurface:surface request:request args:unpackStrings(args) body:body];
    PhoneService handler = service ? services()[service] : nil;
    if (handler) handler(call);
    else [call failWithReason:[@"unknown service: " stringByAppendingString:service ?: @"?"]];
}
