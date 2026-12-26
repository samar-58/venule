// Sound playback (foreground + background with MPNowPlayingInfoCenter and MPRemoteCommandCenter)
// and AAC/m4a recording (AVAudioRecorder) with AVAudioSession interruption handling.
// Wire formats: framework/core/sound.blood.
#import "PhoneFiles.h"
#import "PhoneServices.h"
#import "PhoneLanguages.h"
#import <AVFoundation/AVFoundation.h>
#import <MediaPlayer/MediaPlayer.h>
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
@property(nonatomic) BOOL background;
@property(nonatomic, copy) NSString *title;
@property(nonatomic, copy) NSString *artist;
@property(nonatomic, copy) NSString *album;
@property(nonatomic, strong) NSData *artworkData;
@property(nonatomic) BOOL canNext;
@property(nonatomic) BOOL canPrevious;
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
        // Nobody sees it move, and the app would get hours of these when it comes back.
        if (UIApplication.sharedApplication.applicationState == UIApplicationStateBackground) return;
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

static BOOL hasAudioBackgroundMode(void) {
    id modes = [NSBundle.mainBundle objectForInfoDictionaryKey:@"UIBackgroundModes"];
    return [modes isKindOfClass:[NSArray class]] && [(NSArray *)modes containsObject:@"audio"];
}

@implementation VenuleSoundManager {
    NSMutableDictionary<NSNumber *, VenuleSoundPlayer *> *_players;
    NSMutableDictionary<NSNumber *, VenuleSoundRecorder *> *_recorders;
    NSMutableArray<PhoneCall *> *_eventWatchers;
    uint32_t _nextId;
    uint32_t _focusBgId;
    BOOL _sessionActive;
    BOOL _remoteRegistered;
    UIBackgroundTaskIdentifier _betweenTracks; // Set for up to ten seconds after a track ended in the background.
    id _playTarget;
    id _pauseTarget;
    id _toggleTarget;
    id _stopTarget;
    id _nextTarget;
    id _prevTarget;
    id _seekTarget;
}

- (instancetype)init {
    self = [super init];
    _players = [NSMutableDictionary dictionary];
    _recorders = [NSMutableDictionary dictionary];
    _eventWatchers = [NSMutableArray array];
    _betweenTracks = UIBackgroundTaskInvalid;
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(onInterruption:) name:AVAudioSessionInterruptionNotification object:nil];
    [nc addObserver:self selector:@selector(onRouteChange:) name:AVAudioSessionRouteChangeNotification object:nil];
    [nc addObserver:self selector:@selector(onBackground:) name:UIApplicationDidEnterBackgroundNotification object:nil];
    return self;
}

- (void)emitEvent:(NSArray<NSString *> *)values {
    for (PhoneCall *watcher in [_eventWatchers copy]) {
        [watcher sendValues:values body:nil];
    }
}

- (VenuleSoundPlayer *)activeBackgroundPlayer {
    VenuleSoundPlayer *focused = _focusBgId ? _players[@(_focusBgId)] : nil;
    if (focused && focused.background && !focused.finished) return focused;
    VenuleSoundPlayer *fallback = nil;
    for (VenuleSoundPlayer *p in _players.allValues) {
        if (!p.background || p.finished) continue;
        if (!fallback || p.soundId > fallback.soundId) fallback = p;
    }
    _focusBgId = fallback ? fallback.soundId : 0;
    return fallback;
}

- (void)registerRemoteCommands {
    if (_remoteRegistered) return;
    _remoteRegistered = YES;
    MPRemoteCommandCenter *cc = MPRemoteCommandCenter.sharedCommandCenter;
    __weak VenuleSoundManager *weakSelf = self;

    _playTarget = [cc.playCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        (void)event;
        VenuleSoundManager *s = weakSelf;
        VenuleSoundPlayer *p = [s activeBackgroundPlayer];
        if (!p) return MPRemoteCommandHandlerStatusNoSuchContent;
        [s activateSessionForRecording:NO error:nil];
        p.pausedByInterruption = NO;
        if (!p.player.isPlaying) {
            if ([p.player play]) {
                [p startTimer];
                [p.call sendValues:@[@"resumed", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
            }
        }
        [s updateNowPlayingForPlayer:p];
        [s emitEvent:@[@"command", @"play"]];
        return MPRemoteCommandHandlerStatusSuccess;
    }];

    _pauseTarget = [cc.pauseCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        (void)event;
        VenuleSoundManager *s = weakSelf;
        VenuleSoundPlayer *p = [s activeBackgroundPlayer];
        if (!p) return MPRemoteCommandHandlerStatusNoSuchContent;
        p.pausedByInterruption = NO;
        if (p.player.isPlaying) {
            [p.player pause];
            [p stopTimer];
            [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
        }
        [s updateNowPlayingForPlayer:p];
        [s emitEvent:@[@"command", @"pause"]];
        return MPRemoteCommandHandlerStatusSuccess;
    }];

    _toggleTarget = [cc.togglePlayPauseCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        (void)event;
        VenuleSoundManager *s = weakSelf;
        VenuleSoundPlayer *p = [s activeBackgroundPlayer];
        if (!p) return MPRemoteCommandHandlerStatusNoSuchContent;
        p.pausedByInterruption = NO;
        if (p.player.isPlaying) {
            [p.player pause];
            [p stopTimer];
            [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
        } else {
            [s activateSessionForRecording:NO error:nil];
            if ([p.player play]) {
                [p startTimer];
                [p.call sendValues:@[@"resumed", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
            }
        }
        [s updateNowPlayingForPlayer:p];
        [s emitEvent:@[@"command", @"toggle"]];
        return MPRemoteCommandHandlerStatusSuccess;
    }];

    _stopTarget = [cc.stopCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        (void)event;
        VenuleSoundManager *s = weakSelf;
        VenuleSoundPlayer *p = [s activeBackgroundPlayer];
        if (!p) return MPRemoteCommandHandlerStatusNoSuchContent;
        [p stopFromCommand];
        [s endBetweenTracks]; // Whoever stops it wants no other.
        [s emitEvent:@[@"command", @"stop"]];
        return MPRemoteCommandHandlerStatusSuccess;
    }];

    _nextTarget = [cc.nextTrackCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        (void)event;
        VenuleSoundManager *s = weakSelf;
        VenuleSoundPlayer *p = [s activeBackgroundPlayer];
        if (!p || !p.canNext) return MPRemoteCommandHandlerStatusNoSuchContent;
        [s emitEvent:@[@"command", @"next"]];
        return MPRemoteCommandHandlerStatusSuccess;
    }];

    _prevTarget = [cc.previousTrackCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        (void)event;
        VenuleSoundManager *s = weakSelf;
        VenuleSoundPlayer *p = [s activeBackgroundPlayer];
        if (!p || !p.canPrevious) return MPRemoteCommandHandlerStatusNoSuchContent;
        [s emitEvent:@[@"command", @"previous"]];
        return MPRemoteCommandHandlerStatusSuccess;
    }];

    _seekTarget = [cc.changePlaybackPositionCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        VenuleSoundManager *s = weakSelf;
        VenuleSoundPlayer *p = [s activeBackgroundPlayer];
        if (!p || ![event isKindOfClass:[MPChangePlaybackPositionCommandEvent class]]) {
            return MPRemoteCommandHandlerStatusNoSuchContent;
        }
        double target = ((MPChangePlaybackPositionCommandEvent *)event).positionTime;
        if (target < 0.0) target = 0.0;
        if (target > p.player.duration) target = p.player.duration;
        p.player.currentTime = target;
        uint64_t posMs = [p positionMs];
        [p.call sendValues:@[@"position", @(posMs).stringValue, @([p durationMs]).stringValue] body:nil];
        [s updateNowPlayingForPlayer:p];
        [s emitEvent:@[@"command", @"seek", @(posMs).stringValue]];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
}

- (void)teardownRemoteCommands {
    if (!_remoteRegistered) return;
    _remoteRegistered = NO;
    MPRemoteCommandCenter *cc = MPRemoteCommandCenter.sharedCommandCenter;
    [cc.playCommand removeTarget:_playTarget];
    [cc.pauseCommand removeTarget:_pauseTarget];
    [cc.togglePlayPauseCommand removeTarget:_toggleTarget];
    [cc.stopCommand removeTarget:_stopTarget];
    [cc.nextTrackCommand removeTarget:_nextTarget];
    [cc.previousTrackCommand removeTarget:_prevTarget];
    [cc.changePlaybackPositionCommand removeTarget:_seekTarget];
    _playTarget = _pauseTarget = _toggleTarget = _stopTarget = _nextTarget = _prevTarget = _seekTarget = nil;
    cc.playCommand.enabled = NO;
    cc.pauseCommand.enabled = NO;
    cc.togglePlayPauseCommand.enabled = NO;
    cc.stopCommand.enabled = NO;
    cc.nextTrackCommand.enabled = NO;
    cc.previousTrackCommand.enabled = NO;
    cc.changePlaybackPositionCommand.enabled = NO;
}

- (void)updateNowPlayingForPlayer:(VenuleSoundPlayer *)p {
    if (!p || p.finished || !p.background) {
        MPNowPlayingInfoCenter.defaultCenter.nowPlayingInfo = nil;
        [self teardownRemoteCommands];
        return;
    }
    [self registerRemoteCommands];
    MPRemoteCommandCenter *cc = MPRemoteCommandCenter.sharedCommandCenter;
    cc.playCommand.enabled = YES;
    cc.pauseCommand.enabled = YES;
    cc.togglePlayPauseCommand.enabled = YES;
    cc.stopCommand.enabled = YES;
    cc.changePlaybackPositionCommand.enabled = YES;
    cc.nextTrackCommand.enabled = p.canNext;
    cc.previousTrackCommand.enabled = p.canPrevious;

    NSMutableDictionary<NSString *, id> *info = [NSMutableDictionary dictionary];
    info[MPMediaItemPropertyTitle] = p.title.length ? p.title : PhoneWord(@"audio", @"Audio");
    if (p.artist.length) info[MPMediaItemPropertyArtist] = p.artist;
    if (p.album.length) info[MPMediaItemPropertyAlbumTitle] = p.album;
    info[MPMediaItemPropertyPlaybackDuration] = @(fmax(0.0, p.player.duration));
    info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = @(fmax(0.0, p.player.currentTime));
    info[MPNowPlayingInfoPropertyPlaybackRate] = @(p.player.isPlaying ? 1.0 : 0.0);
    if (p.artworkData.length > 0) {
        UIImage *img = [UIImage imageWithData:p.artworkData];
        if (img) {
            info[MPMediaItemPropertyArtwork] =
                [[MPMediaItemArtwork alloc] initWithBoundsSize:img.size
                                                requestHandler:^UIImage *(CGSize size) {
                    (void)size;
                    return img;
                }];
        }
    }
    MPNowPlayingInfoCenter.defaultCenter.nowPlayingInfo = info;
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

/// Out of sight, an app that lets go of the audio session is stopped, and can't have it back. So it is kept while
/// the app picks the next track.
- (void)beginBetweenTracks {
    if (_betweenTracks != UIBackgroundTaskInvalid) return;
    __weak VenuleSoundManager *weakSelf = self;
    UIBackgroundTaskIdentifier task = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"Next track"
                                                                                 expirationHandler:^{ [weakSelf endBetweenTracks]; }];
    _betweenTracks = task;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        VenuleSoundManager *s = weakSelf;
        if (s && s->_betweenTracks == task) [s endBetweenTracks];
    });
}

- (void)endBetweenTracks {
    UIBackgroundTaskIdentifier task = _betweenTracks;
    if (task == UIBackgroundTaskInvalid) return;
    _betweenTracks = UIBackgroundTaskInvalid;
    [self updateNowPlayingForPlayer:[self activeBackgroundPlayer]];
    [self updateAudioSession];
    [UIApplication.sharedApplication endBackgroundTask:task];
}

- (void)updateAudioSession {
    if (_betweenTracks != UIBackgroundTaskInvalid) return;
    if (_players.count == 0 && _recorders.count == 0 && _sessionActive) {
        _sessionActive = NO;
        [AVAudioSession.sharedInstance setActive:NO
                                     withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
                                           error:nil];
    }
}

- (void)playerFinished:(VenuleSoundPlayer *)p {
    [_players removeObjectForKey:@(p.soundId)];
    if (p.background) {
        if (_focusBgId == p.soundId) _focusBgId = 0;
        if (![self activeBackgroundPlayer] && UIApplication.sharedApplication.applicationState == UIApplicationStateBackground)
            [self beginBetweenTracks];
        else [self updateNowPlayingForPlayer:[self activeBackgroundPlayer]];
    }
    [self updateAudioSession];
}

- (void)recorderFinished:(VenuleSoundRecorder *)r {
    [_recorders removeObjectForKey:@(r.soundId)];
    [self updateAudioSession];
}

- (void)onInterruption:(NSNotification *)note {
    NSUInteger type = [note.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (type == AVAudioSessionInterruptionTypeBegan) {
            BOOL anyAffected = NO;
            for (VenuleSoundPlayer *p in self->_players.allValues) {
                if (p.player.isPlaying) {
                    anyAffected = YES;
                    [p.player pause];
                    [p stopTimer];
                    p.pausedByInterruption = YES;
                    [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
                }
            }
            for (VenuleSoundRecorder *r in [self->_recorders.allValues copy]) {
                anyAffected = YES;
                [r finishAndDeliver];
            }
            VenuleSoundPlayer *bg = [self activeBackgroundPlayer];
            if (bg) [self updateNowPlayingForPlayer:bg];
            if (anyAffected || bg) [self emitEvent:@[@"interruption", @"call"]];
        } else if (type == AVAudioSessionInterruptionTypeEnded) {
            NSUInteger opts = [note.userInfo[AVAudioSessionInterruptionOptionKey] unsignedIntegerValue];
            BOOL shouldResume = (opts & AVAudioSessionInterruptionOptionShouldResume) != 0;
            BOOL hadPaused = NO;
            if (shouldResume && self->_players.count > 0) {
                [AVAudioSession.sharedInstance setActive:YES error:nil];
                for (VenuleSoundPlayer *p in self->_players.allValues) {
                    if (p.pausedByInterruption) {
                        hadPaused = YES;
                        p.pausedByInterruption = NO;
                        if ([p.player play]) {
                            [p startTimer];
                            [p.call sendValues:@[@"resumed", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
                        }
                    }
                }
            } else {
                for (VenuleSoundPlayer *p in self->_players.allValues) {
                    if (p.pausedByInterruption) {
                        hadPaused = YES;
                        p.pausedByInterruption = NO;
                    }
                }
            }
            VenuleSoundPlayer *bg = [self activeBackgroundPlayer];
            if (bg) [self updateNowPlayingForPlayer:bg];
            if (hadPaused || bg) {
                [self emitEvent:@[@"interruption", shouldResume ? @"ended-resume" : @"ended"]];
            }
        }
    });
}

- (void)onRouteChange:(NSNotification *)note {
    NSUInteger reason = [note.userInfo[AVAudioSessionRouteChangeReasonKey] unsignedIntegerValue];
    if (reason != AVAudioSessionRouteChangeReasonOldDeviceUnavailable) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        BOOL anyPaused = NO;
        for (VenuleSoundPlayer *p in self->_players.allValues) {
            if (p.player.isPlaying) {
                anyPaused = YES;
                [p.player pause];
                [p stopTimer];
                [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
            }
        }
        VenuleSoundPlayer *bg = [self activeBackgroundPlayer];
        if (bg) [self updateNowPlayingForPlayer:bg];
        if (anyPaused || bg) [self emitEvent:@[@"interruption", @"unplugged"]];
    });
}

- (void)onBackground:(NSNotification *)note {
    (void)note;
    for (VenuleSoundPlayer *p in _players.allValues) {
        if (!p.background && p.player.isPlaying) {
            [p.player pause];
            [p stopTimer];
            [p.call sendValues:@[@"paused", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
        }
    }
    for (VenuleSoundRecorder *r in [_recorders.allValues copy]) {
        [r finishAndDeliver];
    }
}

- (void)startPlay:(PhoneCall *)call
             name:(NSString *)name
        audioData:(NSData *)audioData
             loop:(BOOL)loop
           volume:(float)volume
       background:(BOOL)background
            title:(NSString *)title
           artist:(NSString *)artist
            album:(NSString *)album
          canNext:(BOOL)canNext
      canPrevious:(BOOL)canPrevious
      artworkData:(NSData *)artworkData {
    if (!name.length && audioData.length == 0) { [call failWithReason:@"missing audio"]; return; }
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
            audio = [[AVAudioPlayer alloc] initWithData:audioData error:&err];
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
            p.background = background;
            p.title = title;
            p.artist = artist;
            p.album = album;
            p.artworkData = artworkData;
            p.canNext = canNext;
            p.canPrevious = canPrevious;
            audio.delegate = p;
            self->_players[@(sid)] = p;
            if (background) self->_focusBgId = sid;

            __weak VenuleSoundPlayer *weakP = p;
            call.onCancel = ^{ [weakP stopFromCancel]; };
            if (![audio play]) {
                [p stopFromCancel];
                [call failWithReason:@"playback failed"];
                return;
            }
            if (background) call.answersSoon = NO;
            if (background) [self updateNowPlayingForPlayer:p];
            if (background) [self endBetweenTracks];
            [call sendValues:@[@"started", @(sid).stringValue, @([p durationMs]).stringValue] body:nil];
            [p startTimer];
        });
    });
}

- (void)play:(PhoneCall *)call {
    NSString *name = [call arg:0];
    BOOL loop = [[call arg:1] isEqualToString:@"true"];
    float volume = [call arg:2].length ? [call arg:2].floatValue : 1.0f;
    if (volume < 0.0f) volume = 0.0f;
    if (volume > 1.0f) volume = 1.0f;
    [self startPlay:call name:name audioData:call.body loop:loop volume:volume
         background:NO title:nil artist:nil album:nil canNext:NO canPrevious:NO artworkData:nil];
}

- (void)playBackground:(PhoneCall *)call {
    if (!hasAudioBackgroundMode()) {
        [call failWithReason:@"Info.plist missing UIBackgroundModes entry audio"];
        return;
    }
    NSString *name = [call arg:0];
    BOOL loop = [[call arg:1] isEqualToString:@"true"];
    float volume = [call arg:2].length ? [call arg:2].floatValue : 1.0f;
    if (volume < 0.0f) volume = 0.0f;
    if (volume > 1.0f) volume = 1.0f;
    NSString *title = [call arg:3];
    NSString *artist = [call arg:4];
    NSString *album = [call arg:5];
    BOOL canNext = [[call arg:6] isEqualToString:@"true"];
    BOOL canPrev = [[call arg:7] isEqualToString:@"true"];
    unsigned long long artLen = strtoull([call arg:8].UTF8String, NULL, 10);
    if (artLen > call.body.length) {
        [call failWithReason:@"malformed audio payload"];
        return;
    }
    NSUInteger audioLen = call.body.length - (NSUInteger)artLen;
    NSData *audioData = name.length ? nil : [call.body subdataWithRange:NSMakeRange(0, audioLen)];
    NSData *artworkData = artLen > 0 ? [call.body subdataWithRange:NSMakeRange(audioLen, (NSUInteger)artLen)] : nil;
    [self startPlay:call name:name audioData:audioData loop:loop volume:volume
         background:YES title:title artist:artist album:album canNext:canNext canPrevious:canPrev artworkData:artworkData];
}

- (void)nowPlaying:(PhoneCall *)call {
    VenuleSoundPlayer *p = _players[@((uint32_t)[call arg:0].longLongValue)];
    if (!p) { [call failWithReason:@"not found"]; return; }
    if (!p.background) { [call failWithReason:@"not background sound"]; return; }
    p.title = [call arg:1];
    p.artist = [call arg:2];
    p.album = [call arg:3];
    p.canNext = [[call arg:4] isEqualToString:@"true"];
    p.canPrevious = [[call arg:5] isEqualToString:@"true"];
    p.artworkData = call.body.length > 0 ? call.body : nil;
    _focusBgId = p.soundId;
    [self updateNowPlayingForPlayer:p];
    [call replyWithValues:@[] body:nil];
}

- (void)watchEvents:(PhoneCall *)call {
    [_eventWatchers addObject:call];
    __weak VenuleSoundManager *weakSelf = self;
    __weak PhoneCall *weakCall = call;
    call.onCancel = ^{
        VenuleSoundManager *s = weakSelf;
        PhoneCall *c = weakCall;
        if (s && c) [s->_eventWatchers removeObject:c];
    };
}

- (void)pause:(PhoneCall *)call {
    VenuleSoundPlayer *p = _players[@((uint32_t)[call arg:0].longLongValue)];
    if (!p) { [call failWithReason:@"not found"]; return; }
    p.pausedByInterruption = NO;
    [p.player pause];
    [p stopTimer];
    if (p.background) [self updateNowPlayingForPlayer:p];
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
    if (p.background) [self updateNowPlayingForPlayer:p];
    [p.call sendValues:@[@"resumed", @([p positionMs]).stringValue, @([p durationMs]).stringValue] body:nil];
    [call replyWithValues:@[] body:nil];
}

- (void)seek:(PhoneCall *)call {
    VenuleSoundPlayer *p = _players[@((uint32_t)[call arg:0].longLongValue)];
    if (!p) { [call failWithReason:@"not found"]; return; }
    double sec = (double)strtoull([call arg:1].UTF8String, NULL, 10) / 1000.0;
    if (sec > p.player.duration) sec = p.player.duration;
    p.player.currentTime = sec;
    if (p.background) [self updateNowPlayingForPlayer:p];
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
#if VENULE_WITHOUT_MICROPHONE
    [call failWithReason:@"permission denied"];
#else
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
#endif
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
    PhoneRegister(@"sound.play_background", ^(PhoneCall *call) { call.answersSoon = YES; [sharedSound() playBackground:call]; });
    PhoneRegister(@"sound.now_playing", ^(PhoneCall *call) { [sharedSound() nowPlaying:call]; });
    PhoneRegister(@"sound.watch_events", ^(PhoneCall *call) { [sharedSound() watchEvents:call]; });
    PhoneRegister(@"sound.pause", ^(PhoneCall *call) { [sharedSound() pause:call]; });
    PhoneRegister(@"sound.resume", ^(PhoneCall *call) { [sharedSound() resume:call]; });
    PhoneRegister(@"sound.seek", ^(PhoneCall *call) { [sharedSound() seek:call]; });
    PhoneRegister(@"sound.stop", ^(PhoneCall *call) { [sharedSound() stop:call]; });
    PhoneRegister(@"sound.record", ^(PhoneCall *call) { [sharedSound() record:call]; });
    PhoneRegister(@"sound.record_stop", ^(PhoneCall *call) { [sharedSound() recordStop:call]; });
}
