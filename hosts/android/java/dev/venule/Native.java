package dev.venule;

import android.content.Intent;
import android.content.res.AssetManager;
import android.graphics.Typeface;
import android.util.Log;
import java.io.IOException;
import java.lang.reflect.InvocationTargetException;

/** The border between Java and hosts/android/phone_java.c, which registers the native methods. */
final class Native {
    private Native() {}

    /** Hands a reply to the app. {@code state} is 0 for failed, 1 for done and 2 for more to come. */
    static native void reply(long call, int state, byte[] packed);
    /** Whether to call {@link VenuleActivity#elementsChanged} when they change. */
    static native void watch(boolean on);
    static native void press(long element);
    /** Moves the content under the point down by {@code amount}, all in pixels. */
    static native void scroll(float x, float y, float amount);

    /** Sends the app Back. False when it has nothing to go back from. */
    static native boolean back();
    static final int BACK_MOVE = 1, BACK_GO = 2, BACK_CANCEL = 3; // TOUCH_MOVE, _UP and _CANCEL in examples/host/touch.blood.
    /** Android's Back gesture, which has gone {@code part} of the app's width. */
    static native void backGesture(int phase, float part);
    /** The keyboard, or a system bar, takes up more or less of the window. */
    static native void insetsChanged();
    /** Touches that start in this part of the window, in pixels, are left to Android's views. */
    static native void typingArea(int left, int top, int right, int bottom);
    /** The app gets the touch now on Android's views, from where it started. */
    static native void giveUpTouch();
    /** Everything in the field being typed in, as UTF-8. The caret counts in pixels from the top of the text. */
    static native void typed(byte[] text, int caretTop, int caretBottom, int height);
    static native void typedReturn();

    // ---- Called from C, on the UI thread ----

    /** The library was loaded, perhaps in place of an older build. */
    static void loaded() {
        Call.abandonAll();
        dev.venule.services.Database.closeAll();
    }

    /**
     * Runs the service {@code camera.take_photo} as {@code services.Camera.takePhoto(call)}, so adding a
     * class is enough to add a service.
     */
    static void start(long id, int request, String service, byte[] args, byte[] body) {
        Call call = Call.start(id, request, service, args, body);
        if (VenuleActivity.current() == null) { call.fail("unavailable"); return; }
        invoke(call, "", new Class<?>[] {Call.class}, call);
    }

    /** What another app's screen answered: see {@link VenuleActivity#startForResult}. */
    static void done(Call call, String keep, int code, Intent data) {
        invoke(call, "Done", new Class<?>[] {Call.class, String.class, int.class, Intent.class}, call, keep, code, data);
    }

    private static void invoke(Call call, String suffix, Class<?>[] types, Object... values) {
        String service = call.service;
        try {
            int dot = service.indexOf('.');
            Class<?> type = Class.forName("dev.venule.services." + camel(service.substring(0, dot), true));
            type.getMethod(camel(service.substring(dot + 1), false) + suffix, types).invoke(null, values);
        } catch (ClassNotFoundException | NoSuchMethodException | StringIndexOutOfBoundsException e) {
            call.fail("unknown service: " + service);
        } catch (InvocationTargetException e) {
            Log.e("VenulePhone", service, e.getCause());
            if (e.getCause() instanceof SecurityException) call.fail("permission denied");
            else call.fail(String.valueOf(e.getCause().getMessage()));
        } catch (IllegalAccessException e) {
            call.fail(e);
        }
    }

    static void cancel(long id) { Call.cancel(id); }

    static void closeKeyboard() { dev.venule.services.Typing.close(); }
    static void showKeyboard() { dev.venule.services.Typing.showKeyboard(); }

    /** The font in assets/fonts whose name starts with the number {@code face}, or null. */
    static Typeface font(int face) throws IOException {
        AssetManager assets = VenuleActivity.current().getAssets();
        for (String name : assets.list("fonts")) {
            if (name.startsWith(face + "-")) return Typeface.createFromAsset(assets, "fonts/" + name);
        }
        return null;
    }

    private static String camel(String name, boolean upper) {
        StringBuilder out = new StringBuilder();
        for (char c : name.toCharArray()) {
            if (c == '_') { upper = true; continue; }
            out.append(upper ? Character.toUpperCase(c) : c);
            upper = false;
        }
        return out.toString();
    }
}
