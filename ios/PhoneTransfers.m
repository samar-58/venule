// Streaming downloads (with resume) and uploads, both foreground and background URLSession.
// Wire formats: framework/core/transfers.blood.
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

static BOOL isValidTransferId(NSString *tid) {
    if (!PhoneValidFileName(tid)) return NO;
    return [tid lengthOfBytesUsingEncoding:NSUTF8StringEncoding] <= 120;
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

// ---- Foreground streaming transfers -------------------------------------------------------------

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
    // Without a validator nothing says that the rest still belongs to this part.
    NSString *validator = [NSString stringWithContentsOfURL:tr.metaURL encoding:NSUTF8StringEncoding error:nil];
    if (existing > tr.limit || !validator.length) {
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
        [req setValue:validator forHTTPHeaderField:@"If-Range"];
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
    // Ranges and lengths count compressed bytes, but the part on disk is what they unpack to.
    [req setValue:@"identity" forHTTPHeaderField:@"Accept-Encoding"];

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

    [_queue addOperationWithBlock:^{
        for (VenuleTransfer *other in self->_tasks.allValues) {
            if (other.isUpload || other.cancelled || ![other.fileName isEqualToString:name]) continue;
            [call failWithReason:@"already running"]; // Both would write the same part.
            return;
        }
        [self startDownloadTask:tr];
    }];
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
    else [NSFileManager.defaultManager removeItemAtURL:tr.metaURL error:nil];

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
    if (!tr.writeBody || !tr.fileHandle || tr.cancelled) return; // Once cancelled, the part may be another's.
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

    if (tr.retried416 && !tr.writeBody && !tr.cancelled) {
        tr.retried416 = NO;
        [self startDownloadTask:tr];
        return;
    }
    if (tr.tooLarge) { [tr.call failWithReason:@"too-large"]; return; }
    if (tr.ioError) { [tr.call failWithReason:tr.ioError]; return; }
    if (tr.cancelled) return;

    NSHTTPURLResponse *http = (NSHTTPURLResponse *)task.response;
    if (!tr.writeBody && http && (http.statusCode < 200 || http.statusCode >= 300)) {
        [tr.call replyWithValues:@[@"done", @(http.statusCode).stringValue, @"0", tr.fileName] body:nil];
        return;
    }
    if (error) { [tr.call failWithReason:transferReasonFor(error)]; return; }

    NSFileManager *fm = NSFileManager.defaultManager;
    if (rename(tr.partURL.fileSystemRepresentation, tr.destURL.fileSystemRepresentation) != 0) { // Keeps the old file if it fails.
        [tr.call failWithReason:@"could not finalize download"];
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

// ---- Background URLSession transfers ------------------------------------------------------------

/// Set once the app has asked to hear of transfers, which is what it is then started for.
static NSString *const kWatched = @"venule.transfers.watched";
static const uint64_t kMaxPersistedUploadResponse = 65536ull;

@interface VenuleBgTransferManager : NSObject <NSURLSessionDownloadDelegate, NSURLSessionDataDelegate>
- (void)prepareIfNeeded;
- (void)handleBackgroundSession:(NSString *)identifier completionHandler:(void (^)(void))handler;
- (void)bgDownload:(PhoneCall *)call;
- (void)bgUpload:(PhoneCall *)call;
- (void)bgWatch:(PhoneCall *)call;
- (void)bgList:(PhoneCall *)call;
- (void)bgCancel:(PhoneCall *)call;
- (void)bgClear:(PhoneCall *)call;
@end

@implementation VenuleBgTransferManager {
    NSURLSession *_session;
    NSOperationQueue *_queue;
    NSMutableDictionary<NSString *, NSMutableDictionary<NSString *, id> *> *_records; // Guarded by _queue.
    NSMutableDictionary<NSString *, NSMutableData *> *_uploadBuffers; // Guarded by _queue.
    NSMutableDictionary<NSString *, NSNumber *> *_lastProgressAt; // Guarded by _queue.
    NSMutableArray<PhoneCall *> *_watchers; // Guarded by _queue.
    void (^_systemCompletion)(void); // Guarded by _queue.
}

- (instancetype)init {
    self = [super init];
    _queue = [[NSOperationQueue alloc] init];
    _queue.maxConcurrentOperationCount = 1;
    _records = [NSMutableDictionary dictionary];
    _uploadBuffers = [NSMutableDictionary dictionary];
    _lastProgressAt = [NSMutableDictionary dictionary];
    _watchers = [NSMutableArray array];
    [self loadIndexSync];
    return self;
}

- (NSString *)sessionIdentifier {
    NSString *bundle = NSBundle.mainBundle.bundleIdentifier;
    return [NSString stringWithFormat:@"%@.venule.transfers", bundle.length ? bundle : @"dev.venule"];
}

- (NSURL *)rootDirectory {
    NSURL *support = [NSFileManager.defaultManager URLForDirectory:NSApplicationSupportDirectory
                                                          inDomain:NSUserDomainMask
                                                 appropriateForURL:nil
                                                            create:YES
                                                             error:nil];
    NSURL *dir = [support URLByAppendingPathComponent:@"venule-bg-transfers" isDirectory:YES];
    [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return dir;
}

- (NSURL *)indexURL { return [[self rootDirectory] URLByAppendingPathComponent:@"index.json" isDirectory:NO]; }

- (NSURL *)uploadsDirectory {
    NSURL *dir = [[self rootDirectory] URLByAppendingPathComponent:@"uploads" isDirectory:YES];
    [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return dir;
}

- (NSURL *)responsesDirectory {
    NSURL *dir = [[self rootDirectory] URLByAppendingPathComponent:@"responses" isDirectory:YES];
    [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return dir;
}

- (NSURL *)stagedUploadURLForId:(NSString *)tid {
    return [[self uploadsDirectory] URLByAppendingPathComponent:[tid stringByAppendingString:@".up"] isDirectory:NO];
}

- (NSURL *)responseBodyURLForId:(NSString *)tid {
    return [[self responsesDirectory] URLByAppendingPathComponent:[tid stringByAppendingString:@".body"] isDirectory:NO];
}

- (void)loadIndexSync {
    NSData *data = [NSData dataWithContentsOfURL:[self indexURL]];
    if (!data.length) return;
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![obj isKindOfClass:[NSDictionary class]]) return;
    for (id key in (NSDictionary *)obj) {
        id val = ((NSDictionary *)obj)[key];
        if ([key isKindOfClass:[NSString class]] && [val isKindOfClass:[NSDictionary class]]) {
            _records[(NSString *)key] = [(NSDictionary *)val mutableCopy];
        }
    }
}

- (void)saveIndexLocked {
    NSData *data = [NSJSONSerialization dataWithJSONObject:_records options:0 error:nil];
    if (data) [data writeToURL:[self indexURL] atomically:YES];
}

/// The record of a task, or nil once its id has been used again for another transfer.
- (NSMutableDictionary<NSString *, id> *)recordOf:(NSURLSessionTask *)task {
    NSMutableDictionary<NSString *, id> *rec = task.taskDescription.length ? _records[task.taskDescription] : nil;
    NSNumber *own = rec[@"task"]; // Missing in one an earlier version of the app started.
    return !own || own.unsignedIntegerValue == task.taskIdentifier ? rec : nil;
}

- (NSURLSession *)ensureSessionLocked {
    if (_session) return _session;
    NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration backgroundSessionConfigurationWithIdentifier:[self sessionIdentifier]];
    cfg.sessionSendsLaunchEvents = YES;
    cfg.discretionary = NO;
    cfg.HTTPCookieStorage = nil;
    cfg.URLCache = nil;
    _session = [NSURLSession sessionWithConfiguration:cfg delegate:self delegateQueue:_queue];
    return _session;
}

- (BOOL)hasActiveRecordsLocked {
    for (NSDictionary *rec in _records.allValues) {
        NSString *st = rec[@"state"];
        if ([st isEqualToString:@"queued"] || [st isEqualToString:@"running"]) return YES;
    }
    return NO;
}

- (void)prepareIfNeeded {
    [_queue addOperationWithBlock:^{
        if ([self hasActiveRecordsLocked]) (void)[self ensureSessionLocked];
    }];
}

- (void)handleBackgroundSession:(NSString *)identifier completionHandler:(void (^)(void))handler {
    if (![identifier isEqualToString:[self sessionIdentifier]]) {
        if (handler) dispatch_async(dispatch_get_main_queue(), handler);
        return;
    }
    [_queue addOperationWithBlock:^{
        self->_systemCompletion = [handler copy];
        (void)[self ensureSessionLocked];
    }];
}

- (NSArray<NSString *> *)eventValuesForRecord:(NSDictionary *)rec {
    NSString *state = rec[@"state"] ?: @"failed";
    NSString *tid = rec[@"id"] ?: @"";
    NSString *kind = rec[@"kind"] ?: @"download";
    NSString *name = rec[@"name"] ?: @"";
    if ([state isEqualToString:@"queued"]) {
        return @[@"queued", tid, kind, name];
    } else if ([state isEqualToString:@"running"]) {
        long long done = [rec[@"doneBytes"] longLongValue];
        long long total = rec[@"totalBytes"] ? [rec[@"totalBytes"] longLongValue] : -1;
        return @[@"running", tid, kind, name, @(done).stringValue, @(total).stringValue];
    } else if ([state isEqualToString:@"done"]) {
        long long status = [rec[@"status"] longLongValue];
        long long bytes = [rec[@"bytes"] longLongValue];
        return @[@"done", tid, kind, name, @(status).stringValue, @(bytes).stringValue];
    } else if ([state isEqualToString:@"cancelled"]) {
        return @[@"cancelled", tid, kind, name];
    }
    NSString *err = rec[@"error"] ?: @"failed";
    return @[@"failed", tid, kind, name, err];
}

- (NSData *)responseBodyForRecord:(NSDictionary *)rec {
    if (![rec[@"state"] isEqualToString:@"done"] || ![rec[@"kind"] isEqualToString:@"upload"]) return nil;
    NSString *tid = rec[@"id"];
    if (!tid.length) return nil;
    return [NSData dataWithContentsOfURL:[self responseBodyURLForId:tid]];
}

- (void)notifyWatchersLocked:(NSDictionary *)rec {
    if (!_watchers.count) return;
    NSArray<NSString *> *values = [self eventValuesForRecord:rec];
    NSData *body = [self responseBodyForRecord:rec];
    for (PhoneCall *watcher in [_watchers copy]) {
        [watcher sendValues:values body:body];
    }
}

/// Detects active records whose URLSession tasks disappeared (e.g., after a user force-quit).
- (void)reconcileMissingTasksThen:(void (^)(void))done {
    if (![self hasActiveRecordsLocked]) { done(); return; }
    NSURLSession *session = [self ensureSessionLocked];
    [session getAllTasksWithCompletionHandler:^(NSArray<__kindof NSURLSessionTask *> *tasks) {
        [self->_queue addOperationWithBlock:^{
            NSMutableSet<NSString *> *live = [NSMutableSet set];
            for (NSURLSessionTask *t in tasks) {
                if ([self recordOf:t]) [live addObject:t.taskDescription];
            }
            NSTimeInterval now = NSDate.date.timeIntervalSince1970;
            BOOL changed = NO;
            for (NSString *tid in [self->_records.allKeys copy]) {
                NSMutableDictionary *rec = self->_records[tid];
                NSString *st = rec[@"state"];
                if (![st isEqualToString:@"queued"] && ![st isEqualToString:@"running"]) continue;
                double created = [rec[@"createdAt"] doubleValue];
                if (![live containsObject:tid] && now - created > 2.0) {
                    rec[@"state"] = @"failed";
                    rec[@"error"] = @"cancelled";
                    [NSFileManager.defaultManager removeItemAtURL:[self stagedUploadURLForId:tid] error:nil];
                    changed = YES;
                }
            }
            if (changed) [self saveIndexLocked];
            done();
        }];
    }];
}

- (void)bgDownload:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    if (!isValidTransferId(tid)) { [call failWithReason:@"invalid transfer id"]; return; }
    NSURL *url = [NSURL URLWithString:[call arg:1]];
    if (!isHttpUrl(url)) { [call failWithReason:@"bad-url"]; return; }
    NSString *name = [call arg:2];
    if (!PhoneValidFileName(name)) { [call failWithReason:@"invalid file name"]; return; }
    unsigned long long maxBytes = strtoull([call arg:3].UTF8String, NULL, 10);
    if (maxBytes == 0) maxBytes = 268435456ull;
    BOOL wifiOnly = [[call arg:4] isEqualToString:@"true"];

    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"GET";
    if (wifiOnly) {
        req.allowsCellularAccess = NO;
        req.allowsExpensiveNetworkAccess = NO;
    }
    for (NSUInteger i = 6; i + 1 < call.args.count; i += 2) {
        [req addValue:call.args[i + 1] forHTTPHeaderField:call.args[i]];
    }

    [_queue addOperationWithBlock:^{
        NSDictionary *existing = self->_records[tid];
        if (existing) {
            NSString *st = existing[@"state"];
            if ([st isEqualToString:@"queued"] || [st isEqualToString:@"running"]) {
                [call failWithReason:@"already running"];
                return;
            }
        }
        [NSFileManager.defaultManager removeItemAtURL:[self responseBodyURLForId:tid] error:nil];
        NSMutableDictionary *rec = [@{
            @"id": tid,
            @"kind": @"download",
            @"name": name,
            @"state": @"queued",
            @"maxBytes": @(maxBytes),
            @"doneBytes": @0,
            @"totalBytes": @(-1),
            @"createdAt": @(NSDate.date.timeIntervalSince1970),
        } mutableCopy];
        NSURLSession *session = [self ensureSessionLocked];
        NSURLSessionDownloadTask *task = [session downloadTaskWithRequest:req];
        task.taskDescription = tid;
        rec[@"task"] = @(task.taskIdentifier);
        self->_records[tid] = rec;
        [self saveIndexLocked];
        [task resume];

        [self notifyWatchersLocked:rec];
        [call replyWithValues:@[@"queued", tid] body:nil];
    }];
}

- (void)bgUpload:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    if (!isValidTransferId(tid)) { [call failWithReason:@"invalid transfer id"]; return; }
    NSString *method = [call arg:1];
    if (!method.length) method = @"POST";
    NSURL *url = [NSURL URLWithString:[call arg:2]];
    if (!isHttpUrl(url)) { [call failWithReason:@"bad-url"]; return; }
    NSString *name = [call arg:3];
    if (!PhoneValidFileName(name)) { [call failWithReason:@"invalid file name"]; return; }
    unsigned long long maxBody = strtoull([call arg:4].UTF8String, NULL, 10);
    if (maxBody == 0 || maxBody > kMaxPersistedUploadResponse) maxBody = kMaxPersistedUploadResponse;
    BOOL wifiOnly = [[call arg:5] isEqualToString:@"true"];

    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = method;
    if (wifiOnly) {
        req.allowsCellularAccess = NO;
        req.allowsExpensiveNetworkAccess = NO;
    }
    for (NSUInteger i = 7; i + 1 < call.args.count; i += 2) {
        [req addValue:call.args[i + 1] forHTTPHeaderField:call.args[i]];
    }

    [_queue addOperationWithBlock:^{
        NSDictionary *existing = self->_records[tid];
        if (existing) {
            NSString *st = existing[@"state"];
            if ([st isEqualToString:@"queued"] || [st isEqualToString:@"running"]) {
                [call failWithReason:@"already running"];
                return;
            }
        }
        NSURL *srcURL = PhoneStoredFileURL(name);
        if (!srcURL) { [call failWithReason:@"missing"]; return; }
        NSFileManager *fm = NSFileManager.defaultManager;
        NSURL *staged = [self stagedUploadURLForId:tid];
        [fm removeItemAtURL:staged error:nil];
        NSError *copyErr = nil;
        if (![fm copyItemAtURL:srcURL toURL:staged error:&copyErr]) {
            [call failWithReason:copyErr.localizedDescription ?: @"could not stage upload"];
            return;
        }
        [fm removeItemAtURL:[self responseBodyURLForId:tid] error:nil];
        NSDictionary *attrs = [fm attributesOfItemAtPath:staged.path error:nil];
        uint64_t fileSize = attrs ? [attrs[NSFileSize] unsignedLongLongValue] : 0;

        NSMutableDictionary *rec = [@{
            @"id": tid,
            @"kind": @"upload",
            @"name": name,
            @"state": @"queued",
            @"maxBody": @(maxBody),
            @"doneBytes": @0,
            @"totalBytes": @((long long)fileSize),
            @"createdAt": @(NSDate.date.timeIntervalSince1970),
        } mutableCopy];
        NSURLSession *session = [self ensureSessionLocked];
        NSURLSessionUploadTask *task = [session uploadTaskWithRequest:req fromFile:staged];
        task.taskDescription = tid;
        rec[@"task"] = @(task.taskIdentifier);
        self->_records[tid] = rec;
        self->_uploadBuffers[tid] = [NSMutableData data];
        [self saveIndexLocked];
        [task resume];

        [self notifyWatchersLocked:rec];
        [call replyWithValues:@[@"queued", tid] body:nil];
    }];
}

- (void)bgWatch:(PhoneCall *)call {
    [NSUserDefaults.standardUserDefaults setBool:YES forKey:kWatched];
    [_queue addOperationWithBlock:^{
        [self reconcileMissingTasksThen:^{
            [self->_watchers addObject:call];
            __weak VenuleBgTransferManager *weakSelf = self;
            __weak PhoneCall *weakCall = call;
            call.onCancel = ^{
                VenuleBgTransferManager *s = weakSelf;
                PhoneCall *c = weakCall;
                if (!s || !c) return;
                [s->_queue addOperationWithBlock:^{ [s->_watchers removeObject:c]; }];
            };
            NSArray<NSString *> *keys = [self->_records.allKeys sortedArrayUsingSelector:@selector(compare:)];
            for (NSString *tid in keys) {
                NSDictionary *rec = self->_records[tid];
                [call sendValues:[self eventValuesForRecord:rec] body:[self responseBodyForRecord:rec]];
            }
        }];
    }];
}

- (void)bgList:(PhoneCall *)call {
    [_queue addOperationWithBlock:^{
        [self reconcileMissingTasksThen:^{
            NSMutableArray<NSString *> *out = [NSMutableArray array];
            NSArray<NSString *> *keys = [self->_records.allKeys sortedArrayUsingSelector:@selector(compare:)];
            for (NSString *tid in keys) {
                NSDictionary *rec = self->_records[tid];
                NSString *state = rec[@"state"] ?: @"failed";
                NSString *kind = rec[@"kind"] ?: @"download";
                NSString *name = rec[@"name"] ?: @"";
                NSString *a = @"";
                NSString *b = @"";
                if ([state isEqualToString:@"queued"]) {
                    a = @"0"; b = @"-1";
                } else if ([state isEqualToString:@"running"]) {
                    a = @([rec[@"doneBytes"] longLongValue]).stringValue;
                    b = @(rec[@"totalBytes"] ? [rec[@"totalBytes"] longLongValue] : -1).stringValue;
                } else if ([state isEqualToString:@"done"]) {
                    a = @([rec[@"status"] longLongValue]).stringValue;
                    b = @([rec[@"bytes"] longLongValue]).stringValue;
                } else if ([state isEqualToString:@"failed"]) {
                    a = rec[@"error"] ?: @"failed";
                }
                [out addObjectsFromArray:@[state, tid, kind, name, a, b]];
            }
            [call replyWithValues:out body:nil];
        }];
    }];
}

- (void)bgCancel:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    if (!tid.length) { [call failWithReason:@"invalid transfer id"]; return; }
    [_queue addOperationWithBlock:^{
        NSMutableDictionary *rec = self->_records[tid];
        if (!rec) { [call failWithReason:@"not found"]; return; }
        NSString *st = rec[@"state"];
        if (![st isEqualToString:@"queued"] && ![st isEqualToString:@"running"]) {
            [call replyWithValues:@[] body:nil];
            return;
        }
        rec[@"state"] = @"cancelled";
        NSNumber *own = rec[@"task"]; // The app may start another with this id before the tasks are listed.
        [self->_uploadBuffers removeObjectForKey:tid];
        [NSFileManager.defaultManager removeItemAtURL:[self stagedUploadURLForId:tid] error:nil];
        [self saveIndexLocked];
        [self notifyWatchersLocked:rec];
        if (self->_session) {
            [self->_session getAllTasksWithCompletionHandler:^(NSArray<__kindof NSURLSessionTask *> *tasks) {
                for (NSURLSessionTask *t in tasks) {
                    if ([t.taskDescription isEqualToString:tid] && (!own || own.unsignedIntegerValue == t.taskIdentifier)) [t cancel];
                }
            }];
        }
        [call replyWithValues:@[] body:nil];
    }];
}

- (void)bgClear:(PhoneCall *)call {
    NSString *tid = [call arg:0];
    [_queue addOperationWithBlock:^{
        NSFileManager *fm = NSFileManager.defaultManager;
        if (!tid.length) {
            for (NSString *key in [self->_records.allKeys copy]) {
                NSString *st = self->_records[key][@"state"];
                if (![st isEqualToString:@"queued"] && ![st isEqualToString:@"running"]) {
                    [self->_records removeObjectForKey:key];
                    [fm removeItemAtURL:[self responseBodyURLForId:key] error:nil];
                }
            }
            [self saveIndexLocked];
            [call replyWithValues:@[] body:nil];
            return;
        }
        NSDictionary *rec = self->_records[tid];
        if (!rec) { [call failWithReason:@"not found"]; return; }
        NSString *st = rec[@"state"];
        if ([st isEqualToString:@"queued"] || [st isEqualToString:@"running"]) {
            [call failWithReason:@"transfer still active"];
            return;
        }
        [self->_records removeObjectForKey:tid];
        [fm removeItemAtURL:[self responseBodyURLForId:tid] error:nil];
        [self saveIndexLocked];
        [call replyWithValues:@[] body:nil];
    }];
}

// ---- NSURLSessionDownloadDelegate / NSURLSessionDataDelegate ------------------------------------

- (void)URLSession:(NSURLSession *)session
      downloadTask:(NSURLSessionDownloadTask *)downloadTask
      didWriteData:(int64_t)bytesWritten
 totalBytesWritten:(int64_t)totalBytesWritten
totalBytesExpectedToWrite:(int64_t)totalBytesExpectedToWrite {
    (void)session; (void)bytesWritten;
    NSString *tid = downloadTask.taskDescription;
    NSMutableDictionary *rec = [self recordOf:downloadTask];
    if (!rec || [rec[@"state"] isEqualToString:@"cancelled"]) return;
    uint64_t maxBytes = [rec[@"maxBytes"] unsignedLongLongValue];
    if (maxBytes > 0 && ((totalBytesExpectedToWrite > 0 && (uint64_t)totalBytesExpectedToWrite > maxBytes) ||
                         (totalBytesWritten > 0 && (uint64_t)totalBytesWritten > maxBytes))) {
        rec[@"state"] = @"failed";
        rec[@"error"] = @"too-large";
        [self saveIndexLocked];
        [self notifyWatchersLocked:rec];
        [downloadTask cancel];
        return;
    }
    rec[@"state"] = @"running";
    rec[@"doneBytes"] = @(totalBytesWritten);
    rec[@"totalBytes"] = @(totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : -1);
    NSTimeInterval now = CACurrentMediaTime();
    if (now - [_lastProgressAt[tid] doubleValue] >= 0.25) {
        _lastProgressAt[tid] = @(now);
        [self notifyWatchersLocked:rec];
    }
}

- (void)URLSession:(NSURLSession *)session
      downloadTask:(NSURLSessionDownloadTask *)downloadTask
didFinishDownloadingToURL:(NSURL *)location {
    (void)session;
    NSMutableDictionary *rec = [self recordOf:downloadTask];
    if (!rec || [rec[@"state"] isEqualToString:@"cancelled"] || [rec[@"state"] isEqualToString:@"failed"]) return;

    NSHTTPURLResponse *http = (NSHTTPURLResponse *)downloadTask.response;
    NSInteger status = http ? http.statusCode : 200;
    if (status < 200 || status >= 300) {
        rec[@"state"] = @"done";
        rec[@"status"] = @(status);
        rec[@"bytes"] = @0;
        [self saveIndexLocked];
        return;
    }

    NSFileManager *fm = NSFileManager.defaultManager;
    NSDictionary *attrs = [fm attributesOfItemAtPath:location.path error:nil];
    uint64_t fileSize = attrs ? [attrs[NSFileSize] unsignedLongLongValue] : 0;
    uint64_t maxBytes = [rec[@"maxBytes"] unsignedLongLongValue];
    if (maxBytes > 0 && fileSize > maxBytes) {
        rec[@"state"] = @"failed";
        rec[@"error"] = @"too-large";
        [self saveIndexLocked];
        return;
    }

    NSString *name = rec[@"name"];
    if (!PhoneValidFileName(name)) {
        rec[@"state"] = @"failed";
        rec[@"error"] = @"invalid file name";
        [self saveIndexLocked];
        return;
    }
    NSURL *dest = [PhoneFilesDirectory() URLByAppendingPathComponent:name isDirectory:NO];
    [fm removeItemAtURL:dest error:nil];
    NSError *moveErr = nil;
    if (![fm moveItemAtURL:location toURL:dest error:&moveErr]) {
        rec[@"state"] = @"failed";
        rec[@"error"] = moveErr.localizedDescription ?: @"could not finalize download";
        [self saveIndexLocked];
        return;
    }
    rec[@"state"] = @"done";
    rec[@"status"] = @(status);
    rec[@"bytes"] = @(fileSize);
    rec[@"doneBytes"] = @(fileSize);
    rec[@"totalBytes"] = @(fileSize);
    [self saveIndexLocked];
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
   didSendBodyData:(int64_t)bytesSent
    totalBytesSent:(int64_t)totalBytesSent
totalBytesExpectedToSend:(int64_t)totalBytesExpectedToSend {
    (void)session; (void)bytesSent;
    NSString *tid = task.taskDescription;
    NSMutableDictionary *rec = [self recordOf:task];
    if (!rec || ![rec[@"kind"] isEqualToString:@"upload"] || [rec[@"state"] isEqualToString:@"cancelled"]) return;
    rec[@"state"] = @"running";
    rec[@"doneBytes"] = @(totalBytesSent);
    if (totalBytesExpectedToSend > 0) rec[@"totalBytes"] = @(totalBytesExpectedToSend);
    NSTimeInterval now = CACurrentMediaTime();
    if (now - [_lastProgressAt[tid] doubleValue] >= 0.25 ||
        (totalBytesExpectedToSend > 0 && totalBytesSent >= totalBytesExpectedToSend)) {
        _lastProgressAt[tid] = @(now);
        [self notifyWatchersLocked:rec];
    }
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)dataTask didReceiveData:(NSData *)data {
    (void)session;
    NSString *tid = dataTask.taskDescription;
    NSMutableDictionary *rec = [self recordOf:dataTask];
    if (!rec || ![rec[@"kind"] isEqualToString:@"upload"]) return;
    uint64_t limit = [rec[@"maxBody"] unsignedLongLongValue];
    if (limit == 0 || limit > kMaxPersistedUploadResponse) limit = kMaxPersistedUploadResponse;
    NSMutableData *buf = _uploadBuffers[tid];
    if (!buf) {
        buf = [NSMutableData data];
        _uploadBuffers[tid] = buf;
    }
    if (buf.length < limit) {
        NSUInteger take = (NSUInteger)MIN((uint64_t)data.length, limit - buf.length);
        [buf appendBytes:data.bytes length:take];
    }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    (void)session;
    NSString *tid = task.taskDescription;
    NSMutableDictionary *rec = [self recordOf:task];
    if (!rec) return;
    NSData *respBody = _uploadBuffers[tid];
    [_uploadBuffers removeObjectForKey:tid];
    [_lastProgressAt removeObjectForKey:tid];
    [NSFileManager.defaultManager removeItemAtURL:[self stagedUploadURLForId:tid] error:nil];

    NSString *curState = rec[@"state"];
    if ([curState isEqualToString:@"cancelled"]) {
        [self notifyWatchersLocked:rec];
        return;
    }
    if ([curState isEqualToString:@"failed"]) {
        [self notifyWatchersLocked:rec];
        return;
    }
    if (error) {
        rec[@"state"] = @"failed";
        rec[@"error"] = transferReasonFor(error);
        [self saveIndexLocked];
        [self notifyWatchersLocked:rec];
        return;
    }
    if ([rec[@"kind"] isEqualToString:@"upload"]) {
        NSHTTPURLResponse *http = (NSHTTPURLResponse *)task.response;
        rec[@"state"] = @"done";
        rec[@"status"] = @(http ? http.statusCode : 200);
        rec[@"bytes"] = @(task.countOfBytesSent > 0 ? task.countOfBytesSent : [rec[@"doneBytes"] longLongValue]);
        if (respBody.length > 0) {
            [respBody writeToURL:[self responseBodyURLForId:tid] atomically:YES];
        }
        [self saveIndexLocked];
    }
    [self notifyWatchersLocked:rec];
}

- (void)URLSessionDidFinishEventsForBackgroundURLSession:(NSURLSession *)session {
    (void)session;
    void (^done)(void) = _systemCompletion;
    _systemCompletion = nil;
    // The app may have been started for this. It is told what has finished when it asks for `bg_watch`.
    BOOL listens = [NSUserDefaults.standardUserDefaults boolForKey:kWatched];
    if (done) dispatch_async(dispatch_get_main_queue(), listens ? ^{ PhoneRunHidden(done); } : done);
}
@end

static VenuleTransferSession *sharedTransfers(void) {
    static VenuleTransferSession *session;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ session = [[VenuleTransferSession alloc] init]; });
    return session;
}

static VenuleBgTransferManager *sharedBgTransfers(void) {
    static VenuleBgTransferManager *manager;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ manager = [[VenuleBgTransferManager alloc] init]; });
    return manager;
}

/// Apart from the manager, which reads what it saved when it is made: too early in a constructor.
@interface VenuleTransfersDelegate : NSObject <UIApplicationDelegate>
@end
@implementation VenuleTransfersDelegate
- (void)application:(UIApplication *)application
    handleEventsForBackgroundURLSession:(NSString *)identifier
                      completionHandler:(void (^)(void))completionHandler {
    (void)application;
    [sharedBgTransfers() handleBackgroundSession:identifier completionHandler:completionHandler];
}
@end

__attribute__((constructor)) static void registerTransfers(void) {
    PhoneAddAppDelegate([[VenuleTransfersDelegate alloc] init]);
    PhoneAtLaunch(^{ [sharedBgTransfers() prepareIfNeeded]; });
    PhoneRegister(@"transfers.download", ^(PhoneCall *call) { call.answersSoon = YES; [sharedTransfers() download:call]; });
    PhoneRegister(@"transfers.upload", ^(PhoneCall *call) { call.answersSoon = YES; [sharedTransfers() upload:call]; });
    PhoneRegister(@"transfers.bg_download", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBgTransfers() bgDownload:call]; });
    PhoneRegister(@"transfers.bg_upload", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBgTransfers() bgUpload:call]; });
    PhoneRegister(@"transfers.bg_watch", ^(PhoneCall *call) { [sharedBgTransfers() bgWatch:call]; });
    PhoneRegister(@"transfers.bg_list", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBgTransfers() bgList:call]; });
    PhoneRegister(@"transfers.bg_cancel", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBgTransfers() bgCancel:call]; });
    PhoneRegister(@"transfers.bg_clear", ^(PhoneCall *call) { call.answersSoon = YES; [sharedBgTransfers() bgClear:call]; });
}
