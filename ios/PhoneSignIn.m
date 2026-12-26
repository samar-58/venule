// The browser sheet for signing in, and Apple's own sheet. Wire formats, and what an app has to set up:
// framework/core/signin.blood. Nothing here may log an address or token.
#import "PhoneServices.h"
#import <AuthenticationServices/AuthenticationServices.h>
#import <Security/Security.h>

@interface VenuleSignIn : NSObject <ASWebAuthenticationPresentationContextProviding,
                                    ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding>
@property(nonatomic, strong) PhoneCall *call;
@property(nonatomic, strong) UIWindow *window;
@property(nonatomic, strong) ASWebAuthenticationSession *page;
@property(nonatomic, strong) ASAuthorizationController *sheet;
@end

/// The page or sheet that is open. There is never more than one.
static VenuleSignIn *g_open;

static NSString *nowMs(void) { return [NSString stringWithFormat:@"%lld", (long long)(NSDate.date.timeIntervalSince1970 * 1000.0)]; }

@implementation VenuleSignIn
/// Takes the call, once. Later answers find nothing to answer.
- (PhoneCall *)finish {
    PhoneCall *call = _call;
    _call = nil;
    _page = nil;
    _sheet = nil;
    if (g_open == self) g_open = nil;
    return call;
}

- (void)stop {
    ASWebAuthenticationSession *page = _page;
    ASAuthorizationController *sheet = _sheet;
    [self finish];
    [page cancel];
    [sheet cancel];
}

- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:(ASWebAuthenticationSession *)session {
    (void)session;
    return _window;
}

- (ASPresentationAnchor)presentationAnchorForAuthorizationController:(ASAuthorizationController *)controller {
    (void)controller;
    return _window;
}

- (void)authorizationController:(ASAuthorizationController *)controller didCompleteWithAuthorization:(ASAuthorization *)authorization {
    (void)controller;
    PhoneCall *call = [self finish];
    ASAuthorizationAppleIDCredential *who = authorization.credential;
    if (![who isKindOfClass:ASAuthorizationAppleIDCredential.class]) { [call failWithReason:@"unavailable"]; return; }
    NSString *(^text)(NSData *) = ^NSString *(NSData *data) {
        return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"" : @"";
    };
    [call replyWithValues:@[
        who.user ?: @"", who.email ?: @"", who.fullName.givenName ?: @"", who.fullName.familyName ?: @"",
        text(who.identityToken), text(who.authorizationCode), who.state ?: @"",
        NSBundle.mainBundle.bundleIdentifier ?: @"", nowMs(),
    ] body:nil];
}

- (void)authorizationController:(ASAuthorizationController *)controller didCompleteWithError:(NSError *)error {
    (void)controller;
    PhoneCall *call = [self finish];
    if ([error.domain isEqualToString:ASAuthorizationErrorDomain] && error.code == ASAuthorizationErrorCanceled) {
        [call failWithReason:@"cancelled"];
    } else if ([error.domain isEqualToString:ASAuthorizationErrorDomain] && error.code == ASAuthorizationErrorUnknown) {
        // What iOS says in both cases. When there is no Apple Account it has already shown a message about that itself.
        [call failWithReason:@"no Apple Account on this iPhone, or the app isn't signed with the entitlement com.apple.developer.applesignin"];
    } else {
        [call failWithReason:[@"failed: " stringByAppendingString:error.localizedDescription ?: @"Sign in with Apple"]];
    }
}
@end

/// 32 random bytes in base64url without padding, which is 43 characters. Nil if the system has none.
static NSString *randomText(void) {
    uint8_t bytes[32];
    if (SecRandomCopyBytes(kSecRandomDefault, sizeof bytes, bytes) != errSecSuccess) return nil;
    NSString *text = [[NSData dataWithBytes:bytes length:sizeof bytes] base64EncodedStringWithOptions:0];
    text = [text stringByReplacingOccurrencesOfString:@"+" withString:@"-"];
    text = [text stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
    return [text stringByReplacingOccurrencesOfString:@"=" withString:@""];
}

static void handlePrepare(PhoneCall *call) {
    NSString *verifier = randomText(), *state = randomText(), *nonce = randomText();
    if (!verifier || !state || !nonce) { [call failWithReason:@"unavailable"]; return; }
    [call replyWithValues:@[@"ios", verifier, state, nonce, nowMs()] body:nil];
}

/// Makes `call` the open sign-in. Nil, with the call failed, when that isn't possible.
static VenuleSignIn *openFor(PhoneCall *call) {
    if (g_open) { [call failWithReason:@"already open"]; return nil; }
    UIWindow *window = call.canvas.window;
    if (!window) { [call failWithReason:@"unavailable"]; return nil; }
    VenuleSignIn *signIn = [[VenuleSignIn alloc] init];
    signIn.call = call;
    signIn.window = window;
    g_open = signIn;
    __weak VenuleSignIn *weakSignIn = signIn;
    call.onCancel = ^{ [weakSignIn stop]; };
    return signIn;
}

static void handleWeb(PhoneCall *call) {
    NSURL *url = [NSURL URLWithString:[call arg:0]];
    NSURL *redirect = [NSURL URLWithString:[call arg:1]];
    BOOL hasCredentials = url.user.length || url.password.length;
    BOOL securePage = [url.scheme.lowercaseString isEqualToString:@"https"] && url.host.length && !hasCredentials;
    BOOL httpLocalhost = [url.scheme.lowercaseString isEqualToString:@"http"] && !hasCredentials &&
        ([url.host.lowercaseString isEqualToString:@"localhost"] || [url.host isEqualToString:@"127.0.0.1"] || [url.host isEqualToString:@"::1"]);
    if (!securePage && !httpLocalhost) {
        [call failWithReason:@"invalid url"];
        return;
    }
    if (!redirect.scheme.length || [redirect.scheme.lowercaseString isEqualToString:@"http"]) {
        [call failWithReason:@"invalid url"];
        return;
    }
    BOOL https = [redirect.scheme isEqualToString:@"https"];
    if (https && !(redirect.host.length && redirect.path.length)) { [call failWithReason:@"invalid url"]; return; }
    if (https) {
        if (@available(iOS 17.4, *)) {} else { [call failWithReason:@"an https redirect needs iOS 17.4"]; return; }
    }
    VenuleSignIn *signIn = openFor(call);
    if (!signIn) return;
    ASWebAuthenticationSessionCompletionHandler done = ^(NSURL *answer, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            PhoneCall *open = [signIn finish];
            if (answer) { [open replyWithValues:@[answer.absoluteString, nowMs()] body:nil]; return; }
            BOOL closed = [error.domain isEqualToString:ASWebAuthenticationSessionErrorDomain]
                && error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin;
            // iOS also calls it cancelled when the app isn't associated with the domain of an https redirect, but says why.
            NSString *why = https ? error.userInfo[NSLocalizedFailureReasonErrorKey] : nil;
            [open failWithReason:why ?: (closed ? @"cancelled" : @"unavailable")];
        });
    };
    // The session itself takes the redirect, so other links still reach PhoneLinkOpened and this one never does.
    if (@available(iOS 17.4, *)) {
        ASWebAuthenticationSessionCallback *callback = https
            ? [ASWebAuthenticationSessionCallback callbackWithHTTPSHost:redirect.host path:redirect.path]
            : [ASWebAuthenticationSessionCallback callbackWithCustomScheme:redirect.scheme];
        signIn.page = [[ASWebAuthenticationSession alloc] initWithURL:url callback:callback completionHandler:done];
    } else {
        signIn.page = [[ASWebAuthenticationSession alloc] initWithURL:url callbackURLScheme:redirect.scheme completionHandler:done];
    }
    signIn.page.presentationContextProvider = signIn;
    if (![signIn.page start]) [[signIn finish] failWithReason:@"unavailable"];
}

/// A development build carries its profile, which says what it may be signed for. An App Store build has none.
static BOOL profileLacksApple(void) {
    NSURL *url = [NSBundle.mainBundle URLForResource:@"embedded" withExtension:@"mobileprovision"];
    NSData *profile = url ? [NSData dataWithContentsOfURL:url] : nil;
    NSData *name = [@"com.apple.developer.applesignin" dataUsingEncoding:NSUTF8StringEncoding];
    return profile && [profile rangeOfData:name options:0 range:NSMakeRange(0, profile.length)].location == NSNotFound;
}

static void handleApple(PhoneCall *call) {
    if (profileLacksApple()) {
        [call failWithReason:@"the app isn't signed with the entitlement com.apple.developer.applesignin"];
        return;
    }
    VenuleSignIn *signIn = openFor(call);
    if (!signIn) return;
    ASAuthorizationAppleIDRequest *request = [[[ASAuthorizationAppleIDProvider alloc] init] createRequest];
    if ([call arg:0].length) request.requestedScopes = @[ASAuthorizationScopeFullName, ASAuthorizationScopeEmail];
    request.nonce = [call arg:1];
    request.state = [call arg:2];
    signIn.sheet = [[ASAuthorizationController alloc] initWithAuthorizationRequests:@[request]];
    signIn.sheet.delegate = signIn;
    signIn.sheet.presentationContextProvider = signIn;
    [signIn.sheet performRequests];
}

static void handleAppleState(PhoneCall *call) {
    if (![call arg:0].length) { [call failWithReason:@"no user"]; return; }
    [[[ASAuthorizationAppleIDProvider alloc] init] getCredentialStateForUserID:[call arg:0]
        completion:^(ASAuthorizationAppleIDProviderCredentialState state, NSError *error) {
            // An unknown person comes with an error as well as the state.
            NSString *name = nil;
            switch (state) {
                case ASAuthorizationAppleIDProviderCredentialAuthorized: name = @"authorized"; break;
                case ASAuthorizationAppleIDProviderCredentialRevoked: name = error ? nil : @"revoked"; break; // It is 0.
                case ASAuthorizationAppleIDProviderCredentialNotFound: name = @"not-found"; break;
                case ASAuthorizationAppleIDProviderCredentialTransferred: name = @"transferred"; break;
            }
            if (name) [call replyWithValues:@[name] body:nil];
            else [call failWithReason:[@"failed: " stringByAppendingString:error.localizedDescription ?: @"Sign in with Apple"]];
        }];
}

__attribute__((constructor)) static void registerSignIn(void) {
    PhoneRegister(@"sign_in.prepare", ^(PhoneCall *call) { handlePrepare(call); });
    PhoneRegister(@"sign_in.web", ^(PhoneCall *call) { handleWeb(call); });
    // The sheet belongs to the app, so its answer can't come later than the app.
    PhoneRegister(@"sign_in.resume", ^(PhoneCall *call) { [call failWithReason:@"cancelled"]; });
    PhoneRegister(@"sign_in.apple", ^(PhoneCall *call) { handleApple(call); });
    PhoneRegister(@"sign_in.apple_state", ^(PhoneCall *call) { handleAppleState(call); });
}
