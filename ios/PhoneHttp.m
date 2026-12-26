// HTTP through NSURLSession. Wire format and failure reasons: framework/core/http.blood.
#import "PhoneServices.h"

@interface HttpFetch : NSObject
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, strong) NSMutableData *body;
@property(nonatomic) unsigned long long limit;
@property(nonatomic) BOOL tooLarge;
@end
@implementation HttpFetch
@end

static NSString *reasonFor(NSError *error) {
    if ([error.domain isEqual:NSURLErrorDomain]) {
        switch (error.code) {
            case NSURLErrorTimedOut: return @"timeout";
            case NSURLErrorBadURL: case NSURLErrorUnsupportedURL: return @"bad-url";
            case NSURLErrorCannotFindHost: case NSURLErrorDNSLookupFailed: case NSURLErrorCannotConnectToHost:
            case NSURLErrorNetworkConnectionLost: case NSURLErrorNotConnectedToInternet: return @"unreachable";
            case NSURLErrorSecureConnectionFailed: case NSURLErrorServerCertificateHasBadDate:
            case NSURLErrorServerCertificateUntrusted: case NSURLErrorServerCertificateHasUnknownRoot:
            case NSURLErrorServerCertificateNotYetValid: return @"tls";
        }
    }
    return [@"failed: " stringByAppendingString:error.localizedDescription ?: @"network error"];
}

/// Collects each response, dropping the connection as soon as a body passes its limit.
@interface HttpSession : NSObject <NSURLSessionDataDelegate>
@end

@implementation HttpSession {
    NSURLSession *_session;
    NSMutableDictionary<NSNumber *, HttpFetch *> *_fetches; // Only touched on _queue.
    NSOperationQueue *_queue;
}

- (instancetype)init {
    self = [super init];
    _fetches = [NSMutableDictionary dictionary];
    _queue = [[NSOperationQueue alloc] init];
    _queue.maxConcurrentOperationCount = 1;
    // No cookies or cache, to match Android. An app that wants either keeps it itself.
    NSURLSessionConfiguration *configuration = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    configuration.HTTPCookieStorage = nil;
    configuration.URLCache = nil;
    _session = [NSURLSession sessionWithConfiguration:configuration delegate:self delegateQueue:_queue];
    return self;
}

- (void)fetch:(PhoneCall *)call {
    NSURL *url = [NSURL URLWithString:[call arg:1]];
    if (!url.host.length || !([url.scheme.lowercaseString isEqual:@"https"] || [url.scheme.lowercaseString isEqual:@"http"])) {
        [call failWithReason:@"bad-url"];
        return;
    }
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    request.HTTPMethod = [call arg:0];
    request.timeoutInterval = [call arg:2].doubleValue / 1000.0;
    for (NSUInteger i = 4; i + 1 < call.args.count; i += 2) [request addValue:call.args[i + 1] forHTTPHeaderField:call.args[i]];
    if (call.body.length) request.HTTPBody = call.body;

    HttpFetch *fetch = [[HttpFetch alloc] init];
    fetch.call = call;
    fetch.body = [NSMutableData data];
    fetch.limit = strtoull([call arg:3].UTF8String, NULL, 10);
    NSURLSessionDataTask *task = [_session dataTaskWithRequest:request];
    __weak NSURLSessionDataTask *weakTask = task;
    call.onCancel = ^{ [weakTask cancel]; };
    [_queue addOperationWithBlock:^{
        self->_fetches[@(task.taskIdentifier)] = fetch;
        [task resume];
    }];
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    (void)session;
    HttpFetch *fetch = _fetches[@(task.taskIdentifier)];
    if (fetch.body.length + data.length > fetch.limit) {
        fetch.tooLarge = YES;
        [task cancel];
    } else {
        [fetch.body appendData:data];
    }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    (void)session;
    HttpFetch *fetch = _fetches[@(task.taskIdentifier)];
    [_fetches removeObjectForKey:@(task.taskIdentifier)];
    if (fetch.tooLarge) { [fetch.call failWithReason:@"too-large"]; return; }
    if (error) { [fetch.call failWithReason:reasonFor(error)]; return; }
    NSHTTPURLResponse *response = (NSHTTPURLResponse *)task.response;
    NSMutableArray<NSString *> *values = [NSMutableArray arrayWithObject:@(response.statusCode).stringValue];
    [response.allHeaderFields enumerateKeysAndObjectsUsingBlock:^(id name, id value, BOOL *stop) {
        (void)stop;
        [values addObject:[name description]];
        [values addObject:[value description]];
    }];
    [fetch.call replyWithValues:values body:fetch.body];
}
@end

__attribute__((constructor)) static void registerHttp(void) {
    PhoneRegister(@"http.fetch", ^(PhoneCall *call) {
        call.answersSoon = YES;
        static HttpSession *session;
        static dispatch_once_t once;
        dispatch_once(&once, ^{ session = [[HttpSession alloc] init]; });
        [session fetch:call];
    });
}
