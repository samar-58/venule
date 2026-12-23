// Local notifications on Android (zero Java).
// - Immediate notifications (`delay_seconds == 0`), `cancel`, and `cancel_all` use NotificationManager.
// - Delayed notifications (`delay_seconds > 0`) fail with "unavailable on Android" because AlarmManager
//   and WorkManager require a manifest-registered BroadcastReceiver or Service Java class, which does
//   not exist when android:hasCode="false".
// Wire formats are documented in examples/host/notifications.blood.

#include "phone.h"
#include "phone_jni.h"

#include <stdlib.h>
#include <string.h>

static const char *const k_channel_id = "blood_mobile_default";

static bool notifications_permitted(JNIEnv *env, ANativeActivity *activity) {
    if (activity->sdkVersion >= 33) {
        return phone_jni_has_permission(env, activity->clazz, "android.permission.POST_NOTIFICATIONS");
    }
    bool enabled = true;
    if ((*env)->PushLocalFrame(env, 8) == JNI_OK) {
        jobject nm = phone_jni_system_service(env, activity->clazz, "notification");
        if (nm != NULL && !(*env)->ExceptionCheck(env)) {
            jclass cls = (*env)->GetObjectClass(env, nm);
            jmethodID are = cls != NULL ? (*env)->GetMethodID(env, cls, "areNotificationsEnabled", "()Z") : NULL;
            if (are != NULL) enabled = (*env)->CallBooleanMethod(env, nm, are);
        }
        phone_jni_clear_exception(env);
        (void)(*env)->PopLocalFrame(env, NULL);
    }
    return enabled;
}

static void ensure_channel(JNIEnv *env, jobject nm) {
    jclass ch_cls = (*env)->FindClass(env, "android/app/NotificationChannel");
    jmethodID ctor = ch_cls != NULL
        ? (*env)->GetMethodID(env, ch_cls, "<init>", "(Ljava/lang/String;Ljava/lang/CharSequence;I)V") : NULL;
    if (ctor == NULL) {
        phone_jni_clear_exception(env);
        return;
    }
    jstring id = (*env)->NewStringUTF(env, k_channel_id);
    jstring name = (*env)->NewStringUTF(env, "Notifications");
    // IMPORTANCE_DEFAULT = 3.
    jobject channel = (id != NULL && name != NULL) ? (*env)->NewObject(env, ch_cls, ctor, id, name, (jint)3) : NULL;
    if (channel != NULL && !(*env)->ExceptionCheck(env)) {
        jclass nm_cls = (*env)->GetObjectClass(env, nm);
        jmethodID create = nm_cls != NULL
            ? (*env)->GetMethodID(env, nm_cls, "createNotificationChannel", "(Landroid/app/NotificationChannel;)V")
            : NULL;
        if (create != NULL) (*env)->CallVoidMethod(env, nm, create, channel);
    }
    phone_jni_clear_exception(env);
}

static jint default_small_icon(JNIEnv *env) {
    jclass cls = (*env)->FindClass(env, "android/R$drawable");
    jfieldID field = cls != NULL ? (*env)->GetStaticFieldID(env, cls, "ic_dialog_info", "I") : NULL;
    jint icon = field != NULL ? (*env)->GetStaticIntField(env, cls, field) : 0x0108009b;
    if (phone_jni_clear_exception(env)) icon = 0x0108009b;
    return icon;
}

static void handle_schedule(PhoneCall *call) {
    const char *id = phone_arg(call, 0u);
    const char *title = phone_arg(call, 1u);
    const char *body = phone_arg(call, 2u);
    unsigned long long delay_sec = strtoull(phone_arg(call, 3u), NULL, 10);

    if (id[0] == '\0') {
        phone_fail(call, "notification id is required");
        return;
    }
    if (delay_sec > 0u) {
        phone_fail(call, "unavailable on Android");
        return;
    }
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if (!notifications_permitted(env, activity)) {
        phone_fail(call, "permission denied");
        return;
    }
    if ((*env)->PushLocalFrame(env, 48) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }

    char err[160] = "schedule failed";
    bool ok = false;
    jobject nm = phone_jni_system_service(env, activity->clazz, "notification");
    if (nm != NULL && !(*env)->ExceptionCheck(env)) {
        ensure_channel(env, nm);
        jclass b_cls = (*env)->FindClass(env, "android/app/Notification$Builder");
        jmethodID b_ctor = b_cls != NULL
            ? (*env)->GetMethodID(env, b_cls, "<init>", "(Landroid/content/Context;Ljava/lang/String;)V") : NULL;
        jstring ch_id = (*env)->NewStringUTF(env, k_channel_id);
        jobject builder = (b_ctor != NULL && ch_id != NULL)
            ? (*env)->NewObject(env, b_cls, b_ctor, activity->clazz, ch_id) : NULL;
        if (builder != NULL && !(*env)->ExceptionCheck(env)) {
            jmethodID set_icon = (*env)->GetMethodID(env, b_cls, "setSmallIcon", "(I)Landroid/app/Notification$Builder;");
            jmethodID set_title = (*env)->GetMethodID(
                env, b_cls, "setContentTitle", "(Ljava/lang/CharSequence;)Landroid/app/Notification$Builder;");
            jmethodID set_text = (*env)->GetMethodID(
                env, b_cls, "setContentText", "(Ljava/lang/CharSequence;)Landroid/app/Notification$Builder;");
            jmethodID set_auto = (*env)->GetMethodID(env, b_cls, "setAutoCancel", "(Z)Landroid/app/Notification$Builder;");
            jmethodID build = (*env)->GetMethodID(env, b_cls, "build", "()Landroid/app/Notification;");

            jstring jtitle = phone_jni_new_string(env, title);
            jstring jbody = phone_jni_new_string(env, body);
            if (set_icon != NULL) (void)(*env)->CallObjectMethod(env, builder, set_icon, default_small_icon(env));
            if (set_title != NULL && jtitle != NULL) (void)(*env)->CallObjectMethod(env, builder, set_title, jtitle);
            if (set_text != NULL && jbody != NULL) (void)(*env)->CallObjectMethod(env, builder, set_text, jbody);
            if (set_auto != NULL) (void)(*env)->CallObjectMethod(env, builder, set_auto, JNI_TRUE);
            // Tapping it opens the app, or brings it back as it was.
            jobject package = jni_object(env, activity->clazz, "getPackageName", "()Ljava/lang/String;");
            jobject packages = jni_object(env, activity->clazz, "getPackageManager", "()Landroid/content/pm/PackageManager;");
            jobject launch = jni_object(env, packages, "getLaunchIntentForPackage", "(Ljava/lang/String;)Landroid/content/Intent;", package);
            jobject open = launch == NULL ? NULL : jni_static(env, "android/app/PendingIntent", "getActivity",
                "(Landroid/content/Context;ILandroid/content/Intent;I)Landroid/app/PendingIntent;",
                activity->clazz, (jint)0, launch, (jint)0x04000000); // FLAG_IMMUTABLE
            (void)jni_object(env, builder, "setContentIntent",
                "(Landroid/app/PendingIntent;)Landroid/app/Notification$Builder;", open);
            jobject notif = (build != NULL && !(*env)->ExceptionCheck(env))
                ? (*env)->CallObjectMethod(env, builder, build) : NULL;
            if (notif != NULL && !(*env)->ExceptionCheck(env)) {
                jclass nm_cls = (*env)->GetObjectClass(env, nm);
                jmethodID notify = nm_cls != NULL
                    ? (*env)->GetMethodID(env, nm_cls, "notify", "(Ljava/lang/String;ILandroid/app/Notification;)V")
                    : NULL;
                jstring tag = phone_jni_new_string(env, id);
                if (notify != NULL && tag != NULL) {
                    (*env)->CallVoidMethod(env, nm, notify, tag, (jint)0, notif);
                    ok = !phone_jni_take_exception(env, err, sizeof(err));
                }
            }
        }
    }
    if (!ok) phone_jni_take_exception(env, err, sizeof(err));
    (void)(*env)->PopLocalFrame(env, NULL);
    if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
    else phone_fail(call, err);
}

static void handle_cancel(PhoneCall *call) {
    const char *id = phone_arg(call, 0u);
    if (id[0] == '\0') {
        phone_fail(call, "notification id is required");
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
    char err[160] = "cancel failed";
    bool ok = false;
    jobject nm = phone_jni_system_service(env, activity->clazz, "notification");
    if (nm != NULL && !(*env)->ExceptionCheck(env)) {
        jclass nm_cls = (*env)->GetObjectClass(env, nm);
        jmethodID cancel = nm_cls != NULL ? (*env)->GetMethodID(env, nm_cls, "cancel", "(Ljava/lang/String;I)V") : NULL;
        jstring tag = phone_jni_new_string(env, id);
        if (cancel != NULL && tag != NULL) {
            (*env)->CallVoidMethod(env, nm, cancel, tag, (jint)0);
            ok = !phone_jni_take_exception(env, err, sizeof(err));
        }
    }
    if (!ok) phone_jni_take_exception(env, err, sizeof(err));
    (void)(*env)->PopLocalFrame(env, NULL);
    if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
    else phone_fail(call, err);
}

static void handle_cancel_all(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if ((*env)->PushLocalFrame(env, 8) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }
    char err[160] = "cancel_all failed";
    bool ok = false;
    jobject nm = phone_jni_system_service(env, activity->clazz, "notification");
    if (nm != NULL && !(*env)->ExceptionCheck(env)) {
        jclass nm_cls = (*env)->GetObjectClass(env, nm);
        jmethodID cancel_all = nm_cls != NULL ? (*env)->GetMethodID(env, nm_cls, "cancelAll", "()V") : NULL;
        if (cancel_all != NULL) {
            (*env)->CallVoidMethod(env, nm, cancel_all);
            ok = !phone_jni_take_exception(env, err, sizeof(err));
        }
    }
    if (!ok) phone_jni_take_exception(env, err, sizeof(err));
    (void)(*env)->PopLocalFrame(env, NULL);
    if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
    else phone_fail(call, err);
}

__attribute__((constructor)) static void register_android_notification_services(void) {
    phone_register("notifications.schedule", handle_schedule);
    phone_register("notifications.cancel", handle_cancel);
    phone_register("notifications.cancel_all", handle_cancel_all);
}
