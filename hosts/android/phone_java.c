// Runs the services written in Java (hosts/android/java) and describes the screen to accessibility
// services. The other side of each function here is dev.venule.Native.
#undef blood_ui_a11y_update
#undef blood_ui_a11y_announce

#include "phone.h"
#include "phone_jni.h"

#include <stdlib.h>
#include <string.h>

#include "../../ui_host_abi.h"

static jclass g_native; // dev.venule.Native, kept for as long as this library.
static jmethodID g_start, g_cancel, g_font, g_show_keyboard, g_close_keyboard;
static PhoneScreen g_screen;

// ---- What is on screen --------------------------------------------------------------------------

static A11yNode *g_nodes;
static uint8_t *g_text;
static size_t g_node_count, g_text_length, g_node_capacity, g_text_capacity;
static bool g_watched; // An accessibility service is on.

/// Grows `*buffer` to hold `size` bytes. False when out of memory.
static bool reserve(void **buffer, size_t *capacity, size_t size) {
    if (size <= *capacity) return true;
    void *grown = realloc(*buffer, size * 2u);
    if (grown == NULL) return false;
    *buffer = grown;
    *capacity = size * 2u;
    return true;
}

/// Called after every frame with the visible elements. The pinned host ignores them.
uint64_t blood_ui_a11y_update(
    uint64_t host, const A11yNode *nodes, uint64_t node_count, const uint64_t *removed, uint64_t removed_count,
    const uint8_t *text, uint64_t text_length, uint64_t focus, uint64_t focus_changed) {
    (void)host; (void)removed; (void)removed_count; (void)focus; (void)focus_changed;
    size_t node_bytes = (size_t)node_count * sizeof(A11yNode);
    if (node_count == g_node_count && text_length == g_text_length &&
        (node_bytes == 0u || memcmp(nodes, g_nodes, node_bytes) == 0) &&
        (text_length == 0u || memcmp(text, g_text, (size_t)text_length) == 0)) return 1u;
    if (!reserve((void **)&g_nodes, &g_node_capacity, node_bytes) ||
        !reserve((void **)&g_text, &g_text_capacity, (size_t)text_length)) return 0u;
    if (node_bytes > 0u) memcpy(g_nodes, nodes, node_bytes);
    if (text_length > 0u) memcpy(g_text, text, (size_t)text_length);
    g_node_count = (size_t)node_count;
    g_text_length = (size_t)text_length;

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

/// A u32 count, the elements, then the text their labels and values are offsets into.
static jbyteArray native_elements(JNIEnv *env, jclass type) {
    (void)type;
    uint32_t count = (uint32_t)g_node_count;
    jsize node_bytes = (jsize)(g_node_count * sizeof(A11yNode));
    jbyteArray out = (*env)->NewByteArray(env, 4 + node_bytes + (jsize)g_text_length);
    if (out == NULL) return NULL;
    (*env)->SetByteArrayRegion(env, out, 0, 4, (const jbyte *)&count);
    if (node_bytes > 0) (*env)->SetByteArrayRegion(env, out, 4, node_bytes, (const jbyte *)g_nodes);
    if (g_text_length > 0u) (*env)->SetByteArrayRegion(env, out, 4 + node_bytes, (jsize)g_text_length, (const jbyte *)g_text);
    return out;
}

static void native_watch(JNIEnv *env, jclass type, jboolean on) {
    (void)env; (void)type;
    g_watched = on;
}

static void native_press(JNIEnv *env, jclass type, jlong element) {
    (void)env; (void)type;
    g_screen.press((uint64_t)element);
}

static void native_scroll(JNIEnv *env, jclass type, jfloat x, jfloat y, jfloat amount) {
    (void)env; (void)type;
    g_screen.scroll(x, y, amount);
}

static jboolean native_back(JNIEnv *env, jclass type) {
    (void)env; (void)type;
    return g_screen.back();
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

void phone_keyboard(ANativeActivity *activity, bool open) {
    JNIEnv *env = activity->env;
    if (g_native == NULL || (*env)->ExceptionCheck(env)) return;
    (*env)->CallStaticVoidMethod(env, g_native, open ? g_show_keyboard : g_close_keyboard);
    (void)phone_jni_clear_exception(env);
}

// ---- Services -----------------------------------------------------------------------------------

void phone_java_attach(ANativeActivity *activity, PhoneScreen screen) {
    g_screen = screen;
    JNIEnv *env = activity->env;
    if (g_native != NULL || (*env)->PushLocalFrame(env, 16) != JNI_OK) return;
    // FindClass can't see the app's classes from here, but the activity's own loader can.
    jobject type = jni_object(env, activity->clazz, "getClass", "()Ljava/lang/Class;");
    jobject loader = jni_object(env, type, "getClassLoader", "()Ljava/lang/ClassLoader;");
    jclass native = (jclass)jni_object(env, loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;",
        (*env)->NewStringUTF(env, "dev.venule.Native"));
    static const JNINativeMethod k_methods[] = {
        { "reply", "(JI[B)V", (void *)native_reply },
        { "elements", "()[B", (void *)native_elements },
        { "watch", "(Z)V", (void *)native_watch },
        { "press", "(J)V", (void *)native_press },
        { "scroll", "(FFF)V", (void *)native_scroll },
        { "back", "()Z", (void *)native_back },
        { "insetsChanged", "()V", (void *)native_insets_changed },
        { "typingArea", "(IIII)V", (void *)native_typing_area },
        { "giveUpTouch", "()V", (void *)native_give_up_touch },
        { "typed", "([BIII)V", (void *)native_typed },
        { "typedReturn", "()V", (void *)native_typed_return },
    };
    if (native != NULL && (*env)->RegisterNatives(env, native, k_methods, sizeof(k_methods) / sizeof(*k_methods)) == JNI_OK) {
        g_start = (*env)->GetStaticMethodID(env, native, "start", "(JLjava/lang/String;[B[B)V");
        g_cancel = (*env)->GetStaticMethodID(env, native, "cancel", "(J)V");
        g_font = (*env)->GetStaticMethodID(env, native, "font", "(I)Landroid/graphics/Typeface;");
        g_show_keyboard = (*env)->GetStaticMethodID(env, native, "showKeyboard", "()V");
        g_close_keyboard = (*env)->GetStaticMethodID(env, native, "closeKeyboard", "()V");
        jmethodID loaded = (*env)->GetStaticMethodID(env, native, "loaded", "()V");
        if (!(*env)->ExceptionCheck(env)) {
            phone_abandon_java_calls();
            (*env)->CallStaticVoidMethod(env, native, loaded);
            g_native = (*env)->NewGlobalRef(env, native);
        }
    }
    phone_jni_clear_exception(env);
    (void)(*env)->PopLocalFrame(env, NULL);
}

/// The app's font for a face from 16 up, or NULL. Called by the pinned text code: see text_android.patch.
jobject venule_font(JNIEnv *env, uint32_t slot) {
    jobject font = g_native != NULL ? (*env)->CallStaticObjectMethod(env, g_native, g_font, (jint)slot) : NULL;
    return phone_jni_clear_exception(env) ? NULL : font;
}

static void cancel(PhoneCall *call) {
    ANativeActivity *activity = phone_activity();
    if (activity == NULL) return;
    (*activity->env)->CallStaticVoidMethod(activity->env, g_native, g_cancel, (jlong)phone_call_id(call));
    phone_jni_clear_exception(activity->env);
}

void phone_java_start(PhoneCall *call, const char *service, const uint8_t *args, size_t args_length) {
    ANativeActivity *activity = phone_activity();
    if (g_native == NULL || activity == NULL) { phone_fail(call, "no activity"); return; }
    JNIEnv *env = activity->env;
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
        (*env)->CallStaticVoidMethod(env, g_native, g_start, (jlong)call_id, name, java_args, java_body);
        if (phone_jni_clear_exception(env)) phone_reply_by_id(call_id, PHONE_FAILED, calloc(1u, 4u), 4u); // No values.
    }
    (void)(*env)->PopLocalFrame(env, NULL);
}
