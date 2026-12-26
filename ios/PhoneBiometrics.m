// Biometric and passcode authentication via LocalAuthentication. Wire format: framework/core/biometrics.blood.
#import "PhoneServices.h"
#import <LocalAuthentication/LocalAuthentication.h>

#if VENULE_WITHOUT_BIOMETRICS
__attribute__((constructor)) static void refuseBiometricsService(void) { PhoneRefuse(@"biometrics.authenticate"); }
#else

static NSString *biometricReasonFor(NSError *error) {
    if (!error) return @"failed";
    if ([error.domain isEqualToString:LAErrorDomain]) {
        switch (error.code) {
            case LAErrorUserCancel:
            case LAErrorSystemCancel:
            case LAErrorAppCancel:
                return @"cancelled";
            case LAErrorPasscodeNotSet:
            case LAErrorBiometryNotEnrolled:
                return @"not set up";
            case LAErrorBiometryNotAvailable:
            case LAErrorBiometryLockout:
                return @"unavailable";
            default:
                break;
        }
    }
    return [@"failed: " stringByAppendingString:error.localizedDescription ?: @"authentication failed"];
}

static void handleAuthenticate(PhoneCall *call) {
    NSString *reason = [call arg:0];
    if (reason.length == 0) reason = @"Confirm your identity";

    LAContext *context = [[LAContext alloc] init];
    NSError *checkError = nil;
    if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&checkError]) {
        [call failWithReason:biometricReasonFor(checkError)];
        return;
    }

    call.onCancel = ^{ [context invalidate]; };
    [context evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:reason
                      reply:^(BOOL success, NSError *evalError) {
                          if (success) [call replyWithValues:@[] body:nil];
                          else [call failWithReason:biometricReasonFor(evalError)];
                      }];
}

__attribute__((constructor)) static void registerBiometricsService(void) {
    PhoneRegister(@"biometrics.authenticate", ^(PhoneCall *call) { handleAuthenticate(call); });
}
#endif
