// The camera inside the app's own screen. Wire formats: framework/core/live_camera.blood.
#import "PhoneEmbeds.h"
#import "PhoneFiles.h"
#import "PhoneImages.h"
#import "PhoneStorage.h"
#import <AVFoundation/AVFoundation.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

#if VENULE_WITHOUT_CAMERA
__attribute__((constructor)) static void refuseLiveCamera(void) {
    for (NSString *name in @[@"open", @"scan", @"photo", @"torch", @"zoom", @"focus", @"stop", @"record"]) {
        PhoneRefuse([@"live_camera." stringByAppendingString:name]);
    }
}
#else

static const NSTimeInterval ForgetCodeAfter = 2;
static const int64_t PhotoTimeout = 15;

/// Everything that changes the session or the camera waits, sometimes for a second, so it happens here.
static dispatch_queue_t cameraQueue(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = dispatch_queue_create("venule.camera",
            dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
    });
    return queue;
}

static void onMain(void (^work)(void)) { dispatch_async(dispatch_get_main_queue(), work); }

/// Runs `then` on the main thread once the app may use the camera or the microphone, or fails the call.
static void askFor(AVMediaType media, PhoneCall *call, void (^then)(void)) {
    // iOS ends an app that asks without saying why.
    NSString *reason = media == AVMediaTypeVideo ? @"NSCameraUsageDescription" : @"NSMicrophoneUsageDescription";
    if (![NSBundle.mainBundle objectForInfoDictionaryKey:reason]) {
        NSLog(@"Info.plist has no %@", reason);
        [call failWithReason:@"permission denied"];
        return;
    }
    __block BOOL cancelled = NO;
    call.onCancel = ^{ cancelled = YES; };
    switch ([AVCaptureDevice authorizationStatusForMediaType:media]) {
        case AVAuthorizationStatusAuthorized: then(); return;
        case AVAuthorizationStatusRestricted: [call failWithReason:@"permission restricted"]; return;
        case AVAuthorizationStatusDenied: [call failWithReason:@"permission denied"]; return;
        case AVAuthorizationStatusNotDetermined: break;
    }
    [AVCaptureDevice requestAccessForMediaType:media completionHandler:^(BOOL granted) {
        onMain(^{
            if (cancelled) return;
            if (granted) then();
            else [call failWithReason:@"permission denied"];
        });
    }];
}

static BOOL validName(NSString *name) {
    // 120 is the longest key in storage.blood.
    return PhoneValidFileName(name) && [name lengthOfBytesUsingEncoding:NSUTF8StringEncoding] <= 120;
}

// ---- Photos ----

/// One photo on its way from the camera into its file.
@interface VenulePhoto : NSObject <AVCapturePhotoCaptureDelegate>
@property(nonatomic) PhoneCall *call;
@property(atomic) BOOL cancelled;
@property(nonatomic, copy) void (^taken)(void); // The camera is done with it. Any thread.
@end

@implementation VenulePhoto
- (void)captureOutput:(AVCapturePhotoOutput *)output didFinishProcessingPhoto:(AVCapturePhoto *)photo error:(NSError *)error {
    (void)output;
    NSData *data = error ? nil : photo.fileDataRepresentation;
    _taken();
    if (!data) { [_call failWithReason:error.localizedDescription ?: @"unavailable"]; return; }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ [self store:data]; });
}
/// Turned upright and shrunk, because not everything that reads a JPEG looks at which way up it says it is.
- (void)store:(NSData *)data {
    uint32_t maxSide = (uint32_t)MIN(UINT32_MAX, MAX(0, [_call arg:1].longLongValue));
    CGImageRef image = PhoneCreateImage(data, maxSide);
    if (!image) { [_call failWithReason:@"out of memory"]; return; }
    size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
    NSMutableData *jpeg = [NSMutableData data];
    CGImageDestinationRef out = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)jpeg, (__bridge CFStringRef)UTTypeJPEG.identifier, 1, NULL);
    CGImageDestinationAddImage(out, image, (__bridge CFDictionaryRef)@{ (id)kCGImageDestinationLossyCompressionQuality: @0.9 });
    BOOL encoded = CGImageDestinationFinalize(out);
    CFRelease(out);
    CGImageRelease(image);
    if (_cancelled) return;
    NSError *error = nil;
    if (encoded && [jpeg writeToURL:PhoneStorageFile([_call arg:0]) options:NSDataWritingAtomic error:&error]) {
        [_call replyWithValues:@[[_call arg:0], @(width).stringValue, @(height).stringValue] body:nil];
    } else {
        [_call failWithReason:error.localizedDescription ?: @"could not write"];
    }
}
@end

// ---- Video ----

/// One recording, from the microphone's permission until its file is stored.
@interface VenuleFilm : NSObject <AVCaptureFileOutputRecordingDelegate>
@property(nonatomic) PhoneCall *call;
@property(nonatomic) AVCaptureMovieFileOutput *output;
@property(nonatomic) AVCaptureDeviceInput *microphone;
@property(nonatomic) BOOL otherAppPlayed;
@property(nonatomic) BOOL stopped; // Asked to stop. Camera queue only, as are the three above.
@property(atomic) BOOL cancelled;
@property(nonatomic, copy) void (^recorded)(void); // The camera is done with it. Any thread.
@property(nonatomic) VenuleFilm *keep; // The output doesn't keep its delegate.
@end

@implementation VenuleFilm
- (void)stop {
    _stopped = YES;
    if (_output.isRecording) [_output stopRecording];
}
- (void)captureOutput:(AVCaptureFileOutput *)output didStartRecordingToOutputFileAtURL:(NSURL *)file
      fromConnections:(NSArray<AVCaptureConnection *> *)connections {
    (void)output; (void)file; (void)connections;
    [_call sendValues:@[@"started"] body:nil];
    dispatch_async(cameraQueue(), ^{ if (self.stopped) [self stop]; });
}
- (void)captureOutput:(AVCaptureFileOutput *)output didFinishRecordingToOutputFileAtURL:(NSURL *)file
      fromConnections:(NSArray<AVCaptureConnection *> *)connections error:(NSError *)error {
    (void)output; (void)connections;
    _recorded();
    // Reaching the limit and losing the camera are errors too, but leave a good file.
    if (_cancelled || (error && ![error.userInfo[AVErrorRecordingSuccessfullyFinishedKey] boolValue])) {
        [NSFileManager.defaultManager removeItemAtURL:file error:nil];
        [_call failWithReason:error.localizedDescription ?: @"cancelled"];
    } else {
        [self store:file];
    }
    _keep = nil; // Last, because nothing else may be keeping this.
}
/// The camera writes QuickTime files. Android's are mp4, which more things play, so the same video and sound
/// are packed into one of those.
- (void)store:(NSURL *)movie {
    AVURLAsset *asset = [AVURLAsset assetWithURL:movie];
    AVAssetExportSession *export = [AVAssetExportSession exportSessionWithAsset:asset presetName:AVAssetExportPresetPassthrough];
    NSURL *packed = [[movie URLByDeletingPathExtension] URLByAppendingPathExtension:@"mp4"];
    export.outputURL = packed;
    export.outputFileType = AVFileTypeMPEG4;
    export.shouldOptimizeForNetworkUse = YES;
    // Leaving the app is one way to end a recording, and there may be a lot to copy.
    UIApplication *app = UIApplication.sharedApplication;
    __block UIBackgroundTaskIdentifier background = UIBackgroundTaskInvalid;
    background = [app beginBackgroundTaskWithName:@"venule.video" expirationHandler:^{ [export cancelExport]; }];
    void (^finished)(void) = ^{
        [NSFileManager.defaultManager removeItemAtURL:movie error:nil];
        AVAssetTrack *track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
        CGSize size = CGRectApplyAffineTransform((CGRect){ .size = track.naturalSize }, track.preferredTransform).size;
        NSURL *stored = PhoneStorageFile([self.call arg:0]);
        if (!self.cancelled && export.status == AVAssetExportSessionStatusCompleted &&
            rename(packed.fileSystemRepresentation, stored.fileSystemRepresentation) == 0) {
            [self.call replyWithValues:@[@"finished", [self.call arg:0], @(llround(CMTimeGetSeconds(asset.duration) * 1000)).stringValue,
                @(lround(size.width)).stringValue, @(lround(size.height)).stringValue] body:nil];
        } else {
            [NSFileManager.defaultManager removeItemAtURL:packed error:nil];
            [self.call failWithReason:export.error.localizedDescription ?: @"could not write"];
        }
        [app endBackgroundTask:background];
    };
    [export exportAsynchronouslyWithCompletionHandler:finished];
}
@end

// ---- Codes ----

/// The one `live_camera.scan` call. Main thread only, like everything here that isn't said to be elsewhere.
static PhoneCall *g_scan;
static NSArray<NSString *> *g_kinds;
/// When each code was last in sight.
static NSMutableDictionary<NSString *, NSNumber *> *g_seen;

static NSDictionary<NSString *, AVMetadataObjectType> *codeTypes(void) {
    return @{
        @"qr": AVMetadataObjectTypeQRCode, @"ean-13": AVMetadataObjectTypeEAN13Code, @"ean-8": AVMetadataObjectTypeEAN8Code,
        @"upc-a": AVMetadataObjectTypeEAN13Code, // Which it is, with a 0 in front.
        @"upc-e": AVMetadataObjectTypeUPCECode, @"code-128": AVMetadataObjectTypeCode128Code,
        @"code-39": AVMetadataObjectTypeCode39Code, @"data-matrix": AVMetadataObjectTypeDataMatrixCode,
        @"pdf-417": AVMetadataObjectTypePDF417Code, @"aztec": AVMetadataObjectTypeAztecCode,
    };
}

/// Reports a code unless it has been in sight all along. `at` is its place in the picture.
static void sawCode(AVMetadataObjectType type, NSString *text, CGRect at) {
    NSString *kind = nil;
    if ([type isEqual:AVMetadataObjectTypeEAN13Code]) {
        if ([text hasPrefix:@"0"] && [g_kinds containsObject:@"upc-a"]) {
            kind = @"upc-a";
            text = [text substringFromIndex:1];
        } else if ([g_kinds containsObject:@"ean-13"]) {
            kind = @"ean-13";
        }
    } else {
        kind = [codeTypes() allKeysForObject:type].firstObject;
    }
    if (!kind) return;
    NSNumber *now = @(CACurrentMediaTime());
    NSString *key = [kind stringByAppendingFormat:@" %@", text];
    NSNumber *before = g_seen[key];
    g_seen[key] = now;
    if (before && now.doubleValue - before.doubleValue < ForgetCodeAfter) return;
    [g_scan sendValues:@[@"code", kind, text, @(at.origin.x).stringValue, @(at.origin.y).stringValue,
        @(at.size.width).stringValue, @(at.size.height).stringValue] body:nil];
}

// ---- The camera ----

@interface VenulePreview : UIView
@property(nonatomic, readonly) AVCaptureVideoPreviewLayer *picture;
@end

@implementation VenulePreview
+ (Class)layerClass { return AVCaptureVideoPreviewLayer.class; }
- (AVCaptureVideoPreviewLayer *)picture { return (AVCaptureVideoPreviewLayer *)self.layer; }
@end

@interface VenuleLiveCamera : NSObject <AVCaptureMetadataOutputObjectsDelegate>
@end

static VenuleLiveCamera *g_camera; // The open one.

@implementation VenuleLiveCamera {
    PhoneCall *_call;
    AVCaptureDevice *_device;
    AVCaptureDeviceRotationCoordinator *_rotation;
    VenulePreview *_preview;
    VenulePhoto *_photo;
    VenuleFilm *_film;
    BOOL _ready, _hidden, _closed;
    NSString *_taken; // Why iOS doesn't let us have the camera now, or nil.
    NSString *_paused; // What the app was told last, or nil.

    // Camera queue only.
    AVCaptureSession *_session;
    AVCapturePhotoOutput *_photos;
    AVCaptureMetadataOutput *_codes;
    CGFloat _zoom;
    BOOL _wanted;
}

- (instancetype)initWithCall:(PhoneCall *)call device:(AVCaptureDevice *)device {
    if ((self = [super init])) {
        _call = call;
        _device = device;
        _zoom = 1;
        _wanted = YES;
        _session = [[AVCaptureSession alloc] init];
        _preview = [[VenulePreview alloc] initWithFrame:CGRectZero];
        _preview.backgroundColor = UIColor.blackColor;
        _preview.picture.videoGravity = AVLayerVideoGravityResizeAspectFill;
        _preview.picture.session = _session;
        [_preview addGestureRecognizer:[[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(tapped:)]];
        _rotation = [[AVCaptureDeviceRotationCoordinator alloc] initWithDevice:device previewLayer:_preview.picture];
        [_rotation addObserver:self forKeyPath:@"videoRotationAngleForHorizonLevelPreview" options:0 context:NULL];
        [self listen];
    }
    return self;
}

- (void)listen {
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:self selector:@selector(interrupted:) name:AVCaptureSessionWasInterruptedNotification object:_session];
    [center addObserver:self selector:@selector(interruptionEnded:) name:AVCaptureSessionInterruptionEndedNotification object:_session];
    [center addObserver:self selector:@selector(broke:) name:AVCaptureSessionRuntimeErrorNotification object:_session];
    [center addObserver:self selector:@selector(sceneChanged:) name:AVCaptureDeviceSubjectAreaDidChangeNotification object:_device];
}

- (void)open {
    __weak VenuleLiveCamera *weak = self;
    PhoneShowEmbed(_call, _preview, nil, ^(BOOL on) { [weak show:on]; }, ^{ [self close]; });
    dispatch_async(cameraQueue(), ^{
        NSString *problem = [self setUp];
        if (!problem && self->_wanted) [self->_session startRunning];
        onMain(^{
            if (problem) { [self fail:problem]; return; }
            if (self->_closed) return;
            [self turnPreview];
            [self scanFor:g_kinds];
            self->_ready = YES;
            [self->_call sendValues:@[@"ready", self->_device.hasTorch ? @"true" : @"false", self->_device.hasFlash ? @"true" : @"false",
                [self canFocus] ? @"true" : @"false", @(self->_device.maxAvailableVideoZoomFactor).stringValue] body:nil];
            [self tellPaused];
        });
    });
}

/// What is wrong, or nil. Camera queue.
- (NSString *)setUp {
    NSError *error = nil;
    AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:_device error:&error];
    if (!input) return @"unavailable";
    _photos = [[AVCapturePhotoOutput alloc] init];
    _codes = [[AVCaptureMetadataOutput alloc] init];
    [_codes setMetadataObjectsDelegate:self queue:dispatch_get_main_queue()];
    [_session beginConfiguration];
    _session.sessionPreset = AVCaptureSessionPresetPhoto;
    BOOL works = [_session canAddInput:input];
    if (works) [_session addInput:input];
    works = works && [_session canAddOutput:_photos];
    if (works) [_session addOutput:_photos];
    if (works && [_session canAddOutput:_codes]) [_session addOutput:_codes];
    [_session commitConfiguration];
    return works ? nil : @"unavailable";
}

- (void)fail:(NSString *)reason {
    if (_closed) return;
    void (^stop)(void) = _call.onCancel;
    _call.onCancel = nil;
    [_call failWithReason:reason];
    if (stop) stop();
}

/// Makes room for another camera.
- (void)giveWay { [self fail:@"cancelled"]; }

- (void)close {
    if (_closed) return;
    _closed = YES;
    if (g_camera == self) g_camera = nil;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [_rotation removeObserver:self forKeyPath:@"videoRotationAngleForHorizonLevelPreview"];
    VenuleFilm *film = _film;
    dispatch_async(cameraQueue(), ^{
        self->_wanted = NO;
        [film stop];
        [self->_session stopRunning];
    });
}

// ---- Pausing ----

- (void)show:(BOOL)on {
    if (_closed) return;
    _hidden = !on;
    VenuleFilm *film = on ? nil : _film;
    dispatch_async(cameraQueue(), ^{
        self->_wanted = on;
        [film stop];
        if (on) [self run];
        else [self->_session stopRunning];
    });
    [self tellPaused];
}

/// Camera queue.
- (void)run {
    if (!_wanted || _session.isRunning) return;
    [_session startRunning];
    [self applyZoom];
}

- (void)tellPaused {
    NSString *why = _hidden ? @"hidden" : _taken;
    if (_closed || !_ready || why == _paused || [why isEqual:_paused]) return;
    _paused = why;
    [_call sendValues:why ? @[@"paused", why] : @[@"resumed"] body:nil];
}

// iOS stops the session when the app is left or something else needs the camera, and starts it again after.
- (void)interrupted:(NSNotification *)note {
    AVCaptureSessionInterruptionReason reason = [note.userInfo[AVCaptureSessionInterruptionReasonKey] integerValue];
    onMain(^{
        switch (reason) {
            case AVCaptureSessionInterruptionReasonVideoDeviceNotAvailableInBackground: self->_taken = @"hidden"; break;
            case AVCaptureSessionInterruptionReasonVideoDeviceNotAvailableDueToSystemPressure: self->_taken = @"unavailable"; break;
            default: self->_taken = @"in use"; break;
        }
        [self tellPaused];
    });
}
- (void)interruptionEnded:(NSNotification *)note {
    (void)note;
    dispatch_async(cameraQueue(), ^{
        [self run];
        [self applyZoom];
    });
    onMain(^{
        self->_taken = nil;
        [self tellPaused];
    });
}
- (void)broke:(NSNotification *)note {
    NSLog(@"camera: %@", note.userInfo[AVCaptureSessionErrorKey]);
    onMain(^{
        self->_taken = @"unavailable";
        [self tellPaused];
    });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), cameraQueue(), ^{
        [self run];
        if (!self->_session.isRunning) return;
        onMain(^{
            self->_taken = nil;
            [self tellPaused];
        });
    });
}

// ---- Turning, zoom, light and focus ----

- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    (void)path; (void)object; (void)change; (void)context;
    onMain(^{ [self turnPreview]; });
}
- (void)turnPreview {
    CGFloat angle = _rotation.videoRotationAngleForHorizonLevelPreview;
    AVCaptureConnection *connection = _preview.picture.connection;
    if ([connection isVideoRotationAngleSupported:angle]) connection.videoRotationAngle = angle;
}

- (void)tapped:(UITapGestureRecognizer *)tap {
    CGPoint at = [tap locationInView:_preview];
    [_call sendValues:@[@"tapped", @(at.x).stringValue, @(at.y).stringValue] body:nil];
}

- (BOOL)canFocus { return _device.isFocusPointOfInterestSupported || _device.isExposurePointOfInterestSupported; }

/// Camera queue. False when something else is changing the camera.
- (BOOL)change:(void (^)(AVCaptureDevice *device))work {
    if (![_device lockForConfiguration:nil]) return NO;
    work(_device);
    [_device unlockForConfiguration];
    return YES;
}

/// Camera queue. A changed session forgets its zoom.
- (void)applyZoom {
    CGFloat zoom = MIN(_zoom, _device.maxAvailableVideoZoomFactor);
    if (_device.videoZoomFactor != zoom) [self change:^(AVCaptureDevice *device) { device.videoZoomFactor = zoom; }];
}

- (void)zoom:(PhoneCall *)call {
    CGFloat zoom = MAX(1, MIN([call arg:0].doubleValue, _device.maxAvailableVideoZoomFactor));
    dispatch_async(cameraQueue(), ^{
        self->_zoom = zoom;
        [self applyZoom];
        [call replyWithValues:@[@(zoom).stringValue] body:nil];
    });
}

- (void)torch:(PhoneCall *)call {
    AVCaptureTorchMode mode = [call arg:0].boolValue ? AVCaptureTorchModeOn : AVCaptureTorchModeOff;
    if (_paused) { [call failWithReason:@"unavailable"]; return; }
    dispatch_async(cameraQueue(), ^{
        if (self->_device.hasTorch && self->_device.isTorchAvailable && [self->_device isTorchModeSupported:mode] &&
            [self change:^(AVCaptureDevice *device) { device.torchMode = mode; }]) {
            [call replyWithValues:@[] body:nil];
        } else {
            [call failWithReason:@"unavailable"];
        }
    });
}

- (void)focus:(PhoneCall *)call {
    if (_paused || ![self canFocus]) { [call failWithReason:@"unavailable"]; return; }
    CGPoint at = [_preview.picture captureDevicePointOfInterestForPoint:CGPointMake([call arg:0].doubleValue, [call arg:1].doubleValue)];
    at = CGPointMake(MAX(0, MIN(1, at.x)), MAX(0, MIN(1, at.y)));
    dispatch_async(cameraQueue(), ^{
        if ([self focusAt:at with:AVCaptureFocusModeAutoFocus and:AVCaptureExposureModeAutoExpose watching:YES]) {
            [call replyWithValues:@[] body:nil];
        } else {
            [call failWithReason:@"unavailable"];
        }
    });
}
- (void)sceneChanged:(NSNotification *)note {
    (void)note;
    dispatch_async(cameraQueue(), ^{
        [self focusAt:CGPointMake(0.5, 0.5) with:AVCaptureFocusModeContinuousAutoFocus
            and:AVCaptureExposureModeContinuousAutoExposure watching:NO];
    });
}
/// Camera queue. `watching` asks to be told when the camera is pointed somewhere else.
- (BOOL)focusAt:(CGPoint)at with:(AVCaptureFocusMode)focus and:(AVCaptureExposureMode)exposure watching:(BOOL)watching {
    return [self change:^(AVCaptureDevice *device) {
        if (device.isFocusPointOfInterestSupported && [device isFocusModeSupported:focus]) {
            device.focusPointOfInterest = at;
            device.focusMode = focus;
        }
        if (device.isExposurePointOfInterestSupported && [device isExposureModeSupported:exposure]) {
            device.exposurePointOfInterest = at;
            device.exposureMode = exposure;
        }
        device.subjectAreaChangeMonitoringEnabled = watching;
    }];
}

// ---- Photos and video ----

/// Fails `call` when the camera can't take a photo or start a recording now.
- (BOOL)isFreeFor:(PhoneCall *)call {
    if (!validName([call arg:0])) [call failWithReason:@"invalid file name"];
    else if (_photo || _film) [call failWithReason:@"busy"];
    else if (!_ready || _paused) [call failWithReason:@"unavailable"];
    else return YES;
    return NO;
}

- (void)takePhoto:(PhoneCall *)call {
    if (![self isFreeFor:call]) return;
    VenulePhoto *photo = [[VenulePhoto alloc] init];
    photo.call = call;
    __weak VenulePhoto *weakPhoto = photo;
    call.onCancel = ^{ weakPhoto.cancelled = YES; };
    void (^done)(void) = ^{ onMain(^{ if (weakPhoto && self->_photo == weakPhoto) self->_photo = nil; }); };
    photo.taken = done;
    _photo = photo;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, PhotoTimeout * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (!weakPhoto || self->_photo != weakPhoto) return;
        self->_photo = nil;
        [call failWithReason:@"timeout"];
    });
    NSString *light = [call arg:2];
    AVCaptureFlashMode flash = [light isEqual:@"on"] ? AVCaptureFlashModeOn
        : [light isEqual:@"auto"] ? AVCaptureFlashModeAuto : AVCaptureFlashModeOff;
    CGFloat angle = _rotation.videoRotationAngleForHorizonLevelCapture;
    dispatch_async(cameraQueue(), ^{
        AVCaptureConnection *connection = [self->_photos connectionWithMediaType:AVMediaTypeVideo];
        // Asking without one that works ends the app.
        if (!self->_session.isRunning || !connection.isActive || !connection.isEnabled) {
            done();
            [call failWithReason:@"unavailable"];
            return;
        }
        if ([connection isVideoRotationAngleSupported:angle]) connection.videoRotationAngle = angle;
        AVCapturePhotoSettings *settings = [AVCapturePhotoSettings photoSettingsWithFormat:@{ AVVideoCodecKey: AVVideoCodecTypeJPEG }];
        if ([self->_photos.supportedFlashModes containsObject:@(flash)]) settings.flashMode = flash;
        [self->_photos capturePhotoWithSettings:settings delegate:photo];
    });
}

- (void)record:(PhoneCall *)call {
    if (![self isFreeFor:call]) return;
    VenuleFilm *film = [[VenuleFilm alloc] init];
    film.call = call;
    film.keep = film;
    __weak VenuleFilm *weakFilm = film;
    film.recorded = ^{
        VenuleFilm *done = weakFilm;
        dispatch_async(cameraQueue(), ^{ [self endFilm:done]; });
        onMain(^{ if (self->_film == done) self->_film = nil; });
    };
    call.onCancel = ^{
        film.cancelled = YES;
        dispatch_async(cameraQueue(), ^{ [film stop]; });
    };
    _film = film;
    CGFloat angle = _rotation.videoRotationAngleForHorizonLevelCapture;
    dispatch_async(cameraQueue(), ^{
        if ([self startFilm:film angle:angle]) {
            onMain(^{ [self turnPreview]; });
            return;
        }
        film.recorded();
        film.keep = nil;
        [call failWithReason:@"unavailable"];
    });
}

/// Camera queue.
- (BOOL)startFilm:(VenuleFilm *)film angle:(CGFloat)angle {
#if !VENULE_WITHOUT_MICROPHONE
    AVCaptureDevice *microphone = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
    film.microphone = microphone ? [AVCaptureDeviceInput deviceInputWithDevice:microphone error:nil] : nil;
#endif
    film.output = [[AVCaptureMovieFileOutput alloc] init];
    film.otherAppPlayed = AVAudioSession.sharedInstance.isOtherAudioPlaying;
    if (film.stopped || !film.microphone || !_session.isRunning) return NO;
    [_session beginConfiguration];
    if ([_session canSetSessionPreset:AVCaptureSessionPreset1920x1080]) _session.sessionPreset = AVCaptureSessionPreset1920x1080;
    else _session.sessionPreset = AVCaptureSessionPresetHigh;
    BOOL works = [_session canAddInput:film.microphone] && [_session canAddOutput:film.output];
    if (works) {
        [_session addInput:film.microphone];
        [_session addOutput:film.output];
    }
    [_session commitConfiguration];
    [self applyZoom];
    AVCaptureConnection *connection = [film.output connectionWithMediaType:AVMediaTypeVideo];
    if (!works || !connection.isActive) return NO;
    if ([connection isVideoRotationAngleSupported:angle]) connection.videoRotationAngle = angle;
    if ([film.output.availableVideoCodecTypes containsObject:AVVideoCodecTypeH264])
        [film.output setOutputSettings:@{ AVVideoCodecKey: AVVideoCodecTypeH264 } forConnection:connection];
    long long limit = [film.call arg:1].longLongValue;
    if (limit > 0) film.output.maxRecordedDuration = CMTimeMake(limit, 1000);
    NSString *file = [NSString stringWithFormat:@"venule-%@.mov", NSUUID.UUID.UUIDString];
    [film.output startRecordingToOutputFileURL:[NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:file]]
                             recordingDelegate:film];
    return YES;
}

/// Goes back to photos, and gives the microphone back. Camera queue.
- (void)endFilm:(VenuleFilm *)film {
    [_session beginConfiguration];
    if (film.output && [_session.outputs containsObject:film.output]) [_session removeOutput:film.output];
    if (film.microphone && [_session.inputs containsObject:film.microphone]) [_session removeInput:film.microphone];
    _session.sessionPreset = AVCaptureSessionPresetPhoto;
    [_session commitConfiguration];
    [self applyZoom];
    onMain(^{ [self turnPreview]; });
    // Music from another app stopped for the recording. Sound of this app's own didn't play then, so none is cut off.
    if (film.otherAppPlayed) {
        [AVAudioSession.sharedInstance setActive:NO withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation error:nil];
    }
}

- (void)stopFilm:(PhoneCall *)call {
    VenuleFilm *film = _film;
    if (film) dispatch_async(cameraQueue(), ^{ [film stop]; });
    [call replyWithValues:@[] body:nil];
}

// ---- Codes ----

/// Looks for `kinds`, or nothing when nil.
- (void)scanFor:(NSArray<NSString *> *)kinds {
    dispatch_async(cameraQueue(), ^{
        NSMutableSet<AVMetadataObjectType> *types = [NSMutableSet set];
        for (NSString *kind in kinds) [types addObject:codeTypes()[kind]];
        [types intersectSet:[NSSet setWithArray:self->_codes.availableMetadataObjectTypes]];
        self->_codes.metadataObjectTypes = types.allObjects;
    });
}
- (void)captureOutput:(AVCaptureOutput *)output didOutputMetadataObjects:(NSArray<AVMetadataObject *> *)objects
       fromConnection:(AVCaptureConnection *)connection {
    (void)output; (void)connection;
    if (_closed || !g_scan) return;
    for (AVMetadataObject *object in objects) {
        if (![object isKindOfClass:AVMetadataMachineReadableCodeObject.class]) continue;
        NSString *text = ((AVMetadataMachineReadableCodeObject *)object).stringValue;
        CGRect at = [_preview.picture transformedMetadataObjectForMetadataObject:object].bounds;
        // The camera sees more than its place on screen shows.
        BOOL visible = CGRectContainsPoint(_preview.bounds, CGPointMake(CGRectGetMidX(at), CGRectGetMidY(at)));
        if (text && visible) sawCode(object.type, text, at);
    }
}
@end

// ---- Services ----

static void openCamera(PhoneCall *call) {
    BOOL front = [[call arg:1] isEqual:@"front"];
    AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
        mediaType:AVMediaTypeVideo position:front ? AVCaptureDevicePositionFront : AVCaptureDevicePositionBack];
    if (!device) { [call failWithReason:@"unavailable"]; return; } // The simulator has none.
    askFor(AVMediaTypeVideo, call, ^{
        [g_camera giveWay];
        g_camera = [[VenuleLiveCamera alloc] initWithCall:call device:device];
        [g_camera open];
    });
}

static void scan(PhoneCall *call) {
    NSMutableArray<NSString *> *kinds = [NSMutableArray array];
    for (NSString *kind in call.args.count ? call.args : codeTypes().allKeys) if (codeTypes()[kind]) [kinds addObject:kind];
    if (!kinds.count) { [call failWithReason:@"unavailable"]; return; }
    [g_scan failWithReason:@"cancelled"];
    g_scan.onCancel = nil;
    g_scan = call;
    g_kinds = kinds;
    g_seen = [NSMutableDictionary dictionary];
    __weak PhoneCall *weakCall = call;
    call.onCancel = ^{
        if (g_scan != weakCall) return;
        g_scan = nil;
        g_kinds = nil;
        [g_camera scanFor:nil];
    };
    [g_camera scanFor:kinds];
    [call sendValues:[@[@"reading"] arrayByAddingObjectsFromArray:kinds] body:nil];
}

static PhoneService withCamera(void (^work)(VenuleLiveCamera *camera, PhoneCall *call)) {
    return ^(PhoneCall *call) {
        if (g_camera) work(g_camera, call);
        else [call failWithReason:@"no camera open"];
    };
}

__attribute__((constructor)) static void registerLiveCamera(void) {
    PhoneRegister(@"live_camera.open", ^(PhoneCall *call) { openCamera(call); });
    PhoneRegister(@"live_camera.scan", ^(PhoneCall *call) { scan(call); });
    PhoneRegister(@"live_camera.photo", withCamera(^(VenuleLiveCamera *camera, PhoneCall *call) { [camera takePhoto:call]; }));
    PhoneRegister(@"live_camera.torch", withCamera(^(VenuleLiveCamera *camera, PhoneCall *call) { [camera torch:call]; }));
    PhoneRegister(@"live_camera.zoom", withCamera(^(VenuleLiveCamera *camera, PhoneCall *call) { [camera zoom:call]; }));
    PhoneRegister(@"live_camera.focus", withCamera(^(VenuleLiveCamera *camera, PhoneCall *call) { [camera focus:call]; }));
    PhoneRegister(@"live_camera.stop", withCamera(^(VenuleLiveCamera *camera, PhoneCall *call) { [camera stopFilm:call]; }));
#if VENULE_WITHOUT_MICROPHONE
    PhoneRefuse(@"live_camera.record");
#else
    PhoneRegister(@"live_camera.record", withCamera(^(VenuleLiveCamera *camera, PhoneCall *call) {
        // Asked again after the answer: by then the camera may be closed, or busy.
        (void)camera;
        askFor(AVMediaTypeAudio, call, ^{
            if (g_camera) [g_camera record:call];
            else [call failWithReason:@"no camera open"];
        });
    }));
#endif
}
#endif
