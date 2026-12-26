// Web pages and video inside the app. Wire formats: framework/core/embeds.blood.
#import "PhoneEmbeds.h"
#import "PhoneFiles.h"
#import <AVKit/AVKit.h>
#import <WebKit/WebKit.h>

/// One embed: the visible part of a view that may be larger, or partly scrolled away.
@interface VenuleEmbed : UIView
@property(nonatomic) UIView *content;
@property(nonatomic) UIViewController *controller; // For video.
@property(nonatomic, copy) void (^shown)(BOOL on);
@property(nonatomic) BOOL placed;
@end

@implementation VenuleEmbed
- (void)show:(BOOL)on {
    if (self.hidden != on) return;
    self.hidden = !on;
    // Not before the first time it is drawn, which comes a little after the app asks for it.
    if (_shown && _placed) _shown(on);
    _placed = _placed || on;
}
- (void)close {
    [self show:NO];
    [_controller willMoveToParentViewController:nil];
    [self removeFromSuperview];
    [_controller removeFromParentViewController];
}
@end

static NSMutableDictionary<NSNumber *, VenuleEmbed *> *openEmbeds(void) {
    static NSMutableDictionary<NSNumber *, VenuleEmbed *> *embeds;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ embeds = [NSMutableDictionary dictionary]; });
    return embeds;
}

static NSData *g_places;

static void placeAll(void) {
    NSMutableDictionary<NSNumber *, VenuleEmbed *> *hidden = [openEmbeds() mutableCopy];
    for (NSUInteger at = 0; at + 36 <= g_places.length; at += 36) {
        uint32_t slot;
        float n[8];
        [g_places getBytes:&slot range:NSMakeRange(at, 4)];
        [g_places getBytes:n range:NSMakeRange(at + 4, 32)];
        VenuleEmbed *embed = openEmbeds()[@(slot)];
        if (!embed) continue;
        embed.frame = CGRectMake(n[4], n[5], n[6], n[7]);
        embed.content.frame = CGRectMake(n[0] - n[4], n[1] - n[5], n[2], n[3]);
        [embed show:YES];
        [hidden removeObjectForKey:@(slot)];
    }
    for (VenuleEmbed *embed in hidden.allValues) [embed show:NO];
}

void PhoneShowEmbed(PhoneCall *call, UIView *content, UIViewController *controller, void (^shown)(BOOL on), void (^stop)(void)) {
    NSNumber *slot = @([call arg:0].intValue);
    [openEmbeds()[slot] close];
    VenuleEmbed *embed = [[VenuleEmbed alloc] initWithFrame:CGRectZero];
    embed.clipsToBounds = YES;
    embed.hidden = YES;
    embed.shown = shown;
    embed.content = content;
    embed.controller = controller;
    // Not `presenter`, which may be a dialog: iOS ends an app that puts a view inside another controller's.
    UIViewController *parent = call.canvas.window.rootViewController;
    if (controller) [parent addChildViewController:controller];
    [embed addSubview:content];
    [call.canvas addSubview:embed];
    [controller didMoveToParentViewController:parent];
    openEmbeds()[slot] = embed;
    call.onCancel = ^{
        stop();
        [embed close];
        if (openEmbeds()[slot] == embed) [openEmbeds() removeObjectForKey:slot];
    };
    placeAll();
}

// ---- Web pages ----

@interface VenuleWebDelegate : NSObject <WKNavigationDelegate, WKScriptMessageHandler>
@property(nonatomic) PhoneCall *call;
@end

@implementation VenuleWebDelegate
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)controller;
    [_call sendValues:@[@"message", [message.body description]] body:nil];
}
- (void)webView:(WKWebView *)web didStartProvisionalNavigation:(WKNavigation *)navigation {
    (void)navigation;
    [_call sendValues:@[@"loading", web.URL.absoluteString ?: @""] body:nil];
}
- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    // `web.title` only catches up a little later.
    [web evaluateJavaScript:@"document.title" completionHandler:^(id title, NSError *error) {
        (void)error;
        [self.call sendValues:@[@"loaded", web.URL.absoluteString ?: @"", [title description] ?: @""] body:nil];
    }];
}
- (void)failed:(NSError *)error {
    if (error.code != NSURLErrorCancelled) [_call sendValues:@[@"failed", error.localizedDescription] body:nil];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)web; (void)navigation;
    [self failed:error];
}
- (void)webView:(WKWebView *)web didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)web; (void)navigation;
    [self failed:error];
}
- (void)webView:(WKWebView *)web decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    (void)web;
    NSString *scheme = action.request.URL.scheme.lowercaseString;
    if ([@[@"http", @"https", @"about"] containsObject:scheme ?: @""]) { decide(WKNavigationActionPolicyAllow); return; }
    decide(WKNavigationActionPolicyCancel);
    if ([@[@"tel", @"mailto", @"sms"] containsObject:scheme ?: @""])
        [UIApplication.sharedApplication openURL:action.request.URL options:@{} completionHandler:nil];
}
@end

static void openWeb(PhoneCall *call) {
    VenuleWebDelegate *delegate = [[VenuleWebDelegate alloc] init];
    delegate.call = call;
    WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
    configuration.allowsInlineMediaPlayback = YES;
    [configuration.userContentController addScriptMessageHandler:delegate name:@"venule"];
    [configuration.userContentController addUserScript:[[WKUserScript alloc]
        initWithSource:@"window.venule = { postMessage: (text) => webkit.messageHandlers.venule.postMessage(String(text)) }"
         injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO]];
    WKWebView *web = [[WKWebView alloc] initWithFrame:CGRectZero configuration:configuration];
    web.navigationDelegate = delegate;
    web.allowsBackForwardNavigationGestures = YES;
    PhoneShowEmbed(call, web, nil, nil, ^{
        [web stopLoading];
        [web.configuration.userContentController removeScriptMessageHandlerForName:@"venule"];
        delegate.call = nil; // The page's configuration keeps its delegate for a while.
    });
    NSString *address = [call arg:1];
    if (address.length) {
        NSURL *url = [NSURL URLWithString:address];
        if (url) [web loadRequest:[NSURLRequest requestWithURL:url]];
        else [call sendValues:@[@"failed", @"bad-url"] body:nil];
    } else {
        NSString *html = [[NSString alloc] initWithData:call.body encoding:NSUTF8StringEncoding] ?: @"";
        // Without this a page is laid out for a desktop and shrunk. Android doesn't do that.
        if (![html containsString:@"viewport"])
            html = [@"<meta name=viewport content='width=device-width, initial-scale=1'>" stringByAppendingString:html];
        [web loadHTMLString:html baseURL:nil];
    }
}

static void runScript(PhoneCall *call) {
    WKWebView *web = (WKWebView *)openEmbeds()[@([call arg:0].intValue)].content;
    if (![web isKindOfClass:WKWebView.class]) { [call failWithReason:@"no page"]; return; }
    [web evaluateJavaScript:[call arg:1] completionHandler:^(id result, NSError *error) {
        if (error) [call failWithReason:error.userInfo[@"WKJavaScriptExceptionMessage"] ?: error.localizedDescription];
        else [call replyWithValues:@[result ? [result description] : @"null"] body:nil];
    }];
}

// ---- Video ----

@interface VenuleVideo : NSObject
@property(nonatomic) PhoneCall *call;
@property(nonatomic) AVPlayer *player;
@end

@implementation VenuleVideo
- (void)start {
    [_player.currentItem addObserver:self forKeyPath:@"status" options:0 context:NULL];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(ended:)
                                               name:AVPlayerItemDidPlayToEndTimeNotification object:_player.currentItem];
}
- (void)stop {
    [_player pause];
    [_player.currentItem removeObserver:self forKeyPath:@"status"];
    [NSNotificationCenter.defaultCenter removeObserver:self];
}
- (void)observeValueForKeyPath:(NSString *)path ofObject:(id)item change:(NSDictionary *)change context:(void *)context {
    (void)path; (void)change; (void)context;
    AVPlayerItem *playing = item;
    if (playing.status == AVPlayerItemStatusReadyToPlay) {
        long long duration = (long long)(CMTimeGetSeconds(playing.duration) * 1000);
        [_call sendValues:@[@"ready", @(MAX(0, duration)).stringValue] body:nil];
        [_player play];
    } else if (playing.status == AVPlayerItemStatusFailed) {
        [_call sendValues:@[@"failed", @"can't play this video"] body:nil];
    }
}
- (void)ended:(NSNotification *)notification {
    (void)notification;
    if ([_call arg:2].boolValue) {
        [_player seekToTime:kCMTimeZero];
        [_player play];
    } else {
        [_call sendValues:@[@"ended"] body:nil];
    }
}
@end

static void openVideo(PhoneCall *call) {
    NSString *address = [call arg:1];
    NSURL *url = [address hasPrefix:@"asset:"]
        ? [NSBundle.mainBundle.resourceURL URLByAppendingPathComponent:[@"assets/" stringByAppendingString:[address substringFromIndex:6]]]
        : [NSURL URLWithString:address];
    NSDictionary *options = nil;
    if ([address hasPrefix:@"stored:"]) {
        url = PhoneStoredFileURL([address substringFromIndex:7]);
        if (!url) { [call failWithReason:@"missing"]; return; }
        // Stored files have no extension, which is all the player would go by.
        if (!url.pathExtension.length) options = @{ AVURLAssetOverrideMIMETypeKey: @"video/mp4" };
    }
    if (!url) { [call failWithReason:@"bad-url"]; return; }
    VenuleVideo *video = [[VenuleVideo alloc] init];
    video.call = call;
    video.player = [AVPlayer playerWithPlayerItem:[AVPlayerItem playerItemWithAsset:[AVURLAsset URLAssetWithURL:url options:options]]];
    AVPlayerViewController *controller = [[AVPlayerViewController alloc] init];
    controller.player = video.player;
    PhoneShowEmbed(call, controller.view, controller, nil, ^{ [video stop]; });
    [video start];
}

__attribute__((constructor)) static void registerEmbeds(void) {
    PhoneRegister(@"embeds.web", ^(PhoneCall *call) { openWeb(call); });
    PhoneRegister(@"embeds.run", ^(PhoneCall *call) { runScript(call); });
    PhoneRegister(@"embeds.video", ^(PhoneCall *call) { openVideo(call); });
    PhoneRegister(@"embeds.place", ^(PhoneCall *call) {
        g_places = call.body;
        placeAll();
        [call replyWithValues:@[] body:nil];
    });
}
