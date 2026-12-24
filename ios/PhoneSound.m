// Sound playback (AVAudioPlayer) and AAC/m4a recording (AVAudioRecorder) with AVAudioSession handling.
// Wire formats: examples/host/sound.blood.
#import "PhoneFiles.h"
#import "PhoneServices.h"
#import <AVFoundation/AVFoundation.h>
#import <math.h>
#import <stdlib.h>

@class VenuleSoundManager;

@interface VenuleSoundPlayer : NSObject <AVAudioPlayerDelegate>
@property(nonatomic) uint32_t soundId;
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, strong) AVAudioPlayer *player;
@property(nonatomic, strong) dispatch_source_t timer;
@property(nonatomic) BOOL pausedByInterruption;
@property(nonatomic) BOOL finished;
@property(nonatomic, weak) VenuleSoundManager *manager;
@end

@interface VenuleSoundRecorder : NSObject <AVAudioRecorderDelegate>
@property(nonatomic) uint32_t soundId;
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, strong) AVAudioRecorder *recorder;
@property(nonatomic, strong) NSURL *fileURL;
@property(nonatomic, strong) dispatch_source_t timer;
@property(nonatomic) uint32_t limitSeconds;
@property(nonatomic) NSTimeInterval startTime;
@property(nonatomic) BOOL finished;
@property(nonatomic, weak) VenuleSoundManager *manager;
@end

@interface VenuleSoundManager : NSObject
- (void)playerFinished:(VenuleSoundPlayer *)p;
- (void)recorderFinished:(VenuleSoundRecorder *)r;
- (void)updateAudioSession;
@end

@implementation VenuleSoundPlayer
- (uint64_t)positionMs { return (uint64_t)llround(fmax(0.0, _player.currentTime) * 1000.0); }
- (uint64_t)durationMs { return (uint64_t)llround(fmax(0.0, _player.duration) * 1000.0); }

- (void)stopTimer {
    if (_timer) {
        dispatch_source_cancel(_timer);
        _timer = nil;
    }
}

- (void)startTimer {
    [self stopTimer];
    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 250 * NSEC_PER_MSEC), 250 * NSEC_PER_MSEC, 25 * NSEC_PER_MSEC);
    __weak VenuleSoundPlayer *weakSelf = self;
    dispatch_source_set_event_handler(timer, ^{
        VenuleSoundPlayer *s = weakSelf;
        if (!s || s.finished || !s.player.isPlaying) return;
        [s.call sendValues:@[@"position", @([s positionMs]).stringValue, @([s durationMs]).stringValue] body:nil];
    });
    _timer = timer;
    dispatch_resume(timer);
}

- (void)cleanup {
    [self stopTimer];
    _player.delegate = nil;
    [_player stop];
    _player = nil;
    _call = nil;
    [_manager playerFinished:self];
}

- (void)stopFromCancel {
    if (_finished) return;
    _finished = YES;
    [self cleanup];
}

- (void)stopFromCommand {
    if (_finished) return;
    _finished = YES;
    uint64_t pos = [self positionMs];
    PhoneCall *call = _call;
    [self cleanup];
    [call replyWithValues:@[@"stopped", @(pos).stringValue] body:nil];
}

- (void)audioPlayerDidFinishPlaying:(AVAudioPlayer *)player successfully:(BOOL)flag {
    (void)player;
    if (_finished) return;
    _finished = YES;
    uint64_t dur = [self durationMs];
    PhoneCall *call = _call;
    [self cleanup];
    if (flag) [call replyWithValues:@[@"finished", @(dur).stringValue] body:nil];
    else [call failWithReason:@"playback decode failed"];
}

- (void)audioPlayerDecodeErrorDidOccur:(AVAudioPlayer *)player error:(NSError *)error {
    (void)player;
    if (_finished) return;
    _finished = YES;
    PhoneCall *call = _call;
    [self cleanup];
    [call failWithReason:error.localizedDescription ?: @"playback decode failed"];
}
@end

@implementation VenuleSoundRecorder
- (void)stopTimer {
    if (_timer) {
        dispatch_source_cancel(_timer);
        _timer = nil;
    }
}

- (void)finishAndDeliver {
    if (_finished) return;
    _finished = YES;
    [self stopTimer];
    uint64_t elapsed = (uint64_t)llround(fmax(0.0, CACurrentMediaTime() - _startTime) * 1000.0);
    _recorder.delegate = nil;
    [_recorder stop];
    _recorder = nil;
    NSURL *url = _fileURL;
    _fileURL = nil;
    PhoneCall *call = _call;
    _call = nil;
    [_manager recorderFinished:self];

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSData *bytes = url ? [NSData dataWithContentsOfURL:url] : nil;
        if (url) [NSFileManager.defaultManager removeItemAtURL:url error:nil];
        if (bytes.length > 0) {
            [call replyWithValues:@[@"finished", @(elapsed).stringValue, @"audio/mp4"] body:bytes];
        } else {
            [call failWithReason:@"recording failed"];
        }
    });
}

- (void)cancel {
    if (_finished) return;
    _finished = YES;
    [self stopTimer];
    _recorder.delegate = nil;
    [_recorder stop];
    [_recorder deleteRecording];
    _recorder = nil;
    if (_fileURL) [NSFileManager.defaultManager removeItemAtURL:_fileURL error:nil];
    _fileURL = nil;
    _call = nil;
    [_manager recorderFinished:self];
}

- (void)audioRecorderDidFinishRecording:(AVAudioRecorder *)recorder successfully:(BOOL)flag {
    (void)recorder;
    if (_finished) return;
    if (flag) [self finishAndDeliver];
    else {
        PhoneCall *call = _call;
        [self cancel];
        [call failWithReason:@"recording failed"];
    }
}

- (void)audioRecorderEncodeErrorDidOccur:(AVAudioRecorder *)recorder error:(NSError *)error {
    (void)recorder;
    if (_finished) return;
    PhoneCall *call = _call;
    [self cancel];
    [call failWithReason:error.localizedDescription ?: @"recording failed"];
}
@end

@implementation VenuleSoundManager {
    NSMutableDictionary<NSNumber *, VenuleSoundPlayer *> *_players;
    NSMutableDictionary<NSNumber *, VenuleSoundRecorder *> *_recorders;
    uint32_t _nextId;
    BOOL _sessionActive;
}

- (instancetype)init {
    self = [super init];
    _players = [NSMutableDictionary dictionary];
    _recorders = [NSMutableDictionary dictionary];
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(onInterruption:) name:AVAudioSessionInterruptionNotification object:nil];
    [nc addObserver:self selector:@selector(onRouteChange:) name:AVAudioSessionRouteChangeNotification object:nil];
    [nc addObserver:self selector:@selector(onBackground:) name:UIApplicationDidEnterBackgroundNotification object:nil];
    return self;
}

- (BOOL)activateSessionForRecording:(BOOL)recording error:(NSError **)error {
    AVAudioSession *session = AVAudioSession.sharedInstance;
    AVAudioSessionCategory cat = (recording || _recorders.count > 0)
        ? AVAudioSessionCategoryPlayAndRecord : AVAudioSessionCategoryPlayback;
    AVAudioSessionCategoryOptions opts = (cat == AVAudioSessionCategoryPlayAndRecord)
        ? AVAudioSessionCategoryOptionDefaultToSpeaker : 0;
    if (![session setCategory:cat mode:AVAudioSessionModeDefault options:opts error:error]) return NO;
    if (![session setActive:YES error:error]) return NO;
    _sessionActive = YES;
    return YES;
}

- (void)updateAudioSession {
    if (_players.count == 0 && _recorders.count == 0 && _sessionActive) {
        _sessionActive = NO;
        [AVAudioSession.sharedInstance setActive:NO
                                     withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
                                           error:nil];
    }
}

- (void)playerFinished:(VenuleSoundPlayer *)p {
    [_players removeObjectForKey:@(p.soundId)];
    [self updateAudioSession];
}

- (void)recorderFinished:(VenuleSoundRecorder *)r {
    [_recorders removeObjectForKey:@(r.soundId)];
    [self updateAudioSession];
}

- (void)onInterruption:(NSNotification *)note {
    NSUInteger type = [note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
    if (type == AVAudioSessionInterruptionTypeBegan) {
        for (VenuleSoundPlayer *p in _players.allValues) {
            if (p.player.isPlaying) {
                [p.player pause];
                [p stopTimer];
                p.pausedByInterruption = YES;
                [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
            }
        }
        for (VenuleSoundRecorder *r in [_recorders.allValues copy]) {
            [r finishAndDeliver];
        }
    } else if (type == AVAudioSessionInterruptionTypeEnded) {
        NSUInteger opts = [note.userInfo[AVAudioSessionInterruptionOptionKey] unsignedIntegerValue];
        if (!(opts & AVAudioSessionInterruptionOptionShouldResume)) return;
        if (_players.count == 0) return;
        [AVAudioSession.sharedInstance setActive:YES error:nil];
        for (VenuleSoundPlayer *p in _players.allValues) {
            if (p.pausedByInterruption) {
                p.pausedByInterruption = NO;
                if ([p.player play]) {
                    [p startTimer];
                    [p.call sendValues:@[@"resumed", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
                }
            }
        }
    }
}

- (void)onRouteChange:(NSNotification *)note {
    NSUInteger reason = [note.userInfo[AVAudioSessionRouteChangeReasonKey] unsignedIntegerValue];
    if (reason != AVAudioSessionRouteChangeReasonOldDeviceUnavailable) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        for (VenuleSoundPlayer *p in self->_players.allValues) {
            if (p.player.isPlaying) {
                [p.player pause];
                [p stopTimer];
                [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
            }
        }
    });
}

- (void)onBackground:(NSNotification *)note {
    (void)note;
    for (VenuleSoundPlayer *p in _players.allValues) {
        if (p.player.isPlaying) {
            [p.player pause];
            [p stopTimer];
            [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
        }
    }
    for (VenuleSoundRecorder *r in [_recorders.allValues copy]) {
        [r finishAndDeliver];
    }
}

- (void)play:(PhoneCall *)call {
    NSString *name = [call arg:0];
    BOOL loop = [[call arg:1] isEqualToString:@"true"];
    float volume = [call arg:2].length ? [call arg:2].floatValue : 1.0f;
    if (volume < 0.0f) volume = 0.0f;
    if (volume > 1.0f) volume = 1.0f;
    NSData *body = call.body;

    if (!name.length && body.length == 0) { [call failWithReason:@"missing audio"]; return; }
    if (name.length && !PhoneValidFileName(name)) { [call failWithReason:@"invalid file name"]; return; }

    __block BOOL cancelled = NO;
    call.onCancel = ^{ cancelled = YES; };

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSError *err = nil;
        AVAudioPlayer *audio = nil;
        if (name.length) {
            NSURL *url = PhoneStoredFileURL(name);
            if (!url) { [call failWithReason:@"missing"]; return; }
            audio = [[AVAudioPlayer alloc] initWithContentsOfURL:url error:&err];
        } else {
            audio = [[AVAudioPlayer alloc] initWithData:body error:&err];
        }
        if (!audio) {
            [call failWithReason:err.localizedDescription ?: @"unsupported audio"];
            return;
        }
        [audio prepareToPlay];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (cancelled) return;
            NSError *sessErr = nil;
            if (![self activateSessionForRecording:NO error:&sessErr]) {
                [call failWithReason:sessErr.localizedDescription ?: @"audio session failed"];
                return;
            }
            uint32_t sid = ++self->_nextId;
            audio.numberOfLoops = loop ? -1 : 0;
            audio.volume = volume;
            VenuleSoundPlayer *p = [[VenuleSoundPlayer alloc] init];
            p.soundId = sid;
            p.call = call;
            p.player = audio;
            p.manager = self;
            audio.delegate = p;
            self->_players[@(sid)] = p;

            __weak VenuleSoundPlayer *weakP = p;
            call.onCancel = ^{ [weakP stopFromCancel]; };
            if (![audio play]) {
                [p stopFromCancel];
                [call failWithReason:@"playback failed"];
                return;
            }
            [call sendValues:@[@"started", @(sid).stringValue, @([p durationMs]).stringValue] body:nil];
            [p startTimer];
        });
    });
}

- (void)pause:(PhoneCall *)call {
    VenuleSoundPlayer *p = _players[@((uint32_t)[call arg:0].longLongValue)];
    if (!p) { [call failWithReason:@"not found"]; return; }
    p.pausedByInterruption = NO;
    [p.player pause];
    [p stopTimer];
    [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
    [call replyWithValues:@[] body:nil];
}

- (void)resume:(PhoneCall *)call {
    VenuleSoundPlayer *p = _players[@((uint32_t)[call arg:0].longLongValue)];
    if (!p) { [call failWithReason:@"not found"]; return; }
    NSError *err = nil;
    if (![self activateSessionForRecording:NO error:&err]) {
        [call failWithReason:err.localizedDescription ?: @"audio session failed"];
        return;
    }
    p.pausedByInterruption = NO;
    if (![p.player play]) { [call failWithReason:@"playback failed"]; return; }
    [p startTimer];
    [p.call sendValues:@[@"resumed", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
    [call replyWithValues:@[] body:nil];
}

- (void)seek:(PhoneCall *)call {
    VenuleSoundPlayer *p = _players[@((uint32_t)[call arg:0].longLongValue)];
    if (!p) { [call failWithReason:@"not found"]; return; }
    double sec = (double)strtoull([call arg:1].UTF8String, NULL, 10) / 1000.0;
    if (sec > p.player.duration) sec = p.player.duration;
    p.player.currentTime = sec;
    [p.call sendValues:@[@"position", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
    [call replyWithValues:@[] body:nil];
}

- (void)stop:(PhoneCall *)call {
    VenuleSoundPlayer *p = _players[@((uint32_t)[call arg:0].longLongValue)];
    if (!p) { [call failWithReason:@"not found"]; return; }
    [p stopFromCommand];
    [call replyWithValues:@[] body:nil];
}

- (void)record:(PhoneCall *)call {
    AVAuthorizationStatus auth = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (auth == AVAuthorizationStatusRestricted) { [call failWithReason:@"permission restricted"]; return; }
    if (auth != AVAuthorizationStatusAuthorized) { [call failWithReason:@"permission denied"]; return; }

    unsigned long long parsed = strtoull([call arg:0].UTF8String, NULL, 10);
    uint32_t limit = parsed == 0 ? 60 : (parsed > 3600 ? 3600 : (uint32_t)parsed);

    NSError *err = nil;
    if (![self activateSessionForRecording:YES error:&err]) {
        [call failWithReason:err.localizedDescription ?: @"audio session failed"];
        return;
    }

    NSURL *fileURL = [[NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES]
        URLByAppendingPathComponent:[NSString stringWithFormat:@"venule-rec-%@.m4a", NSUUID.UUID.UUIDString]];
    NSDictionary *settings = @{
        AVFormatIDKey: @(kAudioFormatMPEG4AAC),
        AVSampleRateKey: @44100.0,
        AVNumberOfChannelsKey: @1,
        AVEncoderBitRateKey: @64000,
    };
    AVAudioRecorder *rec = [[AVAudioRecorder alloc] initWithURL:fileURL settings:settings error:&err];
    if (!rec) {
        [self updateAudioSession];
        [call failWithReason:err.localizedDescription ?: @"unavailable"];
        return;
    }
    rec.meteringEnabled = YES;

    uint32_t sid = ++_nextId;
    VenuleSoundRecorder *r = [[VenuleSoundRecorder alloc] init];
    r.soundId = sid;
    r.call = call;
    r.recorder = rec;
    r.fileURL = fileURL;
    r.limitSeconds = limit;
    r.manager = self;
    rec.delegate = r;
    _recorders[@(sid)] = r;

    __weak VenuleSoundRecorder *weakR = r;
    call.onCancel = ^{ [weakR cancel]; };

    if (![rec recordForDuration:(NSTimeInterval)limit]) {
        [r cancel];
        [call failWithReason:@"unavailable"];
        return;
    }
    r.startTime = CACurrentMediaTime();
    [call sendValues:@[@"started", @(sid).stringValue] body:nil];

    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), 100 * NSEC_PER_MSEC, 20 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{
        VenuleSoundRecorder *s = weakR;
        if (!s || s.finished || !s.recorder.isRecording) return;
        [s.recorder updateMeters];
        float db = [s.recorder averagePowerForChannel:0];
        float linear = db <= -60.0f ? 0.0f : fminf(1.0f, powf(10.0f, db / 20.0f));
        uint64_t elapsed = (uint64_t)llround(fmax(0.0, CACurrentMediaTime() - s.startTime) * 1000.0);
        [s.call sendValues:@[@"level", [NSString stringWithFormat:@"%.3f", linear], @(elapsed).stringValue] body:nil];
    });
    r.timer = timer;
    dispatch_resume(timer);
}

- (void)recordStop:(PhoneCall *)call {
    VenuleSoundRecorder *r = _recorders[@((uint32_t)[call arg:0].longLongValue)];
    if (!r) { [call failWithReason:@"not found"]; return; }
    [r finishAndDeliver];
    [call replyWithValues:@[] body:nil];
}
@end

static VenuleSoundManager *sharedSound(void) {
    static VenuleSoundManager *manager;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ manager = [[VenuleSoundManager alloc] init]; });
    return manager;
}

__attribute__((constructor)) static void registerSoundServices(void) {
    PhoneRegister(@"sound.play", ^(PhoneCall *call) { [sharedSound() play:call]; });
    PhoneRegister(@"sound.pause", ^(PhoneCall *call) { [sharedSound() pause:call]; });
    PhoneRegister(@"sound.resume", ^(PhoneCall *call) { [sharedSound() resume:call]; });
    PhoneRegister(@"sound.seek", ^(PhoneCall *call) { [sharedSound() seek:call]; });
    PhoneRegister(@"sound.stop", ^(PhoneCall *call) { [sharedSound() stop:call]; });
    PhoneRegister(@"sound.record", ^(PhoneCall *call) { [sharedSound() record:call]; });
    PhoneRegister(@"sound.record_stop", ^(PhoneCall *call) { [sharedSound() recordStop:call]; });
}
