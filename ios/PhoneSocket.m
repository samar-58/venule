// WebSocket through NSURLSessionWebSocketTask. Wire format: framework/core/socket.blood.
#import "PhoneServices.h"
#import <errno.h>

static const NSUInteger kMaxSocketMessageBytes = 16u * 1024u * 1024u;

static BOOL isLocalHost(NSString *host) {
    NSString *lower = host.lowercaseString;
    return [lower isEqualToString:@"localhost"] || [lower isEqualToString:@"127.0.0.1"] ||
           [lower isEqualToString:@"::1"] || [lower isEqualToString:@"[::1]"];
}

/// Mirrors ATS so plain ws:// is refused unless Info.plist opts in, matching http.blood.
static BOOL cleartextAllowedForHost(NSString *host) {
    NSDictionary *ats = NSBundle.mainBundle.infoDictionary[@"NSAppTransportSecurity"];
    if (![ats isKindOfClass:NSDictionary.class]) return NO;
    if ([ats[@"NSAllowsArbitraryLoads"] boolValue]) return YES;
    if ([ats[@"NSAllowsLocalNetworking"] boolValue] && isLocalHost(host)) return YES;
    NSDictionary *domains = ats[@"NSExceptionDomains"];
    if (![domains isKindOfClass:NSDictionary.class]) return NO;
    NSString *lowerHost = host.lowercaseString;
    for (NSString *domain in domains) {
        NSDictionary *entry = domains[domain];
        if (![entry isKindOfClass:NSDictionary.class]) continue;
        NSString *lowerDomain = domain.lowercaseString;
        BOOL exact = [lowerHost isEqualToString:lowerDomain];
        BOOL sub = [entry[@"NSIncludesSubdomains"] boolValue] &&
                   [lowerHost hasSuffix:[@"." stringByAppendingString:lowerDomain]];
        if ((exact || sub) && [entry[@"NSExceptionAllowsInsecureHTTPLoads"] boolValue]) return YES;
    }
    return NO;
}

static NSString *socketReasonFor(NSError *error) {
    if ([error.domain isEqual:NSPOSIXErrorDomain] && error.code == EMSGSIZE) return @"too-large";
    if ([error.domain isEqual:NSURLErrorDomain]) {
        switch (error.code) {
            case NSURLErrorTimedOut: return @"timeout";
            case NSURLErrorBadURL: case NSURLErrorUnsupportedURL: return @"bad-url";
            case NSURLErrorCannotFindHost: case NSURLErrorDNSLookupFailed: case NSURLErrorCannotConnectToHost:
            case NSURLErrorNetworkConnectionLost: case NSURLErrorNotConnectedToInternet: return @"unreachable";
            case NSURLErrorSecureConnectionFailed: case NSURLErrorServerCertificateHasBadDate:
            case NSURLErrorServerCertificateUntrusted: case NSURLErrorServerCertificateHasUnknownRoot:
            case NSURLErrorServerCertificateNotYetValid:
            case NSURLErrorAppTransportSecurityRequiresSecureConnection: return @"tls";
        }
    }
    return [@"failed: " stringByAppendingString:error.localizedDescription ?: @"socket error"];
}

@interface VenuleSocketEntry : NSObject
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, strong) NSURLSessionWebSocketTask *task;
@property(nonatomic, copy) NSString *socketId;
@property(nonatomic) BOOL closed;
@end

@implementation VenuleSocketEntry
@end

@interface VenuleSocketSession : NSObject <NSURLSessionWebSocketDelegate>
@end

@implementation VenuleSocketSession {
    NSURLSession *_session;
    NSOperationQueue *_queue;
    NSMutableDictionary<NSNumber *, VenuleSocketEntry *> *_byTask; // Only touched on _queue.
    NSMutableDictionary<NSString *, VenuleSocketEntry *> *_byId;   // Only touched on _queue.
}

- (instancetype)init {
    self = [super init];
    _byTask = [NSMutableDictionary dictionary];
    _byId = [NSMutableDictionary dictionary];
    _queue = [[NSOperationQueue alloc] init];
    _queue.maxConcurrentOperationCount = 1;
    NSURLSessionConfiguration *configuration = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    configuration.HTTPCookieStorage = nil;
    configuration.URLCache = nil;
    _session = [NSURLSession sessionWithConfiguration:configuration delegate:self delegateQueue:_queue];
    return self;
}

- (void)removeEntry:(VenuleSocketEntry *)entry {
    [_byTask removeObjectForKey:@(entry.task.taskIdentifier)];
    if (_byId[entry.socketId] == entry) [_byId removeObjectForKey:entry.socketId];
}

- (void)open:(PhoneCall *)call {
    NSString *socketId = [call arg:0];
    NSURL *url = [NSURL URLWithString:[call arg:1]];
    NSString *scheme = url.scheme.lowercaseString;
    if (!url.host.length || !([scheme isEqualToString:@"wss"] || [scheme isEqualToString:@"ws"])) {
        [call failWithReason:@"bad-url"];
        return;
    }
    if ([scheme isEqualToString:@"ws"] && !cleartextAllowedForHost(url.host)) {
        [call failWithReason:@"tls"];
        return;
    }
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    request.timeoutInterval = 15.0;
    for (NSUInteger i = 2; i + 1 < call.args.count; i += 2) {
        [request addValue:call.args[i + 1] forHTTPHeaderField:call.args[i]];
    }
    NSURLSessionWebSocketTask *task = [_session webSocketTaskWithRequest:request];
    task.maximumMessageSize = (NSInteger)kMaxSocketMessageBytes;

    VenuleSocketEntry *entry = [[VenuleSocketEntry alloc] init];
    entry.call = call;
    entry.task = task;
    entry.socketId = socketId;

    __weak VenuleSocketSession *weakSelf = self;
    call.onCancel = ^{
        VenuleSocketSession *strongSelf = weakSelf;
        if (!strongSelf) return;
        [strongSelf->_queue addOperationWithBlock:^{
            if (entry.closed) return;
            entry.closed = YES;
            [strongSelf removeEntry:entry];
            [entry.task cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
        }];
    };

    [_queue addOperationWithBlock:^{
        VenuleSocketEntry *previous = self->_byId[socketId];
        if (previous) {
            previous.closed = YES;
            [self removeEntry:previous];
            [previous.task cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
        }
        self->_byTask[@(task.taskIdentifier)] = entry;
        self->_byId[socketId] = entry;
        [task resume];
    }];
}

- (void)receiveNext:(VenuleSocketEntry *)entry {
    __weak VenuleSocketSession *weakSelf = self;
    [entry.task receiveMessageWithCompletionHandler:^(NSURLSessionWebSocketMessage *message, NSError *error) {
        VenuleSocketSession *strongSelf = weakSelf;
        if (!strongSelf) return;
        [strongSelf->_queue addOperationWithBlock:^{
            if (entry.closed) return;
            if (error) {
                if ([error.domain isEqual:NSPOSIXErrorDomain] && error.code == EMSGSIZE) {
                    entry.closed = YES;
                    [strongSelf removeEntry:entry];
                    [entry.task cancelWithCloseCode:NSURLSessionWebSocketCloseCodeMessageTooBig reason:nil];
                    [entry.call failWithReason:@"too-large"];
                } else if (entry.task.state == NSURLSessionTaskStateRunning) {
                    [entry.task cancel];
                }
                return;
            }
            if (message.type == NSURLSessionWebSocketMessageTypeString) {
                [entry.call sendValues:@[@"text", message.string ?: @""] body:nil];
            } else if (message.type == NSURLSessionWebSocketMessageTypeData) {
                [entry.call sendValues:@[@"binary"] body:message.data ?: [NSData data]];
            }
            [strongSelf receiveNext:entry];
        }];
    }];
}

- (void)sendText:(PhoneCall *)call {
    NSString *socketId = [call arg:0];
    NSString *text = [call arg:1];
    if ([text lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > kMaxSocketMessageBytes) {
        [call failWithReason:@"too-large"];
        return;
    }
    NSURLSessionWebSocketMessage *message = [[NSURLSessionWebSocketMessage alloc] initWithString:text];
    [_queue addOperationWithBlock:^{
        VenuleSocketEntry *entry = self->_byId[socketId];
        if (!entry || entry.closed) { [call failWithReason:@"closed"]; return; }
        [entry.task sendMessage:message completionHandler:^(NSError *error) {
            if (error) [call failWithReason:socketReasonFor(error)];
            else [call replyWithValues:@[] body:nil];
        }];
    }];
}

- (void)sendBytes:(PhoneCall *)call {
    NSString *socketId = [call arg:0];
    NSData *data = call.body ?: [NSData data];
    if (data.length > kMaxSocketMessageBytes) {
        [call failWithReason:@"too-large"];
        return;
    }
    NSURLSessionWebSocketMessage *message = [[NSURLSessionWebSocketMessage alloc] initWithData:data];
    [_queue addOperationWithBlock:^{
        VenuleSocketEntry *entry = self->_byId[socketId];
        if (!entry || entry.closed) { [call failWithReason:@"closed"]; return; }
        [entry.task sendMessage:message completionHandler:^(NSError *error) {
            if (error) [call failWithReason:socketReasonFor(error)];
            else [call replyWithValues:@[] body:nil];
        }];
    }];
}

- (void)URLSession:(NSURLSession *)session webSocketTask:(NSURLSessionWebSocketTask *)task didOpenWithProtocol:(NSString *)protocol {
    (void)session; (void)protocol;
    VenuleSocketEntry *entry = _byTask[@(task.taskIdentifier)];
    if (!entry || entry.closed) return;
    [entry.call sendValues:@[@"opened"] body:nil];
    [self receiveNext:entry];
}

- (void)URLSession:(NSURLSession *)session webSocketTask:(NSURLSessionWebSocketTask *)task
    didCloseWithCode:(NSURLSessionWebSocketCloseCode)closeCode reason:(NSData *)reason {
    (void)session;
    VenuleSocketEntry *entry = _byTask[@(task.taskIdentifier)];
    if (!entry || entry.closed) return;
    entry.closed = YES;
    [self removeEntry:entry];
    NSString *reasonStr = reason.length
        ? ([[NSString alloc] initWithData:reason encoding:NSUTF8StringEncoding] ?: @"")
        : @"";
    NSInteger code = closeCode == NSURLSessionWebSocketCloseCodeInvalid ? 1005 : (NSInteger)closeCode;
    [entry.call replyWithValues:@[@"closed", @(code).stringValue, reasonStr] body:nil];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    (void)session;
    VenuleSocketEntry *entry = _byTask[@(task.taskIdentifier)];
    if (!entry) return;
    [self removeEntry:entry];
    if (entry.closed) return;
    entry.closed = YES;
    if (error) [entry.call failWithReason:socketReasonFor(error)];
    else [entry.call replyWithValues:@[@"closed", @"1005", @""] body:nil];
}
@end

static VenuleSocketSession *sharedSocketSession(void) {
    static VenuleSocketSession *session;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ session = [[VenuleSocketSession alloc] init]; });
    return session;
}

__attribute__((constructor)) static void registerSocketService(void) {
    PhoneRegister(@"socket.open", ^(PhoneCall *call) { [sharedSocketSession() open:call]; });
    PhoneRegister(@"socket.send_text", ^(PhoneCall *call) { [sharedSocketSession() sendText:call]; });
    PhoneRegister(@"socket.send_bytes", ^(PhoneCall *call) { [sharedSocketSession() sendBytes:call]; });
}
