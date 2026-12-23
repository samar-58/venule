// Camera capture and photo picking on Android (zero Java).
// - `camera.take`: inserts a MediaStore.Images row, launches ACTION_IMAGE_CAPTURE with EXTRA_OUTPUT,
//   and reads, EXIF-normalizes, downsamples and JPEG-encodes the captured row on activity resume.
// - `camera.pick`: fails with "unavailable on Android" because Android's system photo pickers
//   (ACTION_PICK_IMAGES, ACTION_OPEN_DOCUMENT, ACTION_GET_CONTENT) return the selected content URI
//   exclusively via Activity.onActivityResult, which NativeActivity does not expose to native code.
// Wire formats are documented in examples/host/camera.blood.

#include "phone.h"
#include "phone_jni.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef struct PendingCamera {
    PhoneCall *call;
    uint32_t gen;
    uint32_t max_side;
    JavaVM *vm;
    jobject activity_ref;
    jobject app_context_ref;
    jobject photo_uri_ref;
} PendingCamera;

typedef struct DecodeJob {
    PhoneCall *call;
    uint32_t max_side;
    JavaVM *vm;
    jobject app_context_ref;
    jobject photo_uri_ref;
} DecodeJob;

static pthread_mutex_t g_cam_lock = PTHREAD_MUTEX_INITIALIZER;
static PendingCamera g_cam;

static void delete_media_row(JNIEnv *env, jobject context, jobject uri) {
    if (context == NULL || uri == NULL) return;
    if ((*env)->PushLocalFrame(env, 8) != JNI_OK) return;
    jobject resolver = phone_jni_call_object(env, context, "getContentResolver", "()Landroid/content/ContentResolver;");
    if (resolver != NULL && !(*env)->ExceptionCheck(env)) {
        jclass res_cls = (*env)->GetObjectClass(env, resolver);
        jmethodID del = res_cls != NULL
            ? (*env)->GetMethodID(env, res_cls, "delete", "(Landroid/net/Uri;Ljava/lang/String;[Ljava/lang/String;)I")
            : NULL;
        if (del != NULL) (void)(*env)->CallIntMethod(env, resolver, del, uri, NULL, NULL);
    }
    phone_jni_clear_exception(env);
    (void)(*env)->PopLocalFrame(env, NULL);
}

static jbyteArray read_uri_bytes(JNIEnv *env, jobject context, jobject uri) {
    jobject resolver = phone_jni_call_object(env, context, "getContentResolver", "()Landroid/content/ContentResolver;");
    if (resolver == NULL || (*env)->ExceptionCheck(env)) return NULL;
    jclass res_cls = (*env)->GetObjectClass(env, resolver);
    jmethodID open_is = res_cls != NULL
        ? (*env)->GetMethodID(env, res_cls, "openInputStream", "(Landroid/net/Uri;)Ljava/io/InputStream;") : NULL;
    jobject stream = open_is != NULL ? (*env)->CallObjectMethod(env, resolver, open_is, uri) : NULL;
    if (stream == NULL || (*env)->ExceptionCheck(env)) return NULL;

    jclass baos_cls = (*env)->FindClass(env, "java/io/ByteArrayOutputStream");
    jmethodID baos_ctor = baos_cls != NULL ? (*env)->GetMethodID(env, baos_cls, "<init>", "()V") : NULL;
    jmethodID baos_write = baos_cls != NULL ? (*env)->GetMethodID(env, baos_cls, "write", "([BII)V") : NULL;
    jmethodID baos_to_bytes = baos_cls != NULL ? (*env)->GetMethodID(env, baos_cls, "toByteArray", "()[B") : NULL;
    jobject baos = baos_ctor != NULL ? (*env)->NewObject(env, baos_cls, baos_ctor) : NULL;

    jclass is_cls = (*env)->GetObjectClass(env, stream);
    jmethodID read_m = is_cls != NULL ? (*env)->GetMethodID(env, is_cls, "read", "([B)I") : NULL;
    jmethodID close_m = is_cls != NULL ? (*env)->GetMethodID(env, is_cls, "close", "()V") : NULL;
    jbyteArray chunk = (*env)->NewByteArray(env, 16384);

    jbyteArray out = NULL;
    if (baos != NULL && baos_write != NULL && baos_to_bytes != NULL && read_m != NULL && chunk != NULL) {
        for (;;) {
            jint n = (*env)->CallIntMethod(env, stream, read_m, chunk);
            if ((*env)->ExceptionCheck(env) || n <= 0) break;
            (*env)->CallVoidMethod(env, baos, baos_write, chunk, (jint)0, n);
            if ((*env)->ExceptionCheck(env)) break;
        }
        if (!(*env)->ExceptionCheck(env)) {
            out = (jbyteArray)(*env)->CallObjectMethod(env, baos, baos_to_bytes);
        }
    }
    bool had_exc = phone_jni_clear_exception(env);
    if (close_m != NULL) {
        (*env)->CallVoidMethod(env, stream, close_m);
        phone_jni_clear_exception(env);
    }
    return had_exc ? NULL : out;
}

static void *run_decode_job(void *arg) {
    DecodeJob *job = arg;
    JNIEnv *env = NULL;
    if ((*job->vm)->AttachCurrentThread(job->vm, &env, NULL) != JNI_OK) {
        phone_fail(job->call, "can't attach to Java VM");
        free(job);
        return NULL;
    }

    uint8_t *jpeg_buf = NULL;
    size_t jpeg_len = 0u;
    uint32_t out_w = 0u, out_h = 0u;
    const char *fail_reason = "failed to decode photo";

    if ((*env)->PushLocalFrame(env, 48) == JNI_OK) {
        jbyteArray raw = read_uri_bytes(env, job->app_context_ref, job->photo_uri_ref);
        delete_media_row(env, job->app_context_ref, job->photo_uri_ref);

        if (raw == NULL || (*env)->GetArrayLength(env, raw) == 0) {
            fail_reason = "cancelled";
        } else {
            jobject bitmap = jni_decode_bitmap(env, raw, job->max_side);
            jclass formats = (*env)->FindClass(env, "android/graphics/Bitmap$CompressFormat");
            jobject jpeg = (*env)->GetStaticObjectField(env, formats,
                (*env)->GetStaticFieldID(env, formats, "JPEG", "Landroid/graphics/Bitmap$CompressFormat;"));
            jobject stream = jni_new(env, "java/io/ByteArrayOutputStream", "()V");
            if (jni_bool(env, bitmap, "compress", "(Landroid/graphics/Bitmap$CompressFormat;ILjava/io/OutputStream;)Z",
                    jpeg, (jint)85, stream)) {
                jpeg_buf = jni_copy_bytes(env, (jbyteArray)jni_object(env, stream, "toByteArray", "()[B"), &jpeg_len);
                out_w = (uint32_t)jni_int(env, bitmap, "getWidth", "()I");
                out_h = (uint32_t)jni_int(env, bitmap, "getHeight", "()I");
            }
            jni_void(env, bitmap, "recycle", "()V");
            phone_jni_clear_exception(env);
        }
        (void)(*env)->PopLocalFrame(env, NULL);
    }

    (*env)->DeleteGlobalRef(env, job->photo_uri_ref);
    (*env)->DeleteGlobalRef(env, job->app_context_ref);
    (*job->vm)->DetachCurrentThread(job->vm);

    if (jpeg_buf != NULL && jpeg_len > 0u && out_w > 0u && out_h > 0u) {
        char ws[16], hs[16];
        snprintf(ws, sizeof(ws), "%u", out_w);
        snprintf(hs, sizeof(hs), "%u", out_h);
        phone_reply(job->call, (const char *const[]){ ws, hs }, 2u, jpeg_buf, jpeg_len);
    } else {
        phone_fail(job->call, fail_reason);
    }
    free(jpeg_buf);
    free(job);
    return NULL;
}

static void claim_and_finish_camera(uint32_t gen, JNIEnv *env, const char *fail_reason) {
    pthread_mutex_lock(&g_cam_lock);
    if (g_cam.call == NULL || (gen != 0u && g_cam.gen != gen)) {
        pthread_mutex_unlock(&g_cam_lock);
        return;
    }
    PendingCamera pending = g_cam;
    g_cam.call = NULL;
    g_cam.activity_ref = NULL;
    g_cam.app_context_ref = NULL;
    g_cam.photo_uri_ref = NULL;
    pthread_mutex_unlock(&g_cam_lock);

    if (pending.activity_ref != NULL) (*env)->DeleteGlobalRef(env, pending.activity_ref);
    if (fail_reason != NULL) {
        delete_media_row(env, pending.app_context_ref, pending.photo_uri_ref);
        if (pending.photo_uri_ref != NULL) (*env)->DeleteGlobalRef(env, pending.photo_uri_ref);
        if (pending.app_context_ref != NULL) (*env)->DeleteGlobalRef(env, pending.app_context_ref);
        phone_fail(pending.call, fail_reason);
        return;
    }

    DecodeJob *job = malloc(sizeof(*job));
    if (job == NULL) {
        delete_media_row(env, pending.app_context_ref, pending.photo_uri_ref);
        (*env)->DeleteGlobalRef(env, pending.photo_uri_ref);
        (*env)->DeleteGlobalRef(env, pending.app_context_ref);
        phone_fail(pending.call, "out of memory");
        return;
    }
    *job = (DecodeJob){
        .call = pending.call,
        .max_side = pending.max_side,
        .vm = pending.vm,
        .app_context_ref = pending.app_context_ref,
        .photo_uri_ref = pending.photo_uri_ref,
    };
    pthread_t thread;
    if (pthread_create(&thread, NULL, run_decode_job, job) == 0) {
        pthread_detach(thread);
    } else {
        delete_media_row(env, pending.app_context_ref, pending.photo_uri_ref);
        (*env)->DeleteGlobalRef(env, pending.photo_uri_ref);
        (*env)->DeleteGlobalRef(env, pending.app_context_ref);
        free(job);
        phone_fail(pending.call, "can't start a thread");
    }
}

static void camera_on_resume(void) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) return;
    claim_and_finish_camera(0u, activity->env, NULL);
}

typedef struct CamWatchArg {
    JavaVM *vm;
    uint32_t gen;
} CamWatchArg;

static void *camera_watchdog(void *arg) {
    CamWatchArg *wa = arg;
    JavaVM *vm = wa->vm;
    uint32_t gen = wa->gen;
    free(wa);

    JNIEnv *env = NULL;
    if ((*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) return NULL;
    for (;;) {
        usleep(250000);
        pthread_mutex_lock(&g_cam_lock);
        bool active = g_cam.call != NULL && g_cam.gen == gen;
        jobject local_act = active && g_cam.activity_ref != NULL ? (*env)->NewLocalRef(env, g_cam.activity_ref) : NULL;
        pthread_mutex_unlock(&g_cam_lock);
        if (!active) {
            if (local_act != NULL) (*env)->DeleteLocalRef(env, local_act);
            break;
        }
        bool gone = local_act == NULL || phone_jni_activity_gone(env, local_act);
        if (local_act != NULL) (*env)->DeleteLocalRef(env, local_act);
        if (gone) {
            claim_and_finish_camera(gen, env, "activity destroyed");
            break;
        }
    }
    phone_jni_clear_exception(env);
    (*vm)->DetachCurrentThread(vm);
    return NULL;
}

static jobject insert_capture_row(JNIEnv *env, jobject context) {
    jobject resolver = phone_jni_call_object(env, context, "getContentResolver", "()Landroid/content/ContentResolver;");
    jclass cv_cls = (*env)->FindClass(env, "android/content/ContentValues");
    jmethodID cv_ctor = cv_cls != NULL ? (*env)->GetMethodID(env, cv_cls, "<init>", "()V") : NULL;
    jmethodID cv_put = cv_cls != NULL ? (*env)->GetMethodID(env, cv_cls, "put", "(Ljava/lang/String;Ljava/lang/String;)V") : NULL;
    jobject values = cv_ctor != NULL ? (*env)->NewObject(env, cv_cls, cv_ctor) : NULL;
    if (resolver == NULL || values == NULL || cv_put == NULL || (*env)->ExceptionCheck(env)) return NULL;

    char name[64];
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    snprintf(name, sizeof(name), "blood_%lld_%ld.jpg", (long long)ts.tv_sec, ts.tv_nsec);

    (*env)->CallVoidMethod(env, values, cv_put, (*env)->NewStringUTF(env, "_display_name"), (*env)->NewStringUTF(env, name));
    (*env)->CallVoidMethod(env, values, cv_put, (*env)->NewStringUTF(env, "mime_type"), (*env)->NewStringUTF(env, "image/jpeg"));

    jclass media_cls = (*env)->FindClass(env, "android/provider/MediaStore$Images$Media");
    jfieldID ext_f = media_cls != NULL
        ? (*env)->GetStaticFieldID(env, media_cls, "EXTERNAL_CONTENT_URI", "Landroid/net/Uri;") : NULL;
    jobject ext_uri = ext_f != NULL ? (*env)->GetStaticObjectField(env, media_cls, ext_f) : NULL;
    jclass res_cls = (*env)->GetObjectClass(env, resolver);
    jmethodID insert = res_cls != NULL
        ? (*env)->GetMethodID(env, res_cls, "insert", "(Landroid/net/Uri;Landroid/content/ContentValues;)Landroid/net/Uri;")
        : NULL;
    jobject photo_uri = (insert != NULL && ext_uri != NULL && !(*env)->ExceptionCheck(env))
        ? (*env)->CallObjectMethod(env, resolver, insert, ext_uri, values) : NULL;
    if (phone_jni_clear_exception(env)) return NULL;
    return photo_uri;
}

static void handle_take_photo(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) {
        phone_fail(call, "no activity");
        return;
    }
    JNIEnv *env = activity->env;
    if (!phone_jni_has_permission(env, activity->clazz, "android.permission.CAMERA")) {
        phone_fail(call, "permission denied");
        return;
    }

    unsigned long long max_val = strtoull(phone_arg(call, 0u), NULL, 10);
    uint32_t max_side = max_val > UINT32_MAX ? UINT32_MAX : (uint32_t)max_val;

    pthread_mutex_lock(&g_cam_lock);
    if (g_cam.call != NULL) {
        pthread_mutex_unlock(&g_cam_lock);
        phone_fail(call, "camera already active");
        return;
    }
    pthread_mutex_unlock(&g_cam_lock);

    if ((*env)->PushLocalFrame(env, 24) != JNI_OK) {
        phone_fail(call, "out of memory");
        return;
    }

    jobject app_ctx = phone_jni_call_object(env, activity->clazz, "getApplicationContext", "()Landroid/content/Context;");
    jobject photo_uri = app_ctx != NULL ? insert_capture_row(env, app_ctx) : NULL;
    if (photo_uri == NULL) {
        phone_jni_clear_exception(env);
        (void)(*env)->PopLocalFrame(env, NULL);
        phone_fail(call, "cannot create MediaStore entry");
        return;
    }

    jclass intent_cls = (*env)->FindClass(env, "android/content/Intent");
    jmethodID ctor = intent_cls != NULL ? (*env)->GetMethodID(env, intent_cls, "<init>", "(Ljava/lang/String;)V") : NULL;
    jobject intent = ctor != NULL
        ? (*env)->NewObject(env, intent_cls, ctor, (*env)->NewStringUTF(env, "android.media.action.IMAGE_CAPTURE")) : NULL;
    if (intent != NULL && !(*env)->ExceptionCheck(env)) {
        jmethodID put_parcel = (*env)->GetMethodID(
            env, intent_cls, "putExtra", "(Ljava/lang/String;Landroid/os/Parcelable;)Landroid/content/Intent;");
        jmethodID add_flags = (*env)->GetMethodID(env, intent_cls, "addFlags", "(I)Landroid/content/Intent;");
        if (put_parcel != NULL) {
            (void)(*env)->CallObjectMethod(env, intent, put_parcel, (*env)->NewStringUTF(env, "output"), photo_uri);
        }
        // FLAG_GRANT_READ_URI_PERMISSION (1) | FLAG_GRANT_WRITE_URI_PERMISSION (2).
        if (add_flags != NULL) (void)(*env)->CallObjectMethod(env, intent, add_flags, (jint)3);
    }

    jobject act_ref = (*env)->NewGlobalRef(env, activity->clazz);
    jobject app_ref = (*env)->NewGlobalRef(env, app_ctx);
    jobject uri_ref = (*env)->NewGlobalRef(env, photo_uri);

    if (intent == NULL || act_ref == NULL || app_ref == NULL || uri_ref == NULL || (*env)->ExceptionCheck(env)) {
        phone_jni_clear_exception(env);
        delete_media_row(env, app_ctx, photo_uri);
        if (act_ref != NULL) (*env)->DeleteGlobalRef(env, act_ref);
        if (app_ref != NULL) (*env)->DeleteGlobalRef(env, app_ref);
        if (uri_ref != NULL) (*env)->DeleteGlobalRef(env, uri_ref);
        (void)(*env)->PopLocalFrame(env, NULL);
        phone_fail(call, "out of memory");
        return;
    }

    pthread_mutex_lock(&g_cam_lock);
    g_cam.gen += 1u;
    uint32_t gen = g_cam.gen;
    g_cam.call = call;
    g_cam.max_side = max_side;
    g_cam.vm = activity->vm;
    g_cam.activity_ref = act_ref;
    g_cam.app_context_ref = app_ref;
    g_cam.photo_uri_ref = uri_ref;
    pthread_mutex_unlock(&g_cam_lock);

    char err[160] = "unavailable";
    bool started = phone_jni_start_activity(env, activity->clazz, intent, err, sizeof(err));
    (void)(*env)->PopLocalFrame(env, NULL);

    if (!started) {
        const char *reason = strstr(err, "ActivityNotFound") != NULL || strstr(err, "No Activity found") != NULL
            ? "unavailable" : err;
        claim_and_finish_camera(gen, env, reason);
        return;
    }

    CamWatchArg *wa = malloc(sizeof(*wa));
    if (wa != NULL) {
        wa->vm = activity->vm;
        wa->gen = gen;
        pthread_t thread;
        if (pthread_create(&thread, NULL, camera_watchdog, wa) == 0) pthread_detach(thread);
        else free(wa);
    }
}

static void handle_pick_photo(PhoneCall *call) {
    // System photo pickers return the selected URI solely via Activity.onActivityResult, which
    // android.app.NativeActivity does not expose when hasCode="false" (zero Java).
    phone_fail(call, "unavailable on Android");
}

__attribute__((constructor)) static void register_android_camera_services(void) {
    phone_on_resume(camera_on_resume);
    phone_register("camera.take", handle_take_photo);
    phone_register("camera.pick", handle_pick_photo);
}
