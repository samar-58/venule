// Runs the services written in Java (hosts/android/java) and describes the screen to accessibility
// services. The other side of each function here is dev.venule.Native.
#undef blood_ui_a11y_update
#undef blood_ui_a11y_announce

#include "phone.h"
#include "phone_jni.h"

#include <android/api-level.h>
#include <android/asset_manager_jni.h>
#include <stdlib.h>
#include <string.h>

#include "../../ui_host_abi.h"

static jclass g_native; // dev.venule.Native, kept for as long as this library.
static jmethodID g_start, g_cancel, g_font, g_show_keyboard, g_close_keyboard, g_heard, g_failed, g_assets;
static PhoneScreen g_screen;
static bool g_loaded; // Java has let go of what an older build of this library had started.

// ---- What is on screen --------------------------------------------------------------------------

static bool g_watched; // An accessibility service is on.

/// Called after every frame that changed something. What is on the screen is only looked at when a service asks:
/// see elements in app_host.c.
uint64_t blood_ui_a11y_update(
    uint64_t host, const A11yNode *nodes, uint64_t node_count, const uint64_t *removed, uint64_t removed_count,
    const uint8_t *text, uint64_t text_length, uint64_t focus, uint64_t focus_changed) {
    (void)host; (void)nodes; (void)node_count; (void)removed; (void)removed_count;
    (void)text; (void)text_length; (void)focus; (void)focus_changed;
    ANativeActivity *activity = phone_activity();
    if (!g_watched || activity == NULL || (*activity->env)->PushLocalFrame(activity->env, 16) != JNI_OK) return 1u;
    jni_void(activity->env, activity->clazz, "elementsChanged", "()V");
    phone_jni_clear_exception(activity->env);
    (void)(*activity->env)->PopLocalFrame(activity->env, NULL);
    return 1u;
}

uint64_t blood_ui_a11y_announce(uint64_t host, const uint8_t *text, uint64_t length, uint64_t polite) {
    (void)host; (void)polite;
    ANativeActivity *activity = phone_activity();
    char *message = activity != NULL ? malloc((size_t)length + 1u) : NULL;
    if (message == NULL) return 0u;
    memcpy(message, text, (size_t)length);
    message[length] = '\0';
    if ((*activity->env)->PushLocalFrame(activity->env, 16) == JNI_OK) {
        jni_void(activity->env, activity->clazz, "announce", "(Ljava/lang/String;)V", phone_jni_new_string(activity->env, message));
        phone_jni_clear_exception(activity->env);
        (void)(*activity->env)->PopLocalFrame(activity->env, NULL);
    }
    free(message);
    return 1u;
}

// ---- Native methods -----------------------------------------------------------------------------

static void native_reply(JNIEnv *env, jclass type, jlong call_id, jint state, jbyteArray packed) {
    (void)type;
    size_t length = 0u;
    uint8_t *bytes = jni_copy_bytes(env, packed, &length);
    phone_reply_by_id((uint64_t)call_id, (PhoneState)state, bytes, bytes != NULL ? length : 0u);
}

static void native_answers_soon(JNIEnv *env, jclass type, jlong call_id, jboolean keep_after_more) {
    (void)env; (void)type;
    phone_answers_soon((uint64_t)call_id, keep_after_more);
}

static void native_watch(JNIEnv *env, jclass type, jboolean on) {
    (void)env; (void)type;
    g_watched = on;
}

static jboolean native_back(JNIEnv *env, jclass type) {
    (void)env; (void)type;
    return g_screen.back();
}

static void native_back_gesture(JNIEnv *env, jclass type, jint phase, jfloat part) {
    (void)env; (void)type;
    g_screen.back_gesture((uint32_t)phase, part);
}

static void native_insets_changed(JNIEnv *env, jclass type) {
    (void)env; (void)type;
    g_screen.insets_changed();
}

static void native_typing_area(JNIEnv *env, jclass type, jint left, jint top, jint right, jint bottom) {
    (void)env; (void)type;
    g_screen.typing_area(left, top, right, bottom);
}

static void native_give_up_touch(JNIEnv *env, jclass type) {
    (void)env; (void)type;
    g_screen.give_up_touch();
}

static void native_dragged(JNIEnv *env, jclass type, jint phase, jfloat x, jfloat y) {
    (void)env; (void)type;
    g_screen.dragged((uint32_t)phase, x, y);
}

static void native_typed(JNIEnv *env, jclass type, jbyteArray text, jint caret_top, jint caret_bottom, jint height) {
    (void)type;
    size_t length = 0u;
    uint8_t *bytes = jni_copy_bytes(env, text, &length);
    g_screen.typed(bytes, bytes != NULL ? length : 0u, caret_top, caret_bottom, height);
}

static void native_typed_return(JNIEnv *env, jclass type) {
    (void)env; (void)type;
    g_screen.typed_return();
}

// ---- While the app isn't on the screen ----------------------------------------------------------
//
// dev.venule.Hidden decides when; app_host.c does it.

static void settle_loaded(JNIEnv *env) {
    if (g_loaded) return;
    g_loaded = true;
    phone_abandon_java_calls();
    jmethodID loaded = (*env)->GetStaticMethodID(env, g_native, "loaded", "()V");
    if (loaded != NULL) (*env)->CallStaticVoidMethod(env, g_native, loaded);
    (void)phone_jni_clear_exception(env);
}

static jboolean native_open(JNIEnv *env, jclass type, jstring folder) {
    (void)type;
    JavaVM *vm = NULL;
    char *path = phone_jni_strdup(env, folder);
    settle_loaded(env);
    bool open = path != NULL && (*env)->GetJavaVM(env, &vm) == JNI_OK && venule_hidden_open(vm, path);
    free(path);
    return open;
}

static jboolean native_running(JNIEnv *env, jclass type) { (void)env; (void)type; return venule_running(); }
static void native_tick(JNIEnv *env, jclass type) { (void)env; (void)type; venule_hidden_tick(); }
static void native_save(JNIEnv *env, jclass type) { (void)env; (void)type; venule_hidden_save(); }
static void native_close(JNIEnv *env, jclass type) { (void)env; (void)type; venule_hidden_close(); }
static jboolean native_busy(JNIEnv *env, jclass type) { (void)env; (void)type; return venule_busy(); }

void phone_heard(bool changed, uint32_t wake_ms) {
    JNIEnv *env = phone_env();
    if (g_native == NULL || env == NULL) return;
    (*env)->CallStaticVoidMethod(env, g_native, g_heard, (jboolean)changed, (jint)wake_ms);
    (void)phone_jni_clear_exception(env);
}

void phone_failed(const char *message) {
    JNIEnv *env = phone_env();
    if (g_native == NULL || env == NULL || (*env)->PushLocalFrame(env, 8) != JNI_OK) return;
    (*env)->CallStaticVoidMethod(env, g_native, g_failed, phone_jni_new_string(env, message));
    (void)phone_jni_clear_exception(env);
    (void)(*env)->PopLocalFrame(env, NULL);
}

AAssetManager *phone_assets(void) {
    static jobject kept; // The native manager lives as long as the Java one.
    JNIEnv *env = phone_env();
    if (g_native == NULL || env == NULL) return NULL;
    if (kept == NULL) {
        jobject assets = (*env)->CallStaticObjectMethod(env, g_native, g_assets);
        if (phone_jni_clear_exception(env) || assets == NULL) return NULL;
        kept = (*env)->NewGlobalRef(env, assets);
        (*env)->DeleteLocalRef(env, assets);
    }
    return kept != NULL ? AAssetManager_fromJava(env, kept) : NULL;
}

void phone_keyboard(ANativeActivity *activity, bool open) {
    JNIEnv *env = activity->env;
    if (g_native == NULL || (*env)->ExceptionCheck(env)) return;
    (*env)->CallStaticVoidMethod(env, g_native, open ? g_show_keyboard : g_close_keyboard);
    (void)phone_jni_clear_exception(env);
}

// ---- Services -----------------------------------------------------------------------------------

/// Connects dev.venule.Native, found through the app's class loader: FindClass can't see the app's classes from here.
static void attach(JNIEnv *env, jobject loader) {
    jclass native = (jclass)jni_object(env, loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;",
        (*env)->NewStringUTF(env, "dev.venule.Native"));
    static const JNINativeMethod k_methods[] = {
        { "reply", "(JI[B)V", (void *)native_reply },
        { "answersSoon", "(JZ)V", (void *)native_answers_soon },
        { "watch", "(Z)V", (void *)native_watch },
        { "back", "()Z", (void *)native_back },
        { "backGesture", "(IF)V", (void *)native_back_gesture },
        { "insetsChanged", "()V", (void *)native_insets_changed },
        { "typingArea", "(IIII)V", (void *)native_typing_area },
        { "giveUpTouch", "()V", (void *)native_give_up_touch },
        { "dragged", "(IFF)V", (void *)native_dragged },
        { "typed", "([BIII)V", (void *)native_typed },
        { "typedReturn", "()V", (void *)native_typed_return },
        { "open", "(Ljava/lang/String;)Z", (void *)native_open },
        { "running", "()Z", (void *)native_running },
        { "tick", "()V", (void *)native_tick },
        { "save", "()V", (void *)native_save },
        { "close", "()V", (void *)native_close },
        { "busy", "()Z", (void *)native_busy },
    };
    if (native != NULL && (*env)->RegisterNatives(env, native, k_methods, sizeof(k_methods) / sizeof(*k_methods)) == JNI_OK) {
        g_start = (*env)->GetStaticMethodID(env, native, "start", "(JILjava/lang/String;[B[B)V");
        g_cancel = (*env)->GetStaticMethodID(env, native, "cancel", "(J)V");
        g_font = (*env)->GetStaticMethodID(env, native, "font", "(I)Landroid/graphics/Typeface;");
        g_show_keyboard = (*env)->GetStaticMethodID(env, native, "showKeyboard", "()V");
        g_close_keyboard = (*env)->GetStaticMethodID(env, native, "closeKeyboard", "()V");
        g_heard = (*env)->GetStaticMethodID(env, native, "heard", "(ZI)V");
        g_failed = (*env)->GetStaticMethodID(env, native, "failed", "(Ljava/lang/String;)V");
        g_assets = (*env)->GetStaticMethodID(env, native, "assets", "()Landroid/content/res/AssetManager;");
        if (!(*env)->ExceptionCheck(env)) g_native = (*env)->NewGlobalRef(env, native);
    }
    phone_jni_clear_exception(env);
}

void phone_java_attach(ANativeActivity *activity, PhoneScreen screen) {
    g_screen = screen;
    JNIEnv *env = activity->env;
    if (g_native == NULL && (*env)->PushLocalFrame(env, 16) == JNI_OK) {
        jobject type = jni_object(env, activity->clazz, "getClass", "()Ljava/lang/Class;");
        attach(env, jni_object(env, type, "getClassLoader", "()Ljava/lang/ClassLoader;"));
        (void)(*env)->PopLocalFrame(env, NULL);
    }
    if (g_native != NULL) settle_loaded(env);
}

/// Android calls this after dev.venule.Hidden has loaded the library, when there is no activity to hand over Java. An
/// activity loads it without. tools/cli adds the Blood function that exports it: see onLoad in android.ts.
jint venule_on_load(JavaVM *vm, void *reserved) {
    (void)reserved;
    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK || (*env)->PushLocalFrame(env, 16) != JNI_OK) return JNI_ERR;
    jobject thread = jni_static(env, "java/lang/Thread", "currentThread", "()Ljava/lang/Thread;");
    jobject loader = jni_object(env, thread, "getContextClassLoader", "()Ljava/lang/ClassLoader;");
    if (g_native == NULL && loader != NULL && !(*env)->ExceptionCheck(env)) attach(env, loader);
    (void)phone_jni_clear_exception(env);
    (void)(*env)->PopLocalFrame(env, NULL);
    return JNI_VERSION_1_6;
}

/// The app's font for a face from 16 up, or NULL. Called by the pinned text code: see text_android.patch.
jobject venule_font(JNIEnv *env, uint32_t slot) {
    jobject font = g_native != NULL ? (*env)->CallStaticObjectMethod(env, g_native, g_font, (jint)slot) : NULL;
    return phone_jni_clear_exception(env) ? NULL : font;
}

static void cancel(PhoneCall *call) {
    JNIEnv *env = phone_env();
    if (env == NULL) return;
    (*env)->CallStaticVoidMethod(env, g_native, g_cancel, (jlong)phone_call_id(call));
    phone_jni_clear_exception(env);
}

void phone_java_start(PhoneCall *call, const char *service, const uint8_t *args, size_t args_length) {
    JNIEnv *env = phone_env();
    if (g_native == NULL || env == NULL) { phone_fail(call, "unavailable"); return; }
    if ((*env)->PushLocalFrame(env, 8) != JNI_OK) { phone_fail(call, "out of memory"); return; }
    size_t body_length = 0u;
    const uint8_t *body = phone_body(call, &body_length);
    jstring name = phone_jni_new_string(env, service);
    jbyteArray java_args = jni_bytes(env, args, args_length);
    jbyteArray java_body = jni_bytes(env, body, body_length);
    if (java_body == NULL || java_args == NULL || name == NULL) {
        phone_jni_clear_exception(env);
        phone_fail(call, "out of memory");
    } else {
        // Java receives an opaque monotonic id; it may finish the call before this returns.
        uint64_t call_id = phone_call_id(call);
        phone_mark_java_owned(call);
        phone_on_cancel(call, cancel);
        (*env)->CallStaticVoidMethod(env, g_native, g_start, (jlong)call_id, (jint)phone_call_request(call), name, java_args, java_body);
        if (phone_jni_clear_exception(env)) phone_reply_by_id(call_id, PHONE_FAILED, calloc(1u, 4u), 4u); // No values.
    }
    (void)(*env)->PopLocalFrame(env, NULL);
}
