// Streaming downloads (with resume) and uploads with progress. Wire formats: examples/host/transfers.blood.
#import "PhoneFiles.h"
#import "PhoneServices.h"
#import <stdlib.h>

static NSString *transferReasonFor(NSError *error) {
    if ([error.domain isEqual:NSURLErrorDomain]) {
        switch (error.code) {
            case NSURLErrorCancelled: return @"cancelled";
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

static BOOL isHttpUrl(NSURL *url) {
    return url.host.length > 0 &&
        ([url.scheme.lowercaseString isEqualToString:@"https"] || [url.scheme.lowercaseString isEqualToString:@"http"]);
}

static int64_t parseContentRangeTotal(NSString *header) {
    if (!header.length) return -1;
    NSRange slash = [header rangeOfString:@"/"];
    if (slash.location == NSNotFound) return -1;
    NSString *tail = [header substringFromIndex:slash.location + 1];
    if ([tail isEqualToString:@"*"]) return -1;
    long long v = strtoll(tail.UTF8String, NULL, 10);
    return v >= 0 ? (int64_t)v : -1;
}

@interface VenuleTransfer : NSObject
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic) BOOL isUpload;
@property(nonatomic) BOOL tooLarge;
@property(nonatomic) BOOL cancelled;
@property(nonatomic) BOOL retried416;
@property(nonatomic) BOOL writeBody;
@property(nonatomic) uint64_t limit;
@property(nonatomic) uint64_t doneBytes;
@property(nonatomic) int64_t totalBytes;
@property(nonatomic) uint64_t resumeOffset;
@property(nonatomic) NSTimeInterval lastProgress;
@property(nonatomic, copy) NSString *fileName;
@property(nonatomic, strong) NSURL *destURL;
@property(nonatomic, strong) NSURL *partURL;
@property(nonatomic, strong) NSURL *metaURL;
@property(nonatomic, strong) NSFileHandle *fileHandle;
@property(nonatomic, strong) NSMutableData *responseBody;
@property(nonatomic, strong) NSMutableURLRequest *baseRequest;
@property(nonatomic, copy) NSString *ioError;
@end
@implementation VenuleTransfer
@end

@interface VenuleTransferSession : NSObject <NSURLSessionDataDelegate>
@end

@implementation VenuleTransferSession {
    NSURLSession *_session;
    NSMutableDictionary<NSNumber *, VenuleTransfer *> *_tasks; // Only touched on _queue.
    NSOperationQueue *_queue;
}

- (instancetype)init {
    self = [super init];
    _tasks = [NSMutableDictionary dictionary];
    _queue = [[NSOperationQueue alloc] init];
    _queue.maxConcurrentOperationCount = 1;
    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.HTTPCookieStorage = nil;
    config.URLCache = nil;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:_queue];
    return self;
}

- (void)startDownloadTask:(VenuleTransfer *)tr {
    NSMutableURLRequest *req = [tr.baseRequest mutableCopy];
    NSFileManager *fm = NSFileManager.defaultManager;
    NSDictionary *attrs = [fm attributesOfItemAtPath:tr.partURL.path error:nil];
    uint64_t existing = attrs ? [attrs[NSFileSize] unsignedLongLongValue] : 0;
    if (existing > tr.limit) {
        [fm removeItemAtURL:tr.partURL error:nil];
        [fm removeItemAtURL:tr.metaURL error:nil];
        existing = 0;
    }
    tr.resumeOffset = existing;
    tr.doneBytes = existing;
    tr.totalBytes = -1;
    tr.writeBody = NO;
    if (existing > 0) {
        [req setValue:[NSString stringWithFormat:@"bytes=%llu-", existing] forHTTPHeaderField:@"Range"];
        NSString *validator = [NSString stringWithContentsOfURL:tr.metaURL encoding:NSUTF8StringEncoding error:nil];
        if (validator.length) [req setValue:validator forHTTPHeaderField:@"If-Range"];
    }
    NSURLSessionDataTask *task = [_session dataTaskWithRequest:req];
    _tasks[@(task.taskIdentifier)] = tr;
    __weak VenuleTransferSession *weakSelf = self;
    __weak VenuleTransfer *weakTr = tr;
    tr.call.onCancel = ^{
        VenuleTransfer *s = weakTr;
        if (s) [weakSelf cancelTask:task transfer:s];
    };
    [task resume];
}

- (void)cancelTask:(NSURLSessionTask *)task transfer:(VenuleTransfer *)tr {
    [_queue addOperationWithBlock:^{
        tr.cancelled = YES;
        [task cancel];
    }];
}

- (void)download:(PhoneCall *)call {
    NSURL *url = [NSURL URLWithString:[call arg:0]];
    if (!isHttpUrl(url)) { [call failWithReason:@"bad-url"]; return; }
    NSString *name = [call arg:1];
    if (!PhoneValidFileName(name)) { [call failWithReason:@"invalid file name"]; return; }

    double timeoutSec = [call arg:2].doubleValue / 1000.0;
    if (timeoutSec <= 0) timeoutSec = 30.0;
    unsigned long long maxBytes = strtoull([call arg:3].UTF8String, NULL, 10);
    if (maxBytes == 0) maxBytes = 268435456ull;

    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"GET";
    req.timeoutInterval = timeoutSec;
    for (NSUInteger i = 4; i + 1 < call.args.count; i += 2) {
        [req addValue:call.args[i + 1] forHTTPHeaderField:call.args[i]];
    }

    NSURL *dir = PhoneFilesDirectory();
    VenuleTransfer *tr = [[VenuleTransfer alloc] init];
    tr.call = call;
    tr.isUpload = NO;
    tr.limit = maxBytes;
    tr.fileName = name;
    tr.destURL = [dir URLByAppendingPathComponent:name isDirectory:NO];
    tr.partURL = [dir URLByAppendingPathComponent:[name stringByAppendingString:@".part"] isDirectory:NO];
    tr.metaURL = [dir URLByAppendingPathComponent:[name stringByAppendingString:@".part.meta"] isDirectory:NO];
    tr.baseRequest = req;

    [_queue addOperationWithBlock:^{ [self startDownloadTask:tr]; }];
}

- (void)upload:(PhoneCall *)call {
    NSString *method = [call arg:0];
    if (!method.length) method = @"POST";
    NSURL *url = [NSURL URLWithString:[call arg:1]];
    if (!isHttpUrl(url)) { [call failWithReason:@"bad-url"]; return; }
    NSString *name = [call arg:2];
    if (!PhoneValidFileName(name)) { [call failWithReason:@"invalid file name"]; return; }

    double timeoutSec = [call arg:3].doubleValue / 1000.0;
    if (timeoutSec <= 0) timeoutSec = 30.0;
    unsigned long long maxBody = strtoull([call arg:4].UTF8String, NULL, 10);
    if (maxBody == 0) maxBody = 16777216ull;

    [_queue addOperationWithBlock:^{
        NSURL *fileURL = PhoneStoredFileURL(name);
        if (!fileURL) { [call failWithReason:@"missing"]; return; }
        NSDictionary *attrs = [NSFileManager.defaultManager attributesOfItemAtPath:fileURL.path error:nil];
        uint64_t fileSize = attrs ? [attrs[NSFileSize] unsignedLongLongValue] : 0;

        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
        req.HTTPMethod = method;
        req.timeoutInterval = timeoutSec;
        for (NSUInteger i = 5; i + 1 < call.args.count; i += 2) {
            [req addValue:call.args[i + 1] forHTTPHeaderField:call.args[i]];
        }
        VenuleTransfer *tr = [[VenuleTransfer alloc] init];
        tr.call = call;
        tr.isUpload = YES;
        tr.limit = maxBody;
        tr.totalBytes = (int64_t)fileSize;
        tr.responseBody = [NSMutableData data];

        NSURLSessionUploadTask *task = [self->_session uploadTaskWithRequest:req fromFile:fileURL];
        self->_tasks[@(task.taskIdentifier)] = tr;
        __weak VenuleTransferSession *weakSelf = self;
        __weak VenuleTransfer *weakTr = tr;
        call.onCancel = ^{
            VenuleTransfer *s = weakTr;
            if (s) [weakSelf cancelTask:task transfer:s];
        };
        [task resume];
    }];
}

- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)task
didReceiveResponse:(NSURLResponse *)response
 completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler {
    (void)session;
    VenuleTransfer *tr = _tasks[@(task.taskIdentifier)];
    if (!tr || tr.isUpload) { completionHandler(NSURLSessionResponseAllow); return; }

    NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
    NSInteger status = http.statusCode;

    if (status == 416 && tr.resumeOffset > 0 && !tr.retried416) {
        tr.retried416 = YES;
        [NSFileManager.defaultManager removeItemAtURL:tr.partURL error:nil];
        [NSFileManager.defaultManager removeItemAtURL:tr.metaURL error:nil];
        completionHandler(NSURLSessionResponseCancel);
        return;
    }

    if (status < 200 || status >= 300) {
        tr.writeBody = NO;
        completionHandler(NSURLSessionResponseCancel);
        return;
    }

    BOOL resuming = (status == 206 && tr.resumeOffset > 0);
    if (resuming) {
        int64_t fromRange = parseContentRangeTotal([http valueForHTTPHeaderField:@"Content-Range"]);
        if (fromRange >= 0) tr.totalBytes = fromRange;
        else if (response.expectedContentLength >= 0) tr.totalBytes = (int64_t)tr.resumeOffset + response.expectedContentLength;
        else tr.totalBytes = -1;
        tr.doneBytes = tr.resumeOffset;
    } else {
        tr.resumeOffset = 0;
        tr.doneBytes = 0;
        tr.totalBytes = response.expectedContentLength >= 0 ? response.expectedContentLength : -1;
    }

    if (tr.totalBytes > 0 && (uint64_t)tr.totalBytes > tr.limit) {
        tr.tooLarge = YES;
        [NSFileManager.defaultManager removeItemAtURL:tr.partURL error:nil];
        [NSFileManager.defaultManager removeItemAtURL:tr.metaURL error:nil];
        completionHandler(NSURLSessionResponseCancel);
        return;
    }

    NSString *validator = [http valueForHTTPHeaderField:@"ETag"] ?: [http valueForHTTPHeaderField:@"Last-Modified"];
    if (validator.length) [validator writeToURL:tr.metaURL atomically:YES encoding:NSUTF8StringEncoding error:nil];

    NSFileManager *fm = NSFileManager.defaultManager;
    if (!resuming || ![fm fileExistsAtPath:tr.partURL.path]) {
        [fm createFileAtPath:tr.partURL.path contents:nil attributes:nil];
    }
    NSError *openErr = nil;
    NSFileHandle *handle = [NSFileHandle fileHandleForWritingToURL:tr.partURL error:&openErr];
    if (!handle) {
        tr.ioError = openErr.localizedDescription ?: @"could not open file";
        completionHandler(NSURLSessionResponseCancel);
        return;
    }
    if (resuming) {
        [handle seekToEndReturningOffset:NULL error:&openErr];
    } else {
        [handle truncateAtOffset:0 error:&openErr];
    }
    if (openErr) {
        [handle closeAndReturnError:nil];
        tr.ioError = openErr.localizedDescription ?: @"could not prepare file";
        completionHandler(NSURLSessionResponseCancel);
        return;
    }
    tr.fileHandle = handle;
    tr.writeBody = YES;
    tr.lastProgress = CACurrentMediaTime();
    if (resuming) {
        [tr.call sendValues:@[@"progress", @(tr.doneBytes).stringValue, @(tr.totalBytes).stringValue] body:nil];
    }
    completionHandler(NSURLSessionResponseAllow);
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
   didSendBodyData:(int64_t)bytesSent
    totalBytesSent:(int64_t)totalBytesSent
totalBytesExpectedToSend:(int64_t)totalBytesExpectedToSend {
    (void)session; (void)bytesSent;
    VenuleTransfer *tr = _tasks[@(task.taskIdentifier)];
    if (!tr || !tr.isUpload) return;
    int64_t expected = totalBytesExpectedToSend > 0 ? totalBytesExpectedToSend : tr.totalBytes;
    NSTimeInterval now = CACurrentMediaTime();
    if (now - tr.lastProgress >= 0.1 || totalBytesSent >= expected) {
        tr.lastProgress = now;
        [tr.call sendValues:@[@"progress", @(totalBytesSent).stringValue, @(expected).stringValue] body:nil];
    }
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    (void)session;
    VenuleTransfer *tr = _tasks[@(task.taskIdentifier)];
    if (!tr) return;
    if (tr.isUpload) {
        if (tr.responseBody.length + data.length > tr.limit) {
            tr.tooLarge = YES;
            [task cancel];
        } else {
            [tr.responseBody appendData:data];
        }
        return;
    }
    if (!tr.writeBody || !tr.fileHandle) return;
    if (tr.doneBytes + data.length > tr.limit) {
        tr.tooLarge = YES;
        [tr.fileHandle closeAndReturnError:nil];
        tr.fileHandle = nil;
        [NSFileManager.defaultManager removeItemAtURL:tr.partURL error:nil];
        [NSFileManager.defaultManager removeItemAtURL:tr.metaURL error:nil];
        [task cancel];
        return;
    }
    NSError *writeErr = nil;
    if (![tr.fileHandle writeData:data error:&writeErr]) {
        tr.ioError = writeErr.localizedDescription ?: @"write failed";
        [task cancel];
        return;
    }
    tr.doneBytes += data.length;
    NSTimeInterval now = CACurrentMediaTime();
    if (now - tr.lastProgress >= 0.1) {
        tr.lastProgress = now;
        [tr.call sendValues:@[@"progress", @(tr.doneBytes).stringValue, @(tr.totalBytes).stringValue] body:nil];
    }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    (void)session;
    VenuleTransfer *tr = _tasks[@(task.taskIdentifier)];
    [_tasks removeObjectForKey:@(task.taskIdentifier)];
    if (!tr) return;

    if (tr.fileHandle) {
        [tr.fileHandle closeAndReturnError:nil];
        tr.fileHandle = nil;
    }

    if (tr.isUpload) {
        if (tr.tooLarge) { [tr.call failWithReason:@"too-large"]; return; }
        if (tr.cancelled) return;
        if (error) { [tr.call failWithReason:transferReasonFor(error)]; return; }
        NSHTTPURLResponse *http = (NSHTTPURLResponse *)task.response;
        NSMutableArray<NSString *> *values = [NSMutableArray arrayWithObjects:@"done", @(http.statusCode).stringValue, nil];
        [http.allHeaderFields enumerateKeysAndObjectsUsingBlock:^(id name, id value, BOOL *stop) {
            (void)stop;
            [values addObject:[name description]];
            [values addObject:[value description]];
        }];
        [tr.call replyWithValues:values body:tr.responseBody];
        return;
    }

    // Download completion.
    if (tr.retried416 && !tr.writeBody && !tr.cancelled) {
        // Retry once from byte 0 after 416 Range Not Satisfiable.
        tr.retried416 = NO;
        [self startDownloadTask:tr];
        return;
    }
    if (tr.tooLarge) { [tr.call failWithReason:@"too-large"]; return; }
    if (tr.ioError) { [tr.call failWithReason:tr.ioError]; return; }
    if (tr.cancelled) return; // Keeps .part file for resume.

    NSHTTPURLResponse *http = (NSHTTPURLResponse *)task.response;
    if (!tr.writeBody && http && (http.statusCode < 200 || http.statusCode >= 300)) {
        [tr.call replyWithValues:@[@"done", @(http.statusCode).stringValue, @"0", tr.fileName] body:nil];
        return;
    }
    if (error) { [tr.call failWithReason:transferReasonFor(error)]; return; } // Keeps .part file for resume.

    NSError *moveErr = nil;
    NSFileManager *fm = NSFileManager.defaultManager;
    [fm removeItemAtURL:tr.destURL error:nil];
    if (![fm moveItemAtURL:tr.partURL toURL:tr.destURL error:&moveErr]) {
        [tr.call failWithReason:moveErr.localizedDescription ?: @"could not finalize download"];
        return;
    }
    [fm removeItemAtURL:tr.metaURL error:nil];
    [tr.call replyWithValues:@[
        @"done",
        @(http ? http.statusCode : 200).stringValue,
        @(tr.doneBytes).stringValue,
        tr.fileName,
    ] body:nil];
}
@end

static VenuleTransferSession *sharedTransfers(void) {
    static VenuleTransferSession *session;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ session = [[VenuleTransferSession alloc] init]; });
    return session;
}

__attribute__((constructor)) static void registerTransfers(void) {
    PhoneRegister(@"transfers.download", ^(PhoneCall *call) { [sharedTransfers() download:call]; });
    PhoneRegister(@"transfers.upload", ^(PhoneCall *call) { [sharedTransfers() upload:call]; });
}
