// Single-fix location on Android using LocationManager (zero Google Play services, zero Java).
// Registers PendingIntent-based location updates so LocationManagerService activates the hardware
// providers and refreshes its cached last-known location, then polls getLastKnownLocation until a
// fresh fix arrives or the timeout expires.
// Wire format is documented in examples/host/location.blood.

#include "phone.h"
#include "phone_jni.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef struct LocFix {
    bool valid;
    double lat;
    double lon;
    double acc;
    int64_t time_ms;
} LocFix;

typedef struct LocJob {
    PhoneCall *call;
    JavaVM *vm;
    jobject app_context;
    int sdk_version;
    uint64_t timeout_ms;
    int request_code;
} LocJob;

static pthread_mutex_t g_loc_code_lock = PTHREAD_MUTEX_INITIALIZER;
static int g_loc_code = 2000;

static uint64_t now_mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

static int64_t now_wall_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + (int64_t)ts.tv_nsec / 1000000;
}

static bool provider_enabled(JNIEnv *env, jobject lm, const char *provider) {
    if ((*env)->PushLocalFrame(env, 8) != JNI_OK) return false;
    jclass cls = (*env)->GetObjectClass(env, lm);
    jmethodID m = cls != NULL ? (*env)->GetMethodID(env, cls, "isProviderEnabled", "(Ljava/lang/String;)Z") : NULL;
    jstring p = m != NULL ? (*env)->NewStringUTF(env, provider) : NULL;
    bool enabled = p != NULL && (*env)->CallBooleanMethod(env, lm, m, p);
    if (phone_jni_clear_exception(env)) enabled = false;
    (void)(*env)->PopLocalFrame(env, NULL);
    return enabled;
}

static LocFix read_last_known(JNIEnv *env, jobject lm, const char *provider) {
    LocFix fix = { 0 };
    if ((*env)->PushLocalFrame(env, 12) != JNI_OK) return fix;
    jclass lm_cls = (*env)->GetObjectClass(env, lm);
    jmethodID get_last = lm_cls != NULL
        ? (*env)->GetMethodID(env, lm_cls, "getLastKnownLocation", "(Ljava/lang/String;)Landroid/location/Location;")
        : NULL;
    jstring p = get_last != NULL ? (*env)->NewStringUTF(env, provider) : NULL;
    jobject loc = p != NULL ? (*env)->CallObjectMethod(env, lm, get_last, p) : NULL;
    if (loc != NULL && !(*env)->ExceptionCheck(env)) {
        jclass loc_cls = (*env)->GetObjectClass(env, loc);
        jmethodID get_lat = (*env)->GetMethodID(env, loc_cls, "getLatitude", "()D");
        jmethodID get_lon = (*env)->GetMethodID(env, loc_cls, "getLongitude", "()D");
        jmethodID get_acc = (*env)->GetMethodID(env, loc_cls, "getAccuracy", "()F");
        jmethodID get_time = (*env)->GetMethodID(env, loc_cls, "getTime", "()J");
        if (get_lat != NULL && get_lon != NULL && get_acc != NULL && get_time != NULL) {
            fix.lat = (*env)->CallDoubleMethod(env, loc, get_lat);
            fix.lon = (*env)->CallDoubleMethod(env, loc, get_lon);
            float acc = (*env)->CallFloatMethod(env, loc, get_acc);
            fix.acc = acc >= 0.0f ? (double)acc : 0.0;
            fix.time_ms = (int64_t)(*env)->CallLongMethod(env, loc, get_time);
            fix.valid = !(*env)->ExceptionCheck(env);
        }
    }
    phone_jni_clear_exception(env);
    (void)(*env)->PopLocalFrame(env, NULL);
    return fix;
}

static LocFix best_fix(JNIEnv *env, jobject lm, const char *const *providers, size_t count) {
    LocFix best = { 0 };
    for (size_t i = 0u; i < count; i += 1u) {
        LocFix cand = read_last_known(env, lm, providers[i]);
        if (cand.valid && (!best.valid || cand.time_ms > best.time_ms)) best = cand;
    }
    return best;
}

static jobject create_location_pending_intent(JNIEnv *env, jobject context, int sdk_version, int request_code) {
    jstring pkg = (jstring)phone_jni_call_object(env, context, "getPackageName", "()Ljava/lang/String;");
    jclass intent_cls = (*env)->FindClass(env, "android/content/Intent");
    jmethodID ctor = intent_cls != NULL ? (*env)->GetMethodID(env, intent_cls, "<init>", "(Ljava/lang/String;)V") : NULL;
    jstring action = (*env)->NewStringUTF(env, "dev.bloodmobile.LOCATION_POLL");
    jobject intent = (ctor != NULL && action != NULL) ? (*env)->NewObject(env, intent_cls, ctor, action) : NULL;
    if (intent != NULL && pkg != NULL && !(*env)->ExceptionCheck(env)) {
        jmethodID set_pkg = (*env)->GetMethodID(env, intent_cls, "setPackage", "(Ljava/lang/String;)Landroid/content/Intent;");
        if (set_pkg != NULL) (void)(*env)->CallObjectMethod(env, intent, set_pkg, pkg);
    }
    jclass pi_cls = (*env)->FindClass(env, "android/app/PendingIntent");
    jmethodID get_bc = pi_cls != NULL
        ? (*env)->GetStaticMethodID(env, pi_cls, "getBroadcast",
              "(Landroid/content/Context;ILandroid/content/Intent;I)Landroid/app/PendingIntent;")
        : NULL;
    // FLAG_UPDATE_CURRENT (0x08000000) | FLAG_MUTABLE (0x02000000 on API 31+) | FLAG_ALLOW_UNSAFE_IMPLICIT_INTENT (0x01000000 on API 34+).
    jint flags = 0x08000000;
    if (sdk_version >= 31) flags |= 0x02000000;
    if (sdk_version >= 34) flags |= 0x01000000;
    jobject pi = (get_bc != NULL && intent != NULL && !(*env)->ExceptionCheck(env))
        ? (*env)->CallStaticObjectMethod(env, pi_cls, get_bc, context, (jint)request_code, intent, flags) : NULL;
    if (phone_jni_clear_exception(env)) return NULL;
    return pi;
}

static void *run_location_job(void *arg) {
    LocJob *job = arg;
    JNIEnv *env = NULL;
    if ((*job->vm)->AttachCurrentThread(job->vm, &env, NULL) != JNI_OK) {
        phone_fail(job->call, "can't attach to Java VM");
        free(job);
        return NULL;
    }

    LocFix result = { 0 };
    const char *fail_reason = "timeout";

    if ((*env)->PushLocalFrame(env, 32) == JNI_OK) {
        jobject lm = phone_jni_system_service(env, job->app_context, "location");
        if (lm == NULL || phone_jni_clear_exception(env)) {
            fail_reason = "location service unavailable";
        } else {
            const char *enabled[3];
            size_t enabled_count = 0u;
            if (provider_enabled(env, lm, "gps")) enabled[enabled_count++] = "gps";
            if (provider_enabled(env, lm, "network")) enabled[enabled_count++] = "network";
            if (job->sdk_version >= 31 && provider_enabled(env, lm, "fused")) enabled[enabled_count++] = "fused";

            if (enabled_count == 0u) {
                fail_reason = "location disabled";
            } else {
                LocFix before = best_fix(env, lm, enabled, enabled_count);
                int64_t baseline_ms = before.valid ? before.time_ms : 0;
                int64_t start_wall = now_wall_ms();
                uint64_t start_mono = now_mono_ms();

                jobject pi = create_location_pending_intent(env, job->app_context, job->sdk_version, job->request_code);
                jclass lm_cls = (*env)->GetObjectClass(env, lm);
                jmethodID req_updates = (lm_cls != NULL && pi != NULL)
                    ? (*env)->GetMethodID(env, lm_cls, "requestLocationUpdates",
                          "(Ljava/lang/String;JFLandroid/app/PendingIntent;)V")
                    : NULL;
                if (req_updates != NULL) {
                    for (size_t i = 0u; i < enabled_count; i += 1u) {
                        jstring pname = (*env)->NewStringUTF(env, enabled[i]);
                        if (pname != NULL) {
                            (*env)->CallVoidMethod(env, lm, req_updates, pname, (jlong)0, (jfloat)0.0f, pi);
                            (*env)->DeleteLocalRef(env, pname);
                        }
                        phone_jni_clear_exception(env);
                    }
                }

                for (;;) {
                    LocFix curr = best_fix(env, lm, enabled, enabled_count);
                    uint64_t elapsed = now_mono_ms() - start_mono;
                    if (curr.valid && (curr.time_ms > baseline_ms || baseline_ms == 0)) {
                        result = curr;
                        break;
                    }
                    // If a very recent fix existed right before the call and GPS stays quiet for 1.5s, return it.
                    if (curr.valid && elapsed >= 1500u && (start_wall - curr.time_ms) <= 15000) {
                        result = curr;
                        break;
                    }
                    if (elapsed >= job->timeout_ms) break;
                    usleep(150000);
                }

                if (pi != NULL) {
                    jmethodID remove = lm_cls != NULL
                        ? (*env)->GetMethodID(env, lm_cls, "removeUpdates", "(Landroid/app/PendingIntent;)V") : NULL;
                    if (remove != NULL) (*env)->CallVoidMethod(env, lm, remove, pi);
                    phone_jni_clear_exception(env);
                    jclass pi_cls = (*env)->GetObjectClass(env, pi);
                    jmethodID cancel = pi_cls != NULL ? (*env)->GetMethodID(env, pi_cls, "cancel", "()V") : NULL;
                    if (cancel != NULL) (*env)->CallVoidMethod(env, pi, cancel);
                    phone_jni_clear_exception(env);
                }
            }
        }
        (void)(*env)->PopLocalFrame(env, NULL);
    } else {
        fail_reason = "out of memory";
    }

    (*env)->DeleteGlobalRef(env, job->app_context);
    (*job->vm)->DetachCurrentThread(job->vm);

    if (result.valid) {
        char lat[32], lon[32], acc[32], ts[32];
        snprintf(lat, sizeof(lat), "%.8f", result.lat);
        snprintf(lon, sizeof(lon), "%.8f", result.lon);
        snprintf(acc, sizeof(acc), "%.2f", result.acc);
        snprintf(ts, sizeof(ts), "%lld", (long long)result.time_ms);
        phone_reply(job->call, (const char *const[]){ lat, lon, acc, ts }, 4u, NULL, 0u);
    } else {
        phone_fail(job->call, fail_reason);
    }
    free(job);
    return NULL;
}

static void handle_current_location(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if (!phone_jni_has_permission(env, activity->clazz, "android.permission.ACCESS_FINE_LOCATION") &&
        !phone_jni_has_permission(env, activity->clazz, "android.permission.ACCESS_COARSE_LOCATION")) {
        phone_fail(call, "permission denied");
        return;
    }

    uint64_t timeout_ms = strtoull(phone_arg(call, 0u), NULL, 10);
    if (timeout_ms == 0u) timeout_ms = 10000u;

    jobject app_ref = NULL;
    if ((*env)->PushLocalFrame(env, 8) == JNI_OK) {
        jobject app_ctx = phone_jni_call_object(env, activity->clazz, "getApplicationContext", "()Landroid/content/Context;");
        if (app_ctx != NULL && !(*env)->ExceptionCheck(env)) app_ref = (*env)->NewGlobalRef(env, app_ctx);
        phone_jni_clear_exception(env);
        (void)(*env)->PopLocalFrame(env, NULL);
    }
    if (app_ref == NULL) {
        phone_fail(call, "out of memory");
        return;
    }

    LocJob *job = malloc(sizeof(*job));
    if (job == NULL) {
        (*env)->DeleteGlobalRef(env, app_ref);
        phone_fail(call, "out of memory");
        return;
    }
    pthread_mutex_lock(&g_loc_code_lock);
    int code = g_loc_code++;
    pthread_mutex_unlock(&g_loc_code_lock);

    *job = (LocJob){
        .call = call,
        .vm = activity->vm,
        .app_context = app_ref,
        .sdk_version = activity->sdkVersion,
        .timeout_ms = timeout_ms,
        .request_code = code,
    };
    pthread_t thread;
    if (pthread_create(&thread, NULL, run_location_job, job) == 0) {
        pthread_detach(thread);
    } else {
        (*env)->DeleteGlobalRef(env, app_ref);
        free(job);
        phone_fail(call, "can't start a thread");
    }
}

PHONE_SERVICE("location.current", handle_current_location)
