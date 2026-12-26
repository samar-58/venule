package dev.venule.services;

import android.app.KeyguardManager;
import android.content.Intent;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Build;
import android.os.CancellationSignal;
import dev.venule.VenuleActivity;
import dev.venule.Call;

/** Biometric and device credential authentication. Wire format: framework/core/biometrics.blood. */
public final class Biometrics {
    private Biometrics() {}

    public static void authenticate(Call call) {
        VenuleActivity activity = VenuleActivity.current();
        String reason = call.arg(0).isEmpty() ? "Confirm your identity" : call.arg(0);
        KeyguardManager keyguard = activity.getSystemService(KeyguardManager.class);

        if (Build.VERSION.SDK_INT < 29) {
            authenticateKeyguard(activity, keyguard, reason, call);
            return;
        }

        BiometricManager manager = activity.getSystemService(BiometricManager.class);
        BiometricPrompt.Builder builder = new BiometricPrompt.Builder(activity).setTitle(reason);

        if (Build.VERSION.SDK_INT >= 30) {
            int allowed = BiometricManager.Authenticators.BIOMETRIC_WEAK
                | BiometricManager.Authenticators.DEVICE_CREDENTIAL;
            int status = manager != null ? manager.canAuthenticate(allowed) : BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE;
            if (status == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED) {
                call.fail("not set up");
                return;
            }
            if (status != BiometricManager.BIOMETRIC_SUCCESS) {
                if (keyguard != null && keyguard.isDeviceSecure()) {
                    allowed = BiometricManager.Authenticators.DEVICE_CREDENTIAL;
                } else if (keyguard != null && !keyguard.isDeviceSecure()) {
                    call.fail("not set up");
                    return;
                } else {
                    call.fail("unavailable");
                    return;
                }
            }
            builder.setAllowedAuthenticators(allowed);
        } else {
            int status = manager != null ? manager.canAuthenticate() : BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE;
            if (status != BiometricManager.BIOMETRIC_SUCCESS && (keyguard == null || !keyguard.isDeviceSecure())) {
                call.fail(status == BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED || keyguard != null
                    ? "not set up" : "unavailable");
                return;
            }
            builder.setDeviceCredentialAllowed(true);
        }

        CancellationSignal signal = new CancellationSignal();
        call.onCancel(signal::cancel);
        builder.build().authenticate(signal, activity.getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
            @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                call.reply();
            }

            @Override public void onAuthenticationError(int code, CharSequence message) {
                call.fail(errorReason(code, message));
            }
        });
    }

    private static void authenticateKeyguard(VenuleActivity activity, KeyguardManager keyguard, String reason, Call call) {
        if (keyguard == null) { call.fail("unavailable"); return; }
        if (!keyguard.isDeviceSecure()) { call.fail("not set up"); return; }
        Intent intent = keyguard.createConfirmDeviceCredentialIntent(reason, null);
        if (intent == null) { call.fail("not set up"); return; }
        activity.startForResult(intent, call, null);
    }

    public static void authenticateDone(Call call, String keep, int code, Intent data) {
        if (code == VenuleActivity.RESULT_OK) call.reply();
        else call.fail("cancelled");
    }

    private static String errorReason(int code, CharSequence message) {
        switch (code) {
            case BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED:
            case BiometricPrompt.BIOMETRIC_ERROR_CANCELED:
                return "cancelled";
            case BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS:
            case BiometricPrompt.BIOMETRIC_ERROR_NO_DEVICE_CREDENTIAL:
                return "not set up";
            case BiometricPrompt.BIOMETRIC_ERROR_HW_NOT_PRESENT:
            case BiometricPrompt.BIOMETRIC_ERROR_HW_UNAVAILABLE:
            case BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT:
            case BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT:
                return "unavailable";
            default:
                return "failed: " + (message != null ? message.toString() : "authentication failed");
        }
    }
}
