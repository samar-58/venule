package dev.venule;

import android.os.Build;
import android.window.BackEvent;
import android.window.OnBackAnimationCallback;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

/**
 * Going back from Android 13 on, where the app says beforehand whether it wants to. When it doesn't, Android shows
 * the home screen behind it as the finger moves. Since Android 14 the app is told where the finger is. Older versions
 * send a key: see venule_key_code in app_host.c. This class isn't loaded there.
 */
final class BackGesture {
    private BackGesture() {}

    static OnBackInvokedCallback listen(VenuleActivity activity) {
        OnBackInvokedCallback callback = Build.VERSION.SDK_INT >= 34 ? new Following() : () -> Native.backGesture(Native.BACK_GO, 0);
        activity.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
        return callback;
    }

    static void stop(VenuleActivity activity, Object callback) {
        activity.getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback((OnBackInvokedCallback) callback);
    }

    private static final class Following implements OnBackAnimationCallback {
        @Override public void onBackStarted(BackEvent event) { Native.backGesture(Native.BACK_START, event.getSwipeEdge() == BackEvent.EDGE_RIGHT ? -1 : 1); }
        // Always 0 from Android 15 on: see back_gesture in app_host.c.
        @Override public void onBackProgressed(BackEvent event) { if (event.getProgress() > 0) Native.backGesture(Native.BACK_MOVE, event.getProgress()); }
        @Override public void onBackCancelled() { Native.backGesture(Native.BACK_CANCEL, 0); }
        @Override public void onBackInvoked() { Native.backGesture(Native.BACK_GO, 0); }
    }
}
