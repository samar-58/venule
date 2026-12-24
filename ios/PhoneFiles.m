// Picking documents, sharing files and saving photos. Wire formats: examples/host/files.blood.
#import "PhoneFiles.h"
#import "PhoneServices.h"
#import <Photos/Photos.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <stdlib.h>

static const uint64_t DefaultPickLimit = 16777216ull;

BOOL PhoneValidFileName(NSString *name) {
    if (!name.length) return NO;
    if ([name isEqualToString:@"."] || [name isEqualToString:@".."]) return NO;
    if ([name containsString:@"/"] || [name containsString:@"\\"]) return NO;
    NSData *utf8 = [name dataUsingEncoding:NSUTF8StringEncoding];
    if (!utf8 || utf8.length == 0 || utf8.length > 200) return NO;
    if (memchr(utf8.bytes, 0, utf8.length) != NULL) return NO;
    return YES;
}

NSURL *PhoneFilesDirectory(void) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSURL *support = [fm URLForDirectory:NSApplicationSupportDirectory inDomain:NSUserDomainMask
        appropriateForURL:nil create:YES error:nil];
    NSURL *dir = [support URLByAppendingPathComponent:@"venule-files" isDirectory:YES];
    [fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    return dir;
}

NSURL *PhoneStoredFileURL(NSString *name) {
    if (!PhoneValidFileName(name)) return nil;
    NSFileManager *fm = NSFileManager.defaultManager;
    NSURL *direct = [PhoneFilesDirectory() URLByAppendingPathComponent:name isDirectory:NO];
    if ([fm fileExistsAtPath:direct.path]) return direct;
    // Also check storage.blood's hex-encoded keys so `store_set` values work seamlessly.
    NSData *bytes = [name dataUsingEncoding:NSUTF8StringEncoding];
    if (bytes.length > 120) return nil;
    NSMutableString *hex = [NSMutableString stringWithString:@"k"];
    for (NSUInteger i = 0; i < bytes.length; i++) [hex appendFormat:@"%02x", ((const uint8_t *)bytes.bytes)[i]];
    NSURL *support = [fm URLForDirectory:NSApplicationSupportDirectory inDomain:NSUserDomainMask
        appropriateForURL:nil create:NO error:nil];
    NSURL *stored = [[support URLByAppendingPathComponent:@"venule-store" isDirectory:YES]
        URLByAppendingPathComponent:hex isDirectory:NO];
    return [fm fileExistsAtPath:stored.path] ? stored : nil;
}

// ---- Document picker ----------------------------------------------------------------------------

static NSArray<UTType *> *contentTypesForArgs(NSArray<NSString *> *args) {
    NSMutableArray<UTType *> *types = [NSMutableArray array];
    for (NSUInteger i = 1; i < args.count; i++) {
        NSString *mime = [args[i] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (!mime.length) continue;
        if ([mime isEqualToString:@"*/*"] || [mime isEqualToString:@"*"]) return @[UTTypeItem];
        if ([mime isEqualToString:@"image/*"]) [types addObject:UTTypeImage];
        else if ([mime isEqualToString:@"audio/*"]) [types addObject:UTTypeAudio];
        else if ([mime isEqualToString:@"video/*"]) [types addObject:UTTypeAudiovisualContent];
        else if ([mime isEqualToString:@"text/*"]) [types addObject:UTTypeText];
        else {
            UTType *ut = [UTType typeWithMIMEType:mime] ?: [UTType typeWithIdentifier:mime];
            [types addObject:ut ?: UTTypeItem];
        }
    }
    return types.count ? types : @[UTTypeItem];
}

@interface VenuleFilePickSession : NSObject <UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate>
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, weak) UIViewController *picker;
@property(nonatomic) uint64_t limit;
@property(nonatomic) BOOL finished;
@property(nonatomic, copy) void (^onFinish)(VenuleFilePickSession *session);
@end

@implementation VenuleFilePickSession
- (void)finishWithName:(NSString *)name mime:(NSString *)mime data:(NSData *)data {
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    _call = nil;
    void (^done)(VenuleFilePickSession *) = _onFinish;
    _onFinish = nil;
    [call replyWithValues:@[name ?: @"file", mime ?: @"application/octet-stream"] body:data];
    if (done) done(self);
}

- (void)finishWithError:(NSString *)reason {
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    _call = nil;
    void (^done)(VenuleFilePickSession *) = _onFinish;
    _onFinish = nil;
    [call failWithReason:reason];
    if (done) done(self);
}

- (void)cancel {
    if (_finished) return;
    _finished = YES;
    UIViewController *picker = _picker;
    _picker = nil;
    _call = nil;
    void (^done)(VenuleFilePickSession *) = _onFinish;
    _onFinish = nil;
    if (picker.presentingViewController) [picker dismissViewControllerAnimated:YES completion:nil];
    if (done) done(self);
}

- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller {
    (void)controller;
    [self finishWithError:@"cancelled"];
}

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    (void)presentationController;
    [self finishWithError:@"cancelled"];
}

- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    (void)controller;
    NSURL *url = urls.firstObject;
    if (!url) { [self finishWithError:@"cancelled"]; return; }
    uint64_t limit = _limit;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BOOL scoped = [url startAccessingSecurityScopedResource];
        __block NSString *name = url.lastPathComponent ?: @"file";
        __block NSString *mime = nil;
        __block NSData *bytes = nil;
        __block NSString *errReason = nil;
        @try {
            NSError *coordErr = nil;
            NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] init];
            [coordinator coordinateReadingItemAtURL:url options:NSFileCoordinatorReadingWithoutChanges error:&coordErr
                                         byAccessor:^(NSURL *readURL) {
                NSNumber *fileSize = nil;
                [readURL getResourceValue:&fileSize forKey:NSURLFileSizeKey error:nil];
                if (fileSize && fileSize.unsignedLongLongValue > limit) {
                    errReason = @"too-large";
                    return;
                }
                UTType *contentType = nil;
                [readURL getResourceValue:&contentType forKey:NSURLContentTypeKey error:nil];
                mime = contentType.preferredMIMEType
                    ?: [UTType typeWithFilenameExtension:readURL.pathExtension].preferredMIMEType
                    ?: @"application/octet-stream";
                if (readURL.lastPathComponent.length) name = readURL.lastPathComponent;

                NSError *openErr = nil;
                NSFileHandle *handle = [NSFileHandle fileHandleForReadingFromURL:readURL error:&openErr];
                if (!handle) {
                    errReason = openErr.localizedDescription ?: @"failed to open file";
                    return;
                }
                NSMutableData *buf = [NSMutableData data];
                @try {
                    for (;;) {
                        NSError *readErr = nil;
                        NSData *chunk = [handle readDataUpToLength:65536 error:&readErr];
                        if (readErr) { errReason = readErr.localizedDescription ?: @"failed to read file"; break; }
                        if (!chunk.length) break;
                        if (buf.length + chunk.length > limit) { errReason = @"too-large"; break; }
                        [buf appendData:chunk];
                    }
                } @finally {
                    [handle closeAndReturnError:nil];
                }
                if (!errReason) bytes = buf;
            }];
            if (!errReason && coordErr) errReason = coordErr.localizedDescription ?: @"failed to read file";
        } @finally {
            if (scoped) [url stopAccessingSecurityScopedResource];
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            if (errReason) [self finishWithError:errReason];
            else [self finishWithName:name mime:mime data:bytes ?: [NSData data]];
        });
    });
}
@end

static NSMutableSet<VenuleFilePickSession *> *activePickSessions(void) {
    static NSMutableSet<VenuleFilePickSession *> *sessions;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ sessions = [NSMutableSet set]; });
    return sessions;
}

static void handlePickFile(PhoneCall *call) {
    UIViewController *presenter = call.presenter;
    if (!presenter) { [call failWithReason:@"no presenter"]; return; }
    if (presenter.presentedViewController) { [call failWithReason:@"presenter busy"]; return; }

    unsigned long long parsed = strtoull([call arg:0].UTF8String, NULL, 10);
    uint64_t limit = parsed > 0 ? (uint64_t)parsed : DefaultPickLimit;
    NSArray<UTType *> *types = contentTypesForArgs(call.args);

    VenuleFilePickSession *session = [[VenuleFilePickSession alloc] init];
    session.call = call;
    session.limit = limit;
    session.onFinish = ^(VenuleFilePickSession *done) { [activePickSessions() removeObject:done]; };
    [activePickSessions() addObject:session];

    UIDocumentPickerViewController *picker =
        [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:types asCopy:NO];
    picker.allowsMultipleSelection = NO;
    picker.delegate = session;
    picker.presentationController.delegate = session;
    session.picker = picker;

    __weak VenuleFilePickSession *weakSession = session;
    call.onCancel = ^{ [weakSession cancel]; };
    [presenter presentViewController:picker animated:YES completion:nil];
}

// ---- Share file ---------------------------------------------------------------------------------

static void handleShareFile(PhoneCall *call) {
    NSString *name = [call arg:0];
    if (!PhoneValidFileName(name)) { [call failWithReason:@"invalid file name"]; return; }
    UIViewController *presenter = call.presenter;
    if (!presenter) { [call failWithReason:@"no presenter"]; return; }
    if (presenter.presentedViewController) { [call failWithReason:@"presenter busy"]; return; }

    NSData *bytes = call.body ?: [NSData data];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSURL *dir = [[NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES]
            URLByAppendingPathComponent:[@"venule-share/" stringByAppendingString:NSUUID.UUID.UUIDString]
                            isDirectory:YES];
        NSError *err = nil;
        BOOL ok = [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES
                                                          attributes:nil error:&err];
        NSURL *fileURL = [dir URLByAppendingPathComponent:name isDirectory:NO];
        if (ok) ok = [bytes writeToURL:fileURL options:NSDataWritingAtomic error:&err];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!ok) {
                [NSFileManager.defaultManager removeItemAtURL:dir error:nil];
                [call failWithReason:err.localizedDescription ?: @"could not stage file"];
                return;
            }
            UIViewController *current = call.presenter;
            if (!current || current.presentedViewController) {
                [NSFileManager.defaultManager removeItemAtURL:dir error:nil];
                [call failWithReason:current ? @"presenter busy" : @"no presenter"];
                return;
            }
            UIActivityViewController *vc = [[UIActivityViewController alloc] initWithActivityItems:@[fileURL]
                                                                             applicationActivities:nil];
            if (vc.popoverPresentationController) {
                vc.popoverPresentationController.sourceView = current.view;
                CGRect b = current.view.bounds;
                vc.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(b), CGRectGetMidY(b), 1, 1);
            }
            __block BOOL done = NO;
            void (^cleanup)(void) = ^{
                [NSFileManager.defaultManager removeItemAtURL:dir error:nil];
            };
            vc.completionWithItemsHandler = ^(UIActivityType t, BOOL c, NSArray *items, NSError *e) {
                (void)t; (void)c; (void)items; (void)e;
                if (done) return;
                done = YES;
                cleanup();
                [call replyWithValues:@[] body:nil];
            };
            __weak UIViewController *weakVc = vc;
            call.onCancel = ^{
                if (done) return;
                done = YES;
                cleanup();
                UIViewController *sheet = weakVc;
                if (sheet.presentingViewController) [sheet dismissViewControllerAnimated:YES completion:nil];
            };
            [current presentViewController:vc animated:YES completion:nil];
        });
    });
}

// ---- Save photo ---------------------------------------------------------------------------------

#if !VENULE_WITHOUT_PHOTOS
static void saveJpegToLibrary(PhoneCall *call, NSData *jpeg) {
    [[PHPhotoLibrary sharedPhotoLibrary] performChanges:^{
        PHAssetCreationRequest *req = [PHAssetCreationRequest creationRequestForAsset];
        PHAssetResourceCreationOptions *opts = [[PHAssetResourceCreationOptions alloc] init];
        opts.uniformTypeIdentifier = UTTypeJPEG.identifier;
        [req addResourceWithType:PHAssetResourceTypePhoto data:jpeg options:opts];
    } completionHandler:^(BOOL success, NSError *error) {
        if (success) [call replyWithValues:@[] body:nil];
        else [call failWithReason:error.localizedDescription ?: @"failed to save photo"];
    }];
}

static void handleSavePhoto(PhoneCall *call) {
    NSData *jpeg = call.body;
    if (jpeg.length < 2 || ((const uint8_t *)jpeg.bytes)[0] != 0xFF || ((const uint8_t *)jpeg.bytes)[1] != 0xD8) {
        [call failWithReason:@"not an image"];
        return;
    }
    PHAuthorizationStatus status = [PHPhotoLibrary authorizationStatusForAccessLevel:PHAccessLevelAddOnly];
    if (status == PHAuthorizationStatusRestricted) { [call failWithReason:@"permission restricted"]; return; }
    if (status == PHAuthorizationStatusDenied) { [call failWithReason:@"permission denied"]; return; }
    if (status == PHAuthorizationStatusNotDetermined) {
        [PHPhotoLibrary requestAuthorizationForAccessLevel:PHAccessLevelAddOnly handler:^(PHAuthorizationStatus next) {
            if (next == PHAuthorizationStatusAuthorized || next == PHAuthorizationStatusLimited) {
                saveJpegToLibrary(call, jpeg);
            } else if (next == PHAuthorizationStatusRestricted) {
                [call failWithReason:@"permission restricted"];
            } else {
                [call failWithReason:@"permission denied"];
            }
        }];
        return;
    }
    saveJpegToLibrary(call, jpeg);
}
#endif

__attribute__((constructor)) static void registerFileServices(void) {
    PhoneRegister(@"files.pick", ^(PhoneCall *call) { handlePickFile(call); });
    PhoneRegister(@"files.share", ^(PhoneCall *call) { handleShareFile(call); });
#if VENULE_WITHOUT_PHOTOS
    PhoneRefuse(@"files.save_photo");
#else
    PhoneRegister(@"files.save_photo", ^(PhoneCall *call) { handleSavePhoto(call); });
#endif
}
