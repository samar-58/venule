// Device services (haptics, clipboard, open URL, share sheet, device info, keep screen awake)
// and runtime permissions (camera, location, notifications, open app settings) for Android.
// Wire formats are documented in examples/host/device.blood and examples/host/permissions.blood.

#include "phone.h"
#include "phone_jni.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/system_properties.h>
#include <unistd.h>

// ---- Haptics ------------------------------------------------------------------------------------

static void vibrate_effect(JNIEnv *env, ANativeActivity *activity, const char *kind) {
    jobject vibrator = NULL;
    if (activity->sdkVersion >= 31) {
        jobject vm = phone_jni_system_service(env, activity->clazz, "vibrator_manager");
        if (vm != NULL && !(*env)->ExceptionCheck(env)) {
            vibrator = phone_jni_call_object(env, vm, "getDefaultVibrator", "()Landroid/os/Vibrator;");
        }
        phone_jni_clear_exception(env);
    }
    if (vibrator == NULL) {
        vibrator = phone_jni_system_service(env, activity->clazz, "vibrator");
        phone_jni_clear_exception(env);
    }
    if (vibrator == NULL) return;

    jclass vib_cls = (*env)->GetObjectClass(env, vibrator);
    jmethodID has_vib = vib_cls != NULL ? (*env)->GetMethodID(env, vib_cls, "hasVibrator", "()Z") : NULL;
    if (has_vib == NULL || !(*env)->CallBooleanMethod(env, vibrator, has_vib) || phone_jni_clear_exception(env)) {
        return;
    }

    jclass eff_cls = (*env)->FindClass(env, "android/os/VibrationEffect");
    if (eff_cls == NULL || phone_jni_clear_exception(env)) return;

    jobject effect = NULL;
    if (strcmp(kind, "warning") == 0 || strcmp(kind, "error") == 0) {
        jmethodID create_wave = (*env)->GetStaticMethodID(
            env, eff_cls, "createWaveform", "([J[II)Landroid/os/VibrationEffect;");
        if (create_wave != NULL) {
            const jlong warn_t[4] = { 0, 25, 45, 35 };
            const jint warn_a[4] = { 0, 140, 0, 200 };
            const jlong err_t[6] = { 0, 30, 35, 30, 35, 45 };
            const jint err_a[6] = { 0, 180, 0, 180, 0, 255 };
            bool is_err = strcmp(kind, "error") == 0;
            jsize count = is_err ? 6 : 4;
            jlongArray timings = (*env)->NewLongArray(env, count);
            jintArray amps = (*env)->NewIntArray(env, count);
            if (timings != NULL && amps != NULL) {
                (*env)->SetLongArrayRegion(env, timings, 0, count, is_err ? err_t : warn_t);
                (*env)->SetIntArrayRegion(env, amps, 0, count, is_err ? err_a : warn_a);
                effect = (*env)->CallStaticObjectMethod(env, eff_cls, create_wave, timings, amps, (jint)-1);
            }
        }
    } else if (activity->sdkVersion >= 29) {
        jmethodID create_pre = (*env)->GetStaticMethodID(
            env, eff_cls, "createPredefined", "(I)Landroid/os/VibrationEffect;");
        if (create_pre != NULL) {
            // EFFECT_CLICK=0, EFFECT_DOUBLE_CLICK=1, EFFECT_TICK=2, EFFECT_HEAVY_CLICK=5.
            jint id = 0;
            if (strcmp(kind, "impact_light") == 0 || strcmp(kind, "selection") == 0) id = 2;
            else if (strcmp(kind, "impact_heavy") == 0) id = 5;
            else if (strcmp(kind, "success") == 0) id = 1;
            effect = (*env)->CallStaticObjectMethod(env, eff_cls, create_pre, id);
        }
    } else {
        jmethodID create_one = (*env)->GetStaticMethodID(
            env, eff_cls, "createOneShot", "(JI)Landroid/os/VibrationEffect;");
        if (create_one != NULL) {
            jlong ms = strcmp(kind, "impact_heavy") == 0 ? 40 : (strcmp(kind, "impact_light") == 0 ? 12 : 22);
            jint amp = strcmp(kind, "impact_heavy") == 0 ? 255 : (strcmp(kind, "impact_light") == 0 ? 90 : 160);
            effect = (*env)->CallStaticObjectMethod(env, eff_cls, create_one, ms, amp);
        }
    }
    if (effect != NULL && !phone_jni_clear_exception(env)) {
        jmethodID vibrate = (*env)->GetMethodID(env, vib_cls, "vibrate", "(Landroid/os/VibrationEffect;)V");
        if (vibrate != NULL) (*env)->CallVoidMethod(env, vibrator, vibrate, effect);
    }
    phone_jni_clear_exception(env);
}

static void handle_haptic(PhoneCall *call) {
    const char *kind = phone_arg(call, 0u);
    // HapticFeedbackConstants values: VIRTUAL_KEY=1, KEYBOARD_TAP=3, CLOCK_TICK=4, CONTEXT_CLICK=6, CONFIRM=16, REJECT=17.
    jint feedback = -1;
    if (strcmp(kind, "impact_light") == 0) feedback = 3;
    else if (strcmp(kind, "impact_medium") == 0) feedback = 1;
    else if (strcmp(kind, "impact_heavy") == 0) feedback = 0; // LONG_PRESS
    else if (strcmp(kind, "selection") == 0) feedback = 4;
    else if (strcmp(kind, "success") == 0) feedback = 16;
    else if (strcmp(kind, "warning") == 0) feedback = 6;
    else if (strcmp(kind, "error") == 0) feedback = 17;
    if (feedback < 0) {
        phone_fail(call, "unknown haptic kind");
        return;
    }

    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 24) == JNI_OK) {
        jobject window = phone_jni_call_object(env, activity->clazz, "getWindow", "()Landroid/view/Window;");
        jobject decor = phone_jni_call_object(env, window, "getDecorView", "()Landroid/view/View;");
        if (decor != NULL && !(*env)->ExceptionCheck(env)) {
            jclass view_cls = (*env)->GetObjectClass(env, decor);
            jmethodID perform = view_cls != NULL
                ? (*env)->GetMethodID(env, view_cls, "performHapticFeedback", "(I)Z") : NULL;
            if (perform != NULL) (void)(*env)->CallBooleanMethod(env, decor, perform, feedback);
        }
        phone_jni_clear_exception(env);
        vibrate_effect(env, activity, kind);
        (void)(*env)->PopLocalFrame(env, NULL);
    }
    phone_reply(call, NULL, 0u, NULL, 0u);
}

// ---- Clipboard ----------------------------------------------------------------------------------

static void handle_clipboard_get(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 16) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }
    char *result = NULL;
    char err[160] = "";
    jobject cm = phone_jni_system_service(env, activity->clazz, "clipboard");
    jobject clip = phone_jni_call_object(env, cm, "getPrimaryClip", "()Landroid/content/ClipData;");
    if (clip != NULL && !(*env)->ExceptionCheck(env)) {
        jclass clip_cls = (*env)->GetObjectClass(env, clip);
        jmethodID count_m = clip_cls != NULL ? (*env)->GetMethodID(env, clip_cls, "getItemCount", "()I") : NULL;
        jint count = count_m != NULL ? (*env)->CallIntMethod(env, clip, count_m) : 0;
        if (count > 0 && !(*env)->ExceptionCheck(env)) {
            jmethodID get_item = (*env)->GetMethodID(env, clip_cls, "getItemAt", "(I)Landroid/content/ClipData$Item;");
            jobject item = get_item != NULL ? (*env)->CallObjectMethod(env, clip, get_item, (jint)0) : NULL;
            if (item != NULL && !(*env)->ExceptionCheck(env)) {
                jclass item_cls = (*env)->GetObjectClass(env, item);
                jmethodID coerce = item_cls != NULL
                    ? (*env)->GetMethodID(env, item_cls, "coerceToText", "(Landroid/content/Context;)Ljava/lang/CharSequence;")
                    : NULL;
                jobject seq = coerce != NULL ? (*env)->CallObjectMethod(env, item, coerce, activity->clazz) : NULL;
                jstring str = (jstring)phone_jni_call_object(env, seq, "toString", "()Ljava/lang/String;");
                if (str != NULL) result = phone_jni_strdup(env, str);
            }
        }
    }
    bool failed = phone_jni_take_exception(env, err, sizeof(err));
    (void)(*env)->PopLocalFrame(env, NULL);
    if (failed) {
        free(result);
        phone_fail(call, err);
        return;
    }
    const char *text = result != NULL ? result : "";
    phone_reply(call, (const char *const[]){ text }, 1u, NULL, 0u);
    free(result);
}

static void handle_clipboard_set(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    const char *text = phone_arg(call, 0u);
    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 16) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }
    char err[160] = "";
    jobject cm = phone_jni_system_service(env, activity->clazz, "clipboard");
    jclass clip_cls = (*env)->FindClass(env, "android/content/ClipData");
    jmethodID new_plain = clip_cls != NULL
        ? (*env)->GetStaticMethodID(env, clip_cls, "newPlainText",
              "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Landroid/content/ClipData;")
        : NULL;
    jstring label = (*env)->NewStringUTF(env, "text");
    jstring jtext = phone_jni_new_string(env, text);
    jobject clip = (new_plain != NULL && label != NULL && jtext != NULL)
        ? (*env)->CallStaticObjectMethod(env, clip_cls, new_plain, label, jtext) : NULL;
    if (cm != NULL && clip != NULL && !(*env)->ExceptionCheck(env)) {
        jclass cm_cls = (*env)->GetObjectClass(env, cm);
        jmethodID set_clip = cm_cls != NULL
            ? (*env)->GetMethodID(env, cm_cls, "setPrimaryClip", "(Landroid/content/ClipData;)V") : NULL;
        if (set_clip != NULL) (*env)->CallVoidMethod(env, cm, set_clip, clip);
    }
    bool failed = phone_jni_take_exception(env, err, sizeof(err));
    (void)(*env)->PopLocalFrame(env, NULL);
    if (failed) phone_fail(call, err);
    else phone_reply(call, NULL, 0u, NULL, 0u);
}

// ---- Open URL & Share ---------------------------------------------------------------------------

static void handle_open_url(PhoneCall *call) {
    const char *raw = phone_arg(call, 0u);
    if (raw[0] == '\0' || strchr(raw, ':') == NULL) {
        phone_fail(call, "invalid url");
        return;
    }
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 16) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }
    char err[160] = "cannot open url";
    bool ok = false;
    jclass uri_cls = (*env)->FindClass(env, "android/net/Uri");
    jmethodID parse = uri_cls != NULL
        ? (*env)->GetStaticMethodID(env, uri_cls, "parse", "(Ljava/lang/String;)Landroid/net/Uri;") : NULL;
    jstring jurl = phone_jni_new_string(env, raw);
    jobject uri = (parse != NULL && jurl != NULL)
        ? (*env)->CallStaticObjectMethod(env, uri_cls, parse, jurl) : NULL;
    jclass intent_cls = (*env)->FindClass(env, "android/content/Intent");
    jmethodID ctor = intent_cls != NULL
        ? (*env)->GetMethodID(env, intent_cls, "<init>", "(Ljava/lang/String;Landroid/net/Uri;)V") : NULL;
    jstring action = (*env)->NewStringUTF(env, "android.intent.action.VIEW");
    jobject intent = (ctor != NULL && action != NULL && uri != NULL)
        ? (*env)->NewObject(env, intent_cls, ctor, action, uri) : NULL;
    if (intent != NULL && !(*env)->ExceptionCheck(env)) {
        jmethodID add_flags = (*env)->GetMethodID(env, intent_cls, "addFlags", "(I)Landroid/content/Intent;");
        if (add_flags != NULL) (void)(*env)->CallObjectMethod(env, intent, add_flags, (jint)0x10000000);
        ok = !phone_jni_take_exception(env, err, sizeof(err)) &&
            phone_jni_start_activity(env, activity->clazz, intent, err, sizeof(err));
    } else {
        phone_jni_take_exception(env, err, sizeof(err));
    }
    (void)(*env)->PopLocalFrame(env, NULL);
    if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
    else phone_fail(call, err);
}

static void handle_share(PhoneCall *call) {
    const char *text = phone_arg(call, 0u);
    const char *url = phone_arg(call, 1u);
    if (text[0] == '\0' && url[0] == '\0') {
        phone_fail(call, "nothing to share");
        return;
    }
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    size_t combined_len = strlen(text) + strlen(url) + 2u;
    char *combined = malloc(combined_len);
    if (combined == NULL) {
        phone_fail(call, "out of memory");
        return;
    }
    if (text[0] != '\0' && url[0] != '\0') snprintf(combined, combined_len, "%s\n%s", text, url);
    else snprintf(combined, combined_len, "%s", text[0] != '\0' ? text : url);

    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 20) != JNI_OK) {
        free(combined);
        phone_fail(call, "out of memory");
        return;
    }
    char err[160] = "cannot share";
    bool ok = false;
    jclass intent_cls = (*env)->FindClass(env, "android/content/Intent");
    jmethodID ctor = intent_cls != NULL ? (*env)->GetMethodID(env, intent_cls, "<init>", "(Ljava/lang/String;)V") : NULL;
    jstring action = (*env)->NewStringUTF(env, "android.intent.action.SEND");
    jobject send = (ctor != NULL && action != NULL) ? (*env)->NewObject(env, intent_cls, ctor, action) : NULL;
    if (send != NULL && !(*env)->ExceptionCheck(env)) {
        jmethodID set_type = (*env)->GetMethodID(env, intent_cls, "setType", "(Ljava/lang/String;)Landroid/content/Intent;");
        jmethodID put_extra = (*env)->GetMethodID(
            env, intent_cls, "putExtra", "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;");
        jmethodID create_chooser = (*env)->GetStaticMethodID(
            env, intent_cls, "createChooser", "(Landroid/content/Intent;Ljava/lang/CharSequence;)Landroid/content/Intent;");
        jstring mime = (*env)->NewStringUTF(env, "text/plain");
        jstring extra_key = (*env)->NewStringUTF(env, "android.intent.extra.TEXT");
        jstring extra_val = phone_jni_new_string(env, combined);
        if (set_type != NULL && mime != NULL) (void)(*env)->CallObjectMethod(env, send, set_type, mime);
        if (put_extra != NULL && extra_key != NULL && extra_val != NULL) {
            (void)(*env)->CallObjectMethod(env, send, put_extra, extra_key, extra_val);
        }
        jobject chooser = (create_chooser != NULL && !(*env)->ExceptionCheck(env))
            ? (*env)->CallStaticObjectMethod(env, intent_cls, create_chooser, send, NULL) : NULL;
        if (chooser != NULL && !phone_jni_take_exception(env, err, sizeof(err))) {
            ok = phone_jni_start_activity(env, activity->clazz, chooser, err, sizeof(err));
        } else {
            phone_jni_take_exception(env, err, sizeof(err));
        }
    } else {
        phone_jni_take_exception(env, err, sizeof(err));
    }
    (void)(*env)->PopLocalFrame(env, NULL);
    free(combined);
    if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
    else phone_fail(call, err);
}

// ---- Device info & keep-screen-awake ------------------------------------------------------------

static void handle_device_info(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    char os_version[PROP_VALUE_MAX] = "";
    char model[PROP_VALUE_MAX] = "";
    (void)__system_property_get("ro.build.version.release", os_version);
    (void)__system_property_get("ro.product.model", model);

    char *locale = NULL;
    char *time_zone = NULL;
    bool dark_mode = false;

    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 24) == JNI_OK) {
        jclass loc_cls = (*env)->FindClass(env, "java/util/Locale");
        jmethodID get_def_loc = loc_cls != NULL
            ? (*env)->GetStaticMethodID(env, loc_cls, "getDefault", "()Ljava/util/Locale;") : NULL;
        jobject def_loc = get_def_loc != NULL ? (*env)->CallStaticObjectMethod(env, loc_cls, get_def_loc) : NULL;
        jstring tag = (jstring)phone_jni_call_object(env, def_loc, "toLanguageTag", "()Ljava/lang/String;");
        if (tag != NULL) locale = phone_jni_strdup(env, tag);
        phone_jni_clear_exception(env);

        jclass tz_cls = (*env)->FindClass(env, "java/util/TimeZone");
        jmethodID get_def_tz = tz_cls != NULL
            ? (*env)->GetStaticMethodID(env, tz_cls, "getDefault", "()Ljava/util/TimeZone;") : NULL;
        jobject def_tz = get_def_tz != NULL ? (*env)->CallStaticObjectMethod(env, tz_cls, get_def_tz) : NULL;
        jstring tz_id = (jstring)phone_jni_call_object(env, def_tz, "getID", "()Ljava/lang/String;");
        if (tz_id != NULL) time_zone = phone_jni_strdup(env, tz_id);
        phone_jni_clear_exception(env);

        jobject res = phone_jni_call_object(env, activity->clazz, "getResources", "()Landroid/content/res/Resources;");
        jobject cfg = phone_jni_call_object(env, res, "getConfiguration", "()Landroid/content/res/Configuration;");
        if (cfg != NULL && !(*env)->ExceptionCheck(env)) {
            jclass cfg_cls = (*env)->GetObjectClass(env, cfg);
            jfieldID ui_mode_f = cfg_cls != NULL ? (*env)->GetFieldID(env, cfg_cls, "uiMode", "I") : NULL;
            if (ui_mode_f != NULL) {
                jint ui_mode = (*env)->GetIntField(env, cfg, ui_mode_f);
                dark_mode = (ui_mode & 0x30) == 0x20; // UI_MODE_NIGHT_MASK == UI_MODE_NIGHT_YES
            }
        }
        phone_jni_clear_exception(env);
        (void)(*env)->PopLocalFrame(env, NULL);
    }

    const char *values[6] = {
        "android",
        os_version,
        model,
        locale != NULL ? locale : "",
        time_zone != NULL ? time_zone : "UTC",
        dark_mode ? "true" : "false",
    };
    phone_reply(call, values, 6u, NULL, 0u);
    free(locale);
    free(time_zone);
}

static void handle_keep_awake(PhoneCall *call) {
    const char *arg = phone_arg(call, 0u);
    bool enable = false;
    if (strcmp(arg, "true") == 0) enable = true;
    else if (strcmp(arg, "false") != 0) {
        phone_fail(call, "invalid keep_awake value");
        return;
    }
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 12) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }
    char err[160] = "cannot update screen flag";
    bool ok = false;
    jobject window = phone_jni_call_object(env, activity->clazz, "getWindow", "()Landroid/view/Window;");
    if (window != NULL && !(*env)->ExceptionCheck(env)) {
        jclass win_cls = (*env)->GetObjectClass(env, window);
        jmethodID fn = win_cls != NULL
            ? (*env)->GetMethodID(env, win_cls, enable ? "addFlags" : "clearFlags", "(I)V") : NULL;
        if (fn != NULL) {
            (*env)->CallVoidMethod(env, window, fn, (jint)128); // WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            ok = !phone_jni_take_exception(env, err, sizeof(err));
        }
    } else {
        phone_jni_take_exception(env, err, sizeof(err));
    }
    (void)(*env)->PopLocalFrame(env, NULL);
    if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
    else phone_fail(call, err);
}

// ---- Permissions --------------------------------------------------------------------------------

typedef enum PermKind {
    PERM_UNKNOWN = 0,
    PERM_CAMERA,
    PERM_LOCATION,
    PERM_NOTIFICATIONS,
} PermKind;

static PermKind parse_perm(const char *name) {
    if (strcmp(name, "camera") == 0) return PERM_CAMERA;
    if (strcmp(name, "location") == 0) return PERM_LOCATION;
    if (strcmp(name, "notifications") == 0) return PERM_NOTIFICATIONS;
    return PERM_UNKNOWN;
}

static const char *perm_key(PermKind kind) {
    switch (kind) {
        case PERM_CAMERA: return "camera";
        case PERM_LOCATION: return "location";
        case PERM_NOTIFICATIONS: return "notifications";
        case PERM_UNKNOWN: break;
    }
    return "unknown";
}

static bool perm_marker_path(const char *data_dir, PermKind kind, char *out, size_t size) {
    if (data_dir == NULL || data_dir[0] == '\0') return false;
    int n = snprintf(out, size, "%s/blood_perm_asked_%s", data_dir, perm_key(kind));
    return n > 0 && (size_t)n < size;
}

static bool perm_was_asked(const char *data_dir, PermKind kind) {
    char path[512];
    if (!perm_marker_path(data_dir, kind, path, sizeof(path))) return false;
    struct stat st;
    return stat(path, &st) == 0;
}

static void perm_mark_asked(const char *data_dir, PermKind kind) {
    char path[512];
    if (!perm_marker_path(data_dir, kind, path, sizeof(path))) return;
    FILE *f = fopen(path, "wb");
    if (f != NULL) {
        (void)fputc('1', f);
        (void)fclose(f);
    }
}

static bool should_show_rationale(JNIEnv *env, jobject activity, const char *perm) {
    if ((*env)->PushLocalFrame(env, 8) != JNI_OK) return false;
    jclass cls = (*env)->GetObjectClass(env, activity);
    jmethodID method = cls != NULL
        ? (*env)->GetMethodID(env, cls, "shouldShowRequestPermissionRationale", "(Ljava/lang/String;)Z") : NULL;
    jstring jperm = method != NULL ? (*env)->NewStringUTF(env, perm) : NULL;
    bool res = jperm != NULL && (*env)->CallBooleanMethod(env, activity, method, jperm);
    if (phone_jni_clear_exception(env)) res = false;
    (void)(*env)->PopLocalFrame(env, NULL);
    return res;
}

static const char *query_perm_status(JNIEnv *env, jobject activity, int sdk_version, const char *data_dir, PermKind kind) {
    if (kind == PERM_CAMERA) {
        if (phone_jni_has_permission(env, activity, "android.permission.CAMERA")) return "granted";
        if (should_show_rationale(env, activity, "android.permission.CAMERA") || perm_was_asked(data_dir, kind)) {
            return "denied";
        }
        return "not-asked";
    }
    if (kind == PERM_LOCATION) {
        if (phone_jni_has_permission(env, activity, "android.permission.ACCESS_FINE_LOCATION") ||
            phone_jni_has_permission(env, activity, "android.permission.ACCESS_COARSE_LOCATION")) {
            return "granted";
        }
        if (should_show_rationale(env, activity, "android.permission.ACCESS_FINE_LOCATION") ||
            should_show_rationale(env, activity, "android.permission.ACCESS_COARSE_LOCATION") ||
            perm_was_asked(data_dir, kind)) {
            return "denied";
        }
        return "not-asked";
    }
    if (kind == PERM_NOTIFICATIONS) {
        if (sdk_version < 33) {
            bool enabled = true;
            if ((*env)->PushLocalFrame(env, 8) == JNI_OK) {
                jobject nm = phone_jni_system_service(env, activity, "notification");
                if (nm != NULL && !(*env)->ExceptionCheck(env)) {
                    jclass nm_cls = (*env)->GetObjectClass(env, nm);
                    jmethodID are = nm_cls != NULL
                        ? (*env)->GetMethodID(env, nm_cls, "areNotificationsEnabled", "()Z") : NULL;
                    if (are != NULL) enabled = (*env)->CallBooleanMethod(env, nm, are);
                }
                phone_jni_clear_exception(env);
                (void)(*env)->PopLocalFrame(env, NULL);
            }
            return enabled ? "granted" : "denied";
        }
        if (phone_jni_has_permission(env, activity, "android.permission.POST_NOTIFICATIONS")) return "granted";
        if (should_show_rationale(env, activity, "android.permission.POST_NOTIFICATIONS") || perm_was_asked(data_dir, kind)) {
            return "denied";
        }
        return "not-asked";
    }
    return "denied";
}

static void handle_permission_status(PhoneCall *call) {
    PermKind kind = parse_perm(phone_arg(call, 0u));
    if (kind == PERM_UNKNOWN) {
        phone_fail(call, "unknown permission");
        return;
    }
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    const char *status = query_perm_status(activity->env, activity->clazz, activity->sdkVersion, activity->internalDataPath, kind);
    phone_reply(call, (const char *const[]){ status }, 1u, NULL, 0u);
}

typedef struct PendingPerm {
    PhoneCall *call;
    PermKind kind;
    uint32_t gen;
    JavaVM *vm;
    jobject activity_ref;
    int sdk_version;
    char data_dir[512];
} PendingPerm;

static pthread_mutex_t g_perm_lock = PTHREAD_MUTEX_INITIALIZER;
static PendingPerm g_perm;

static void finish_pending_perm(uint32_t gen, JNIEnv *env, const char *fail_reason) {
    pthread_mutex_lock(&g_perm_lock);
    if (g_perm.call == NULL || (gen != 0u && g_perm.gen != gen)) {
        pthread_mutex_unlock(&g_perm_lock);
        return;
    }
    PhoneCall *call = g_perm.call;
    PermKind kind = g_perm.kind;
    jobject activity_ref = g_perm.activity_ref;
    int sdk = g_perm.sdk_version;
    char data_dir[512];
    snprintf(data_dir, sizeof(data_dir), "%s", g_perm.data_dir);
    g_perm.call = NULL;
    g_perm.activity_ref = NULL;
    pthread_mutex_unlock(&g_perm_lock);

    if (fail_reason != NULL) {
        if (activity_ref != NULL) (*env)->DeleteGlobalRef(env, activity_ref);
        phone_fail(call, fail_reason);
        return;
    }
    const char *status = query_perm_status(env, activity_ref, sdk, data_dir, kind);
    if (activity_ref != NULL) (*env)->DeleteGlobalRef(env, activity_ref);
    phone_reply(call, (const char *const[]){ status }, 1u, NULL, 0u);
}

static void perm_on_resume(void) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) return;
    finish_pending_perm(0u, activity->env, NULL);
}

typedef struct PermWatchArg {
    JavaVM *vm;
    uint32_t gen;
} PermWatchArg;

/// Handles two paths where `on_resume` never arrives:
/// 1) The permission was permanently denied so Android skips the dialog (focus never drops).
/// 2) The activity is destroyed before resuming.
static void *perm_watchdog(void *arg) {
    PermWatchArg *wa = arg;
    JavaVM *vm = wa->vm;
    uint32_t gen = wa->gen;
    free(wa);

    JNIEnv *env = NULL;
    if ((*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) return NULL;

    bool saw_unfocused = false;
    int focused_ticks = 0;
    for (;;) {
        usleep(120000);
        pthread_mutex_lock(&g_perm_lock);
        bool active = g_perm.call != NULL && g_perm.gen == gen;
        jobject local_act = active && g_perm.activity_ref != NULL ? (*env)->NewLocalRef(env, g_perm.activity_ref) : NULL;
        pthread_mutex_unlock(&g_perm_lock);

        if (!active) {
            if (local_act != NULL) (*env)->DeleteLocalRef(env, local_act);
            break;
        }
        bool gone = local_act == NULL || phone_jni_activity_gone(env, local_act);
        bool focused = !gone && phone_jni_has_window_focus(env, local_act);
        if (local_act != NULL) (*env)->DeleteLocalRef(env, local_act);

        if (gone) {
            finish_pending_perm(gen, env, "activity destroyed");
            break;
        }
        if (!focused) {
            saw_unfocused = true;
            focused_ticks = 0;
        } else {
            focused_ticks += 1;
            // If a dialog appeared and focus returned, or if no dialog ever opened after ~960ms.
            if ((saw_unfocused && focused_ticks >= 2) || (!saw_unfocused && focused_ticks >= 8)) {
                finish_pending_perm(gen, env, NULL);
                break;
            }
        }
    }
    phone_jni_clear_exception(env);
    (*vm)->DetachCurrentThread(vm);
    return NULL;
}

static void handle_permission_request(PhoneCall *call) {
    PermKind kind = parse_perm(phone_arg(call, 0u));
    if (kind == PERM_UNKNOWN) {
        phone_fail(call, "unknown permission");
        return;
    }
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    const char *current = query_perm_status(activity->env, activity->clazz, activity->sdkVersion, activity->internalDataPath, kind);
    if (strcmp(current, "granted") == 0 || (kind == PERM_NOTIFICATIONS && activity->sdkVersion < 33)) {
        phone_reply(call, (const char *const[]){ current }, 1u, NULL, 0u);
        return;
    }

    pthread_mutex_lock(&g_perm_lock);
    if (g_perm.call != NULL) {
        pthread_mutex_unlock(&g_perm_lock);
        phone_fail(call, "permission request already in progress");
        return;
    }
    JNIEnv *env = activity->env;
    jobject act_ref = (*env)->NewGlobalRef(env, activity->clazz);
    if (act_ref == NULL) {
        pthread_mutex_unlock(&g_perm_lock);
        phone_fail(call, "out of memory");
        return;
    }
    g_perm.gen += 1u;
    uint32_t gen = g_perm.gen;
    g_perm.call = call;
    g_perm.kind = kind;
    g_perm.vm = activity->vm;
    g_perm.activity_ref = act_ref;
    g_perm.sdk_version = activity->sdkVersion;
    snprintf(g_perm.data_dir, sizeof(g_perm.data_dir), "%s",
        activity->internalDataPath != NULL ? activity->internalDataPath : "");
    pthread_mutex_unlock(&g_perm_lock);

    perm_mark_asked(activity->internalDataPath, kind);

    char err[160] = "requestPermissions failed";
    bool launched = false;
    if ((*env)->PushLocalFrame(env, 16) == JNI_OK) {
        jclass str_cls = (*env)->FindClass(env, "java/lang/String");
        jsize count = kind == PERM_LOCATION ? 2 : 1;
        jobjectArray arr = str_cls != NULL ? (*env)->NewObjectArray(env, count, str_cls, NULL) : NULL;
        if (arr != NULL) {
            if (kind == PERM_CAMERA) {
                (*env)->SetObjectArrayElement(env, arr, 0, (*env)->NewStringUTF(env, "android.permission.CAMERA"));
            } else if (kind == PERM_LOCATION) {
                (*env)->SetObjectArrayElement(env, arr, 0, (*env)->NewStringUTF(env, "android.permission.ACCESS_FINE_LOCATION"));
                (*env)->SetObjectArrayElement(env, arr, 1, (*env)->NewStringUTF(env, "android.permission.ACCESS_COARSE_LOCATION"));
            } else {
                (*env)->SetObjectArrayElement(env, arr, 0, (*env)->NewStringUTF(env, "android.permission.POST_NOTIFICATIONS"));
            }
            jclass act_cls = (*env)->GetObjectClass(env, activity->clazz);
            jmethodID req = act_cls != NULL
                ? (*env)->GetMethodID(env, act_cls, "requestPermissions", "([Ljava/lang/String;I)V") : NULL;
            if (req != NULL) {
                (*env)->CallVoidMethod(env, activity->clazz, req, arr, (jint)(1000 + (int)kind));
                launched = !phone_jni_take_exception(env, err, sizeof(err));
            }
        } else {
            phone_jni_take_exception(env, err, sizeof(err));
        }
        (void)(*env)->PopLocalFrame(env, NULL);
    }

    if (!launched) {
        finish_pending_perm(gen, env, err);
        return;
    }

    PermWatchArg *wa = malloc(sizeof(*wa));
    if (wa != NULL) {
        wa->vm = activity->vm;
        wa->gen = gen;
        pthread_t thread;
        if (pthread_create(&thread, NULL, perm_watchdog, wa) == 0) pthread_detach(thread);
        else free(wa);
    }
}

static void handle_open_settings(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 16) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }
    char err[160] = "cannot open settings";
    bool ok = false;
    jstring pkg = (jstring)phone_jni_call_object(env, activity->clazz, "getPackageName", "()Ljava/lang/String;");
    jclass uri_cls = (*env)->FindClass(env, "android/net/Uri");
    jmethodID from_parts = uri_cls != NULL
        ? (*env)->GetStaticMethodID(env, uri_cls, "fromParts",
              "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Landroid/net/Uri;")
        : NULL;
    jstring scheme = (*env)->NewStringUTF(env, "package");
    jobject uri = (from_parts != NULL && scheme != NULL && pkg != NULL)
        ? (*env)->CallStaticObjectMethod(env, uri_cls, from_parts, scheme, pkg, NULL) : NULL;
    jclass intent_cls = (*env)->FindClass(env, "android/content/Intent");
    jmethodID ctor = intent_cls != NULL
        ? (*env)->GetMethodID(env, intent_cls, "<init>", "(Ljava/lang/String;Landroid/net/Uri;)V") : NULL;
    jstring action = (*env)->NewStringUTF(env, "android.settings.APPLICATION_DETAILS_SETTINGS");
    jobject intent = (ctor != NULL && action != NULL && uri != NULL)
        ? (*env)->NewObject(env, intent_cls, ctor, action, uri) : NULL;
    if (intent != NULL && !(*env)->ExceptionCheck(env)) {
        jmethodID add_flags = (*env)->GetMethodID(env, intent_cls, "addFlags", "(I)Landroid/content/Intent;");
        if (add_flags != NULL) (void)(*env)->CallObjectMethod(env, intent, add_flags, (jint)0x10000000);
        ok = !phone_jni_take_exception(env, err, sizeof(err)) &&
            phone_jni_start_activity(env, activity->clazz, intent, err, sizeof(err));
    } else {
        phone_jni_take_exception(env, err, sizeof(err));
    }
    (void)(*env)->PopLocalFrame(env, NULL);
    if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
    else phone_fail(call, err);
}

__attribute__((constructor)) static void register_android_device_and_permissions(void) {
    phone_on_resume(perm_on_resume);
    phone_register("device.haptic", handle_haptic);
    phone_register("device.clipboard_get", handle_clipboard_get);
    phone_register("device.clipboard_set", handle_clipboard_set);
    phone_register("device.open_url", handle_open_url);
    phone_register("device.share", handle_share);
    phone_register("device.info", handle_device_info);
    phone_register("device.keep_awake", handle_keep_awake);
    phone_register("permissions.status", handle_permission_status);
    phone_register("permissions.request", handle_permission_request);
    phone_register("permissions.open_settings", handle_open_settings);
}
