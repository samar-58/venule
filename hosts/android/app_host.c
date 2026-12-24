// Venule's layer over the pinned `ui.android` NativeActivity host. The host sources stay
// byte-identical to the locked package; this file wraps them at their C seams to add:
//   - system bar and display cutout insets, delivered to Blood before each layout,
//   - text input: a hidden system EditText holds the keyboard session, and its edits are forwarded
//     to Blood. The pinned host's own keyboard request fails because NativeActivity's view can't
//     take focus, and it forwards no typed characters,
//   - text measurement at raster size, so hinted glyph advances match what is drawn,
//   - services (see phone.h), the Back button, foreground and background events, and saved state,
//   - opt-in protocol-1 benchmark events.
//
// The staged build renames six symbols for every C source (see `stageAndroidCdylibPackage`):
//   ANativeActivity_onCreate -> venule_ui_android_on_create  (the pinned host's entrypoint)
//   blood_android_event      -> venule_android_event         (the pinned host's calls to Blood)
//   AKeyEvent_getKeyCode     -> venule_key_code              (the pinned host's key lookups)
//   AInputQueue_preDispatchEvent -> venule_pre_dispatch      (tells when a key reaches the app)
//   ANativeActivity_showSoftInput, ANativeActivity_hideSoftInput -> venule_show_keyboard, _hide_keyboard
// All state below belongs to the UI thread, like the host it wraps.
#undef ANativeActivity_onCreate
#undef blood_android_event
#undef AKeyEvent_getKeyCode
#undef AInputQueue_preDispatchEvent
#undef ANativeActivity_showSoftInput
#undef ANativeActivity_hideSoftInput

#include <android/choreographer.h>
#include <android/input.h>
#include <android/keycodes.h>
#include <android/native_activity.h>
#include <jni.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/system_properties.h>
#include <time.h>
#include <unistd.h>

#include "../AndroidApp.h"
#include "android_renderer.h"
#include "bench_trace.h"
#include "phone.h"
#include "phone_jni.h"
#include "vulkan_android.h"

#define VENULE_BENCH_PROPERTY "debug.venule.bench"

// Venule's own events and request bit, numbered as in examples/host/app.blood.
enum { EV_REPLY = 100, EV_BACK, EV_FOREGROUND, EV_BACKGROUND, EV_TOUCH, EV_APPEARANCE };
enum { TOUCH_DOWN, TOUCH_MOVE, TOUCH_UP, TOUCH_CANCEL };
#define TOUCH_WAS_CANCELED 0x20 // MotionEvent.FLAG_CANCELED, which the NDK leaves out.
#define REQ_HANDLES_BACK 8u
#define REQ_LIGHT 16u

typedef struct Edges { int32_t left, top, right, bottom; } Edges;

// Exported by examples/*/android.blood. Units are 1/16 dp, matching HostEvent coordinates.
bool blood_android_set_insets(uint64_t handle, int32_t left, int32_t top, int32_t right, int32_t bottom);

void venule_ui_android_on_create(ANativeActivity *activity, void *saved_state, size_t saved_state_size);

static ANativeActivityCallbacks g_host;
static BloodAndroidRendererOps g_ops;
static VenuleBenchAndroidTrace g_trace;
static ANativeActivity *g_activity;
static ANativeWindow *g_window;
static float g_scale = 1.0f;
static Edges g_insets_px;
static uint64_t g_insets_handle; // Handle that last received g_insets_px; 0 forces delivery.
static uint64_t g_frame_start_us;
static uint64_t g_handle;    // The running app, once it has handled an event.
static bool g_handles_back;
static bool g_light; // The app is drawn in light mode.
static const AInputEvent *g_dispatching; // The key event that passed the keyboard and reached the app.
static bool g_back_key;      // That event is a Back press the app wants.
static bool g_editing;       // Blood has a focused text field.
static uint8_t g_typed[4];   // UTF-8 for the key event the host is handling, if it types something.
static size_t g_typed_len;
static uint32_t g_typed_char;

// ---- Insets -------------------------------------------------------------------------------------

static jobject call_object(JNIEnv *env, jobject target, const char *name, const char *signature) {
    if (target == NULL || (*env)->ExceptionCheck(env)) return NULL;
    jmethodID method = (*env)->GetMethodID(env, (*env)->GetObjectClass(env, target), name, signature);
    return method != NULL ? (*env)->CallObjectMethod(env, target, method) : NULL;
}

static int32_t int_member(JNIEnv *env, jobject target, const char *name, bool is_field) {
    if (target == NULL || (*env)->ExceptionCheck(env)) return 0;
    jclass type = (*env)->GetObjectClass(env, target);
    if (is_field) {
        jfieldID field = (*env)->GetFieldID(env, type, name, "I");
        return field != NULL ? (*env)->GetIntField(env, target, field) : 0;
    }
    jmethodID method = (*env)->GetMethodID(env, type, name, "()I");
    return method != NULL ? (*env)->CallIntMethod(env, target, method) : 0;
}

static jint inset_type(JNIEnv *env, jclass types, const char *name) {
    if (types == NULL || (*env)->ExceptionCheck(env)) return 0;
    jmethodID method = (*env)->GetStaticMethodID(env, types, name, "()I");
    return method != NULL ? (*env)->CallStaticIntMethod(env, types, method) : 0;
}

/// Reads the current insets. Returns false, leaving `out` alone, before the window is attached.
static bool read_insets(ANativeActivity *activity, Edges *out) {
    JNIEnv *env = activity->env;
    if ((*env)->ExceptionCheck(env) || (*env)->PushLocalFrame(env, 16) != JNI_OK) {
        (*env)->ExceptionClear(env);
        return false;
    }
    jobject window = call_object(env, activity->clazz, "getWindow", "()Landroid/view/Window;");
    jobject decor = call_object(env, window, "getDecorView", "()Landroid/view/View;");
    jobject root = call_object(env, decor, "getRootWindowInsets", "()Landroid/view/WindowInsets;");
    Edges edges = { 0 };
    bool ok = root != NULL;
    if (ok && activity->sdkVersion >= 30) {
        jclass types = (*env)->FindClass(env, "android/view/WindowInsets$Type");
        jint mask = inset_type(env, types, "systemBars") | inset_type(env, types, "displayCutout") |
            inset_type(env, types, "ime"); // Keeps content above the open keyboard.
        jmethodID get = (*env)->ExceptionCheck(env) ? NULL
            : (*env)->GetMethodID(env, (*env)->GetObjectClass(env, root), "getInsets", "(I)Landroid/graphics/Insets;");
        jobject insets = get != NULL ? (*env)->CallObjectMethod(env, root, get, mask) : NULL;
        ok = insets != NULL;
        edges = (Edges){
            int_member(env, insets, "left", true), int_member(env, insets, "top", true),
            int_member(env, insets, "right", true), int_member(env, insets, "bottom", true),
        };
    } else if (ok) {
        edges = (Edges){
            int_member(env, root, "getSystemWindowInsetLeft", false),
            int_member(env, root, "getSystemWindowInsetTop", false),
            int_member(env, root, "getSystemWindowInsetRight", false),
            int_member(env, root, "getSystemWindowInsetBottom", false),
        };
    }
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        ok = false;
    }
    (void)(*env)->PopLocalFrame(env, NULL);
    if (ok) *out = edges;
    return ok;
}

static bool refresh_insets(ANativeActivity *activity) {
    Edges next;
    if (activity != g_activity || !read_insets(activity, &next)) return false;
    if (memcmp(&next, &g_insets_px, sizeof(next)) == 0) return false;
    g_insets_px = next;
    g_insets_handle = 0u;
    return true;
}

static int32_t fixed16_exact(float px) { return (int32_t)lroundf(px / g_scale * 16.0f); }
static int32_t fixed16(int32_t px) { return fixed16_exact((float)px); }

// ---- Typed text ---------------------------------------------------------------------------------

/// The character a key types with its modifiers, or 0. Dead keys (accents) report 0.
static uint32_t typed_character(const AInputEvent *event) {
    JNIEnv *env = g_activity != NULL ? g_activity->env : NULL;
    if (env == NULL || (*env)->ExceptionCheck(env) || (*env)->PushLocalFrame(env, 8) != JNI_OK) {
        if (env != NULL) (*env)->ExceptionClear(env);
        return 0u;
    }
    jint character = 0;
    jclass type = (*env)->FindClass(env, "android/view/KeyCharacterMap");
    jmethodID load = type != NULL
        ? (*env)->GetStaticMethodID(env, type, "load", "(I)Landroid/view/KeyCharacterMap;") : NULL;
    jobject map = load != NULL
        ? (*env)->CallStaticObjectMethod(env, type, load, (jint)AInputEvent_getDeviceId(event)) : NULL;
    if (map != NULL && !(*env)->ExceptionCheck(env)) {
        jmethodID get = (*env)->GetMethodID(env, type, "get", "(II)I");
        if (get != NULL) {
            character = (*env)->CallIntMethod(
                env, map, get, (jint)AKeyEvent_getKeyCode(event), (jint)AKeyEvent_getMetaState(event));
        }
    }
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionClear(env);
        character = 0;
    }
    (void)(*env)->PopLocalFrame(env, NULL);
    // Negative values carry KeyCharacterMap.COMBINING_ACCENT.
    return character >= 0x20 && character != 0x7F && character <= 0x10FFFF ? (uint32_t)character : 0u;
}

static bool touch(const AInputEvent *event);

static size_t encode_utf8(uint32_t c, uint8_t out[4]) {
    if (c < 0x80u) { out[0] = (uint8_t)c; return 1u; }
    if (c < 0x800u) { out[0] = (uint8_t)(0xC0u | c >> 6u); out[1] = (uint8_t)(0x80u | (c & 0x3Fu)); return 2u; }
    if (c < 0x10000u) {
        out[0] = (uint8_t)(0xE0u | c >> 12u);
        out[1] = (uint8_t)(0x80u | (c >> 6u & 0x3Fu));
        out[2] = (uint8_t)(0x80u | (c & 0x3Fu));
        return 3u;
    }
    out[0] = (uint8_t)(0xF0u | c >> 18u);
    out[1] = (uint8_t)(0x80u | (c >> 12u & 0x3Fu));
    out[2] = (uint8_t)(0x80u | (c >> 6u & 0x3Fu));
    out[3] = (uint8_t)(0x80u | (c & 0x3Fu));
    return 4u;
}

int32_t venule_pre_dispatch(AInputQueue *queue, AInputEvent *event) {
    if (AInputEvent_getType(event) == AINPUT_EVENT_TYPE_MOTION && touch(event)) {
        AInputQueue_finishEvent(queue, event, 1);
        return 1; // The pinned host leaves the event alone.
    }
    int32_t consumed = AInputQueue_preDispatchEvent(queue, event);
    g_dispatching = consumed == 0 ? event : NULL;
    return consumed;
}

/// The pinned host only forwards the few keys it has codes for. A hardware key that types into the
/// focused field, or a Back press the app wants, is reported as Tab so it is dispatched with the host's
/// usual lifecycle checks; `venule_android_event` then swaps the Tab for what it stands for.
int32_t venule_key_code(const AInputEvent *event) {
    int32_t code = AKeyEvent_getKeyCode(event);
    g_typed_len = 0u;
    g_back_key = false;
    if (event != g_dispatching) return code; // The keyboard may still take it, for example to close.
    if (code == AKEYCODE_BACK && g_handles_back) {
        g_back_key = true;
        return AKEYCODE_TAB;
    }
    if (!g_editing || AKeyEvent_getAction(event) != AKEY_EVENT_ACTION_DOWN ||
        (AKeyEvent_getMetaState(event) & (AMETA_CTRL_ON | AMETA_META_ON)) != 0) return code;
    g_typed_char = typed_character(event);
    if (g_typed_char == 0u) return code;
    g_typed_len = encode_utf8(g_typed_char, g_typed);
    return AKEYCODE_TAB;
}

// ---- Queued events ------------------------------------------------------------------------------
//
// Blood may only be called from inside the pinned host's dispatch, which has no entry point for our
// events. They wait here until `flush_events` or the next ordinary event carries them in.

typedef struct AppEvent {
    uint32_t kind, mods;
    int32_t a, b;
    uint64_t t_ns; // When it happened, or 0 for when it is sent.
    uint8_t *text; // Owned.
    size_t len;
} AppEvent;

static AppEvent *g_events;
static size_t g_events_len, g_events_cap;
static bool g_flushing;

static void queue_event(AppEvent event) {
    if (g_events_len == g_events_cap) {
        size_t cap = g_events_cap != 0u ? g_events_cap * 2u : 16u;
        AppEvent *grown = realloc(g_events, cap * sizeof(*grown));
        if (grown == NULL) { free(event.text); return; }
        g_events = grown;
        g_events_cap = cap;
    }
    g_events[g_events_len++] = event;
}

static void clear_events(void) {
    for (size_t i = 0u; i < g_events_len; i += 1u) free(g_events[i].text);
    g_events_len = 0u;
}

/// A redraw request makes the host dispatch a resize, which `venule_android_event` replaces with
/// the queued events. While the app is paused nothing is dispatched and they stay queued.
static void flush_events(void) {
    if (g_events_len == 0u || g_activity == NULL || g_window == NULL) return;
    g_flushing = true;
    g_host.onNativeWindowRedrawNeeded(g_activity, g_window);
    g_flushing = false;
}

static void on_replies(void) {
    AppEvent event = { .kind = EV_REPLY };
    uint32_t request = 0u;
    PhoneState state = PHONE_FAILED;
    while (phone_take_reply(g_handle, &request, &state, &event.text, &event.len)) {
        event.a = (int32_t)request;
        event.b = (int32_t)state;
        queue_event(event);
    }
    flush_events();
}

ANativeActivity *phone_activity(void) { return g_activity; }

static void press_element(uint64_t element) {
    queue_event((AppEvent){
        .kind = BLOOD_ANDROID_EV_A11Y_ACTION, .mods = UI_A11Y_ACT_PRESS, .a = (int32_t)element, .b = (int32_t)(element >> 32),
    });
    flush_events();
}

static bool go_back(void) {
    if (!g_handles_back) return false;
    queue_event((AppEvent){ .kind = EV_BACK });
    flush_events();
    return true;
}

static void scroll_screen(float x, float y, float amount) {
    queue_event((AppEvent){ .kind = BLOOD_ANDROID_EV_MOVE, .a = fixed16_exact(x), .b = fixed16_exact(y) });
    queue_event((AppEvent){ .kind = BLOOD_ANDROID_EV_SCROLL, .b = fixed16_exact(amount) });
    flush_events();
}

void venule_request(uint64_t handle, uint32_t request, const uint8_t *service, size_t service_length,
    const uint8_t *args, size_t args_length, const uint8_t *body, size_t body_length) {
    phone_start(handle, request, service, service_length, args, args_length, body, body_length);
}

// ---- Keyboard session ---------------------------------------------------------------------------
//
// The system keyboard types into a hidden 1x1 EditText. NativeActivity owns the window's surface, so
// the view never draws. Rather than follow its callbacks through Java, while a field
// is focused the text is read once per frame and the difference is sent as Backspaces and insertions.
// Blood owns the real text and caret; `g_sent` is only the part of the EditText already forwarded.

#define SESSION_MAX 4096 // UTF-16 units

static jobject g_editor; // Global reference to the current activity's EditText.
static jchar g_sent[SESSION_MAX];
static jsize g_sent_len;
static jchar g_preedit[SESSION_MAX];
static jsize g_preedit_len;
static bool g_poll_posted;
static bool g_pointer_down;
static int32_t g_finger = -1; // The touch being followed, or -1.
static int g_show_retries;  // Android refuses the keyboard until the window regains focus.
static bool g_hide_pending; // The keyboard should close once the finger lifts.
static int g_poll_linger; // Frames to keep watching insets after the keyboard starts closing.

static void push_edit(uint32_t kind, uint32_t mods, int32_t a, const jchar *units, jsize count) {
    AppEvent event = { .kind = kind, .mods = mods, .a = a };
    if (units != NULL) {
        event.text = malloc((size_t)count * 3u + 1u); // UTF-16 to UTF-8 grows by at most 3 bytes a unit.
        if (event.text == NULL) return;
        for (jsize i = 0; i < count; i += 1) {
            uint32_t c = units[i];
            if (c >= 0xD800u && c < 0xDC00u && i + 1 < count && units[i + 1] >= 0xDC00u && units[i + 1] < 0xE000u) {
                c = 0x10000u + ((c - 0xD800u) << 10u) + (units[++i] - 0xDC00u);
            } else if (c >= 0xD800u && c < 0xE000u) {
                c = 0xFFFDu;
            }
            event.len += encode_utf8(c, event.text + event.len);
        }
        event.a = (int32_t)event.len;
    }
    queue_event(event);
}

/// Counts the characters, as a reader sees them, from unit `*from` to the end of `units`, moving
/// `*from` back to the start of the character it falls inside.
static int characters_from(JNIEnv *env, const jchar *units, jsize len, jsize *from) {
    jstring text = (*env)->NewString(env, units, len);
    jclass type = text != NULL ? (*env)->FindClass(env, "java/text/BreakIterator") : NULL;
    jmethodID create = type != NULL
        ? (*env)->GetStaticMethodID(env, type, "getCharacterInstance", "()Ljava/text/BreakIterator;") : NULL;
    jobject breaks = create != NULL ? (*env)->CallStaticObjectMethod(env, type, create) : NULL;
    if (breaks == NULL || (*env)->ExceptionCheck(env)) return 0;
    jmethodID set = (*env)->GetMethodID(env, type, "setText", "(Ljava/lang/String;)V");
    jmethodID next = (*env)->GetMethodID(env, type, "next", "()I");
    if (set == NULL || next == NULL) return 0;
    (*env)->CallVoidMethod(env, breaks, set, text);
    jsize start = 0;
    int count = 0;
    for (jint at = 0; at >= 0 && at < len && !(*env)->ExceptionCheck(env);) {
        if (at <= *from) { start = at; count = 0; }
        count += 1;
        at = (*env)->CallIntMethod(env, breaks, next);
    }
    *from = start;
    return count;
}

/// Queues whatever changed in the EditText since the last call. `finish` also commits text the
/// keyboard is still composing.
static void collect_edits(JNIEnv *env, bool finish) {
    static jchar now[SESSION_MAX];
    jobject text = call_object(env, g_editor, "getText", "()Landroid/text/Editable;");
    jstring string = (jstring)call_object(env, text, "toString", "()Ljava/lang/String;");
    if (string == NULL || (*env)->ExceptionCheck(env)) return;
    jsize len = (*env)->GetStringLength(env, string);
    if (len > SESSION_MAX) len = SESSION_MAX;
    (*env)->GetStringRegion(env, string, 0, len, now);

    jsize committed = len;
    if (!finish) {
        jclass type = (*env)->FindClass(env, "android/view/inputmethod/BaseInputConnection");
        jmethodID start = type != NULL
            ? (*env)->GetStaticMethodID(env, type, "getComposingSpanStart", "(Landroid/text/Spannable;)I") : NULL;
        jint composing = start != NULL ? (*env)->CallStaticIntMethod(env, type, start, text) : -1;
        if ((*env)->ExceptionCheck(env)) return;
        if (composing >= 0 && composing < len) committed = composing;
    }

    jsize same = 0;
    while (same < committed && same < g_sent_len && now[same] == g_sent[same]) same += 1;
    int deleted = same < g_sent_len ? characters_from(env, g_sent, g_sent_len, &same) : 0;
    if ((*env)->ExceptionCheck(env)) return;
    bool composed = g_preedit_len > 0;
    jsize preedit = len - committed;
    bool same_preedit = preedit == g_preedit_len &&
        memcmp(now + committed, g_preedit, (size_t)preedit * sizeof(jchar)) == 0;
    if (deleted == 0 && same == committed && same_preedit) return;

    if (composed && (deleted > 0 || same == committed) && preedit == 0) {
        push_edit(BLOOD_ANDROID_EV_PREEDIT, 0u, 0, now, 0);
    }
    for (int i = 0; i < deleted; i += 1) push_edit(BLOOD_ANDROID_EV_KEY, 0u, UI_KEY_BACKSPACE, NULL, 0);
    // The field is multi-line only so that Return arrives as a newline instead of an unseen callback.
    for (jsize at = same; at < committed;) {
        jsize end = at;
        while (end < committed && now[end] != '\n') end += 1;
        if (end > at) push_edit(BLOOD_ANDROID_EV_COMMIT, composed ? UI_COMMIT_COMPOSED : 0u, 0, now + at, end - at);
        if (end < committed) push_edit(BLOOD_ANDROID_EV_KEY, 0u, UI_KEY_ENTER, NULL, 0);
        at = end + 1;
    }
    if (preedit > 0) push_edit(BLOOD_ANDROID_EV_PREEDIT, 0u, 0, now + committed, preedit);

    memcpy(g_sent, now, (size_t)committed * sizeof(jchar));
    g_sent_len = committed;
    memcpy(g_preedit, now + committed, (size_t)preedit * sizeof(jchar));
    g_preedit_len = preedit;
}

static void clear_session(JNIEnv *env) {
    g_sent_len = 0;
    g_preedit_len = 0;
    if (g_editor == NULL || (*env)->ExceptionCheck(env)) return;
    jmethodID set = (*env)->GetMethodID(
        env, (*env)->GetObjectClass(env, g_editor), "setText", "(Ljava/lang/CharSequence;)V");
    jstring empty = set != NULL ? (*env)->NewStringUTF(env, "") : NULL;
    if (empty != NULL) (*env)->CallVoidMethod(env, g_editor, set, empty);
}

/// Runs `step` with a JNI frame, dropping any exception it leaves behind.
static void with_session(void (*step)(JNIEnv *env)) {
    JNIEnv *env = g_activity != NULL ? g_activity->env : NULL;
    if (env == NULL || (*env)->ExceptionCheck(env)) return;
    if ((*env)->PushLocalFrame(env, 32) == JNI_OK) {
        step(env);
        if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
        (void)(*env)->PopLocalFrame(env, NULL);
    } else {
        (*env)->ExceptionClear(env);
    }
}

static void step_collect(JNIEnv *env) {
    if (g_editor != NULL) collect_edits(env, false);
}

/// Ends the current run of typing, before a tap or Return can move the caret or change the text.
static void step_finish(JNIEnv *env) {
    if (g_editor == NULL) return;
    collect_edits(env, true);
    if (g_sent_len > 0 || g_preedit_len > 0) clear_session(env);
}

static void redraw_if_insets_changed(ANativeActivity *activity);
static void hide_if_released(void);
static void step_show(JNIEnv *env);

static void poll_frame(long frame_time_ns, void *data) {
    (void)frame_time_ns;
    (void)data;
    g_poll_posted = false;
    if (g_activity == NULL || g_window == NULL || (!g_editing && !g_hide_pending && g_poll_linger-- <= 0)) return;
    if (g_editing) with_session(step_collect);
    if (g_editing && g_show_retries > 0) {
        g_show_retries -= 1;
        with_session(step_show);
    }
    hide_if_released();
    flush_events();
    if (g_activity != NULL) redraw_if_insets_changed(g_activity);
    if (g_poll_posted) return;
    g_poll_posted = true;
    AChoreographer_postFrameCallback(AChoreographer_getInstance(), poll_frame, NULL);
}

static void start_polling(void) {
    g_poll_linger = 60;
    if (g_poll_posted) return;
    g_poll_posted = true;
    AChoreographer_postFrameCallback(AChoreographer_getInstance(), poll_frame, NULL);
}

static void call_int(JNIEnv *env, jobject target, const char *name, jint value) {
    if (target == NULL || (*env)->ExceptionCheck(env)) return;
    jmethodID method = (*env)->GetMethodID(env, (*env)->GetObjectClass(env, target), name, "(I)V");
    if (method != NULL) (*env)->CallVoidMethod(env, target, method, value);
}

static void create_editor(JNIEnv *env) {
    jclass type = (*env)->FindClass(env, "android/widget/EditText");
    jmethodID create = type != NULL ? (*env)->GetMethodID(env, type, "<init>", "(Landroid/content/Context;)V") : NULL;
    jobject view = create != NULL ? (*env)->NewObject(env, type, create, g_activity->clazz) : NULL;
    // TYPE_CLASS_TEXT, and flags CAP_SENTENCES, MULTI_LINE, NO_SUGGESTIONS.
    call_int(env, view, "setInputType", 0x1 | 0x4000 | 0x20000 | 0x80000);
    // IME_FLAG_NO_FULLSCREEN, NO_EXTRACT_UI, NO_ENTER_ACTION: the keyboard never covers the app.
    call_int(env, view, "setImeOptions", 0x2000000 | 0x10000000 | 0x40000000);
    call_int(env, view, "setImportantForAccessibility", 2); // Blood exposes the real field.
    if (view == NULL || (*env)->ExceptionCheck(env)) return;
    jclass params_type = (*env)->FindClass(env, "android/view/ViewGroup$LayoutParams");
    jmethodID params_create = params_type != NULL ? (*env)->GetMethodID(env, params_type, "<init>", "(II)V") : NULL;
    jobject params = params_create != NULL ? (*env)->NewObject(env, params_type, params_create, 1, 1) : NULL;
    jmethodID add = params != NULL
        ? (*env)->GetMethodID(env, (*env)->GetObjectClass(env, g_activity->clazz), "addContentView",
              "(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V") : NULL;
    if (add == NULL) return;
    (*env)->CallVoidMethod(env, g_activity->clazz, add, view, params);
    if (!(*env)->ExceptionCheck(env)) g_editor = (*env)->NewGlobalRef(env, view);
}

static jobject input_method_manager(JNIEnv *env) {
    if ((*env)->ExceptionCheck(env)) return NULL;
    jmethodID get = (*env)->GetMethodID(env, (*env)->GetObjectClass(env, g_activity->clazz),
        "getSystemService", "(Ljava/lang/String;)Ljava/lang/Object;");
    jstring name = get != NULL ? (*env)->NewStringUTF(env, "input_method") : NULL;
    return name != NULL ? (*env)->CallObjectMethod(env, g_activity->clazz, get, name) : NULL;
}

static void step_show(JNIEnv *env) {
    if (g_editor == NULL) create_editor(env);
    jobject manager = g_editor != NULL ? input_method_manager(env) : NULL;
    if (manager == NULL || (*env)->ExceptionCheck(env)) return;
    jmethodID focus = (*env)->GetMethodID(env, (*env)->GetObjectClass(env, g_editor), "requestFocus", "()Z");
    if (focus != NULL) (void)(*env)->CallBooleanMethod(env, g_editor, focus);
    if ((*env)->ExceptionCheck(env)) return;
    jmethodID show = (*env)->GetMethodID(
        env, (*env)->GetObjectClass(env, manager), "showSoftInput", "(Landroid/view/View;I)Z");
    if (show != NULL && (*env)->CallBooleanMethod(env, manager, show, g_editor, 0)) g_show_retries = 0;
}

static void step_hide(JNIEnv *env) {
    if (g_editor == NULL) return;
    clear_session(env);
    jobject token = call_object(env, g_editor, "getWindowToken", "()Landroid/os/IBinder;");
    jobject manager = token != NULL ? input_method_manager(env) : NULL;
    if (manager == NULL || (*env)->ExceptionCheck(env)) return;
    jmethodID hide = (*env)->GetMethodID(
        env, (*env)->GetObjectClass(env, manager), "hideSoftInputFromWindow", "(Landroid/os/IBinder;I)Z");
    if (hide != NULL) (void)(*env)->CallBooleanMethod(env, manager, hide, token, 0);
}

void venule_show_keyboard(ANativeActivity *activity, uint32_t flags) {
    (void)flags;
    if (activity != g_activity) return;
    g_hide_pending = false;
    g_show_retries = 60;
    with_session(step_show);
}

/// Closing the keyboard relayouts the screen, which cancels a press in progress. Wait for the finger
/// to lift, so tapping a button while typing still activates it.
static void hide_if_released(void) {
    if (!g_hide_pending || g_pointer_down) return;
    g_hide_pending = false;
    with_session(step_hide);
}

void venule_hide_keyboard(ANativeActivity *activity, uint32_t flags) {
    (void)flags;
    if (activity != g_activity) return;
    g_show_retries = 0;
    g_hide_pending = true;
    hide_if_released();
    start_polling();
}

static void release_editor(ANativeActivity *activity) {
    clear_events();
    g_sent_len = 0;
    g_preedit_len = 0;
    g_pointer_down = false;
    g_hide_pending = false;
    g_show_retries = 0;
    g_finger = -1;
    if (g_editor != NULL) (*activity->env)->DeleteGlobalRef(activity->env, g_editor);
    g_editor = NULL;
}

// ---- Fingers ------------------------------------------------------------------------------------
//
// examples/host/touch.blood decides what fingers mean, so they are reported as they are. A finger moves
// more often than the screen draws; only its last place in each frame is sent.

static float g_down_x, g_down_y;
static bool g_move_posted;

static void send_move(long frame_time_ns, void *data) {
    (void)frame_time_ns;
    (void)data;
    g_move_posted = false;
    flush_events();
}

static void queue_touch(uint32_t phase, const AInputEvent *event, size_t pointer) {
    AppEvent next = {
        .kind = EV_TOUCH, .mods = phase, .t_ns = (uint64_t)AMotionEvent_getEventTime(event),
        .a = fixed16_exact(AMotionEvent_getX(event, pointer)), .b = fixed16_exact(AMotionEvent_getY(event, pointer)),
    };
    AppEvent *last = g_events_len > 0u ? &g_events[g_events_len - 1u] : NULL;
    if (phase == TOUCH_MOVE && last != NULL && last->kind == EV_TOUCH && last->mods == TOUCH_MOVE) *last = next;
    else queue_event(next);
    if (phase != TOUCH_MOVE) {
        flush_events();
    } else if (!g_move_posted) {
        g_move_posted = true;
        AChoreographer_postFrameCallback(AChoreographer_getInstance(), send_move, NULL);
    }
}

/// Takes a touch, leaving a mouse and hovering to the pinned host.
static bool touch(const AInputEvent *event) {
    if ((AInputEvent_getSource(event) & AINPUT_SOURCE_TOUCHSCREEN) != AINPUT_SOURCE_TOUCHSCREEN || g_handle == 0u) return false;
    int32_t action = AMotionEvent_getAction(event);
    size_t at = (size_t)((action & AMOTION_EVENT_ACTION_POINTER_INDEX_MASK) >> AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT);
    switch (action & AMOTION_EVENT_ACTION_MASK) {
        case AMOTION_EVENT_ACTION_DOWN:
            g_finger = AMotionEvent_getPointerId(event, 0u);
            g_down_x = AMotionEvent_getX(event, 0u);
            g_down_y = AMotionEvent_getY(event, 0u);
            g_pointer_down = true;
            if (g_editing) with_session(step_finish);
            queue_touch(TOUCH_DOWN, event, 0u);
            return true;
        case AMOTION_EVENT_ACTION_MOVE:
            for (size_t i = 0u; i < AMotionEvent_getPointerCount(event); i += 1u) {
                if (AMotionEvent_getPointerId(event, i) == g_finger) queue_touch(TOUCH_MOVE, event, i);
            }
            return true;
        case AMOTION_EVENT_ACTION_UP:
        case AMOTION_EVENT_ACTION_POINTER_UP:
            if (AMotionEvent_getPointerId(event, at) != g_finger) return true;
            g_finger = -1;
            g_pointer_down = false;
            queue_touch((AMotionEvent_getFlags(event) & TOUCH_WAS_CANCELED) != 0 ? TOUCH_CANCEL : TOUCH_UP, event, at);
            // Android can close the keyboard without telling anyone. A tap while a field is active brings it back.
            if (g_editing && !g_hide_pending &&
                hypotf(AMotionEvent_getX(event, at) - g_down_x, AMotionEvent_getY(event, at) - g_down_y) < 8.0f * g_scale) {
                with_session(step_show);
            }
            return true;
        case AMOTION_EVENT_ACTION_CANCEL:
            if (g_finger < 0) return true;
            g_finger = -1;
            g_pointer_down = false;
            queue_touch(TOUCH_CANCEL, event, 0u);
            return true;
        case AMOTION_EVENT_ACTION_POINTER_DOWN: return true;
        default: return false;
    }
}

// ---- Light and dark -----------------------------------------------------------------------------

static AppEvent appearance_event(void) {
    JNIEnv *env = g_activity->env;
    jint percent = jni_int(env, g_activity->clazz, "appearance", "()I");
    if (phone_jni_clear_exception(env) || percent == 0) percent = 100;
    return (AppEvent){ .kind = EV_APPEARANCE, .a = percent < 0, .b = percent < 0 ? -percent : percent };
}

static void on_configuration_changed(ANativeActivity *activity) {
    g_host.onConfigurationChanged(activity);
    if (activity != g_activity || g_handle == 0u) return;
    queue_event(appearance_event());
    flush_events();
}

static void set_light(bool light) {
    if (light == g_light || g_activity == NULL) return;
    g_light = light;
    jni_void(g_activity->env, g_activity->clazz, "setLight", "(Z)V", (jint)light);
    (void)phone_jni_clear_exception(g_activity->env);
}

// ---- Blood events -------------------------------------------------------------------------------

/// The same events the iOS host counts as input (see venuleBenchIsInputEvent).
static bool is_input(uint32_t kind) {
    return kind == BLOOD_ANDROID_EV_DOWN || kind == BLOOD_ANDROID_EV_UP || kind == BLOOD_ANDROID_EV_SCROLL ||
           kind == BLOOD_ANDROID_EV_KEY || kind == BLOOD_ANDROID_EV_COMMIT || kind == BLOOD_ANDROID_EV_PREEDIT ||
           kind == BLOOD_ANDROID_EV_A11Y_ACTION || kind == EV_TOUCH;
}

/// Sends the queued events. Returns the last request bits; stops at the first trap so the host sees it.
static uint32_t send_events(uint64_t handle, uint64_t now_ns, bool reduce_motion) {
    AppEvent *events = g_events;
    size_t count = g_events_len;
    g_events = NULL;
    g_events_len = g_events_cap = 0u;
    uint32_t requests = 0u;
    bool trapped = false;
    for (size_t i = 0u; i < count; i += 1u) {
        AppEvent *e = &events[i];
        if (!trapped) {
            if (is_input(e->kind)) venule_bench_android_record_input(&g_trace);
            if (g_trace.enabled) g_frame_start_us = venule_bench_android_now_us();
            requests = blood_android_event(handle, e->kind, e->mods, e->a, e->b,
                e->t_ns != 0u ? e->t_ns : now_ns, reduce_motion, e->text, e->len);
            trapped = blood_last_trap_code() != 0;
        }
        free(e->text);
    }
    free(events);
    return requests;
}

uint32_t venule_android_event(
    uint64_t handle, uint32_t kind, uint32_t mods, int32_t a, int32_t b, uint64_t now_ns,
    bool reduce_motion, const uint8_t *text, size_t text_len) {
    g_handle = handle;
    if (handle != 0u && (g_insets_handle != handle || kind == BLOOD_ANDROID_EV_RESIZE)) {
        (void)blood_android_set_insets(
            handle, fixed16(g_insets_px.left), fixed16(g_insets_px.top),
            fixed16(g_insets_px.right), fixed16(g_insets_px.bottom));
        if (g_insets_handle != handle) { // The app has just started.
            AppEvent look = appearance_event();
            (void)blood_android_event(handle, look.kind, 0u, look.a, look.b, now_ns, reduce_motion, NULL, 0u);
        }
        g_insets_handle = handle;
    }
    if (g_editing && (kind == BLOOD_ANDROID_EV_DOWN || kind == BLOOD_ANDROID_EV_KEY)) with_session(step_finish);
    if (kind == BLOOD_ANDROID_EV_DOWN) g_pointer_down = true;
    if (kind == BLOOD_ANDROID_EV_UP || kind == BLOOD_ANDROID_EV_BLUR) g_pointer_down = false;

    uint32_t requests = 0u;
    bool sent = false;
    if (g_events_len > 0u) {
        requests = send_events(handle, now_ns, reduce_motion);
        sent = blood_last_trap_code() != 0 || (g_flushing && kind == BLOOD_ANDROID_EV_RESIZE);
    }
    if (!sent) {
        if (g_back_key) {
            // Act when the key is released. The press only has to be swallowed.
            g_back_key = false;
            kind = kind == BLOOD_ANDROID_EV_KEY_UP ? EV_BACK : BLOOD_ANDROID_EV_KEY_UP;
        } else if (kind == BLOOD_ANDROID_EV_KEY && g_typed_len > 0u) {
            kind = BLOOD_ANDROID_EV_COMMIT;
            mods = 0u;
            a = (int32_t)g_typed_len;
            b = (int32_t)g_typed_char;
            text = g_typed;
            text_len = g_typed_len;
            g_typed_len = 0u;
        }
        if (is_input(kind)) venule_bench_android_record_input(&g_trace);
        if (g_trace.enabled) g_frame_start_us = venule_bench_android_now_us();
        requests = blood_android_event(handle, kind, mods, a, b, now_ns, reduce_motion, text, text_len);
    }
    g_editing = (requests & BLOOD_ANDROID_REQ_WANTS_KEYBOARD) != 0u;
    g_handles_back = (requests & REQ_HANDLES_BACK) != 0u;
    set_light((requests & REQ_LIGHT) != 0u);
    if (g_editing) start_polling();
    return requests;
}

// ---- Renderer -----------------------------------------------------------------------------------

static void set_scale(float scale) {
    if (isfinite(scale) && scale > 0.0f) g_scale = scale;
}

static BloodAndroidRenderer *renderer_create(ANativeWindow *window, uint32_t w, uint32_t h, float scale) {
    set_scale(scale);
    return g_ops.create(window, w, h, scale);
}

static void renderer_resize(BloodAndroidRenderer *r, uint32_t w, uint32_t h, float scale) {
    set_scale(scale);
    // Forwarding queued events borrows the host's resize path; the surface itself is unchanged.
    if (!g_flushing) g_ops.resize(r, w, h, scale);
}

static float renderer_measure_text(
    BloodAndroidRenderer *r, const uint8_t *text, uint64_t len, float pt, uint32_t weight,
    const uint8_t *family, uint64_t family_len) {
    return g_ops.measure_text(r, text, len, pt * g_scale, weight, family, family_len) / g_scale;
}

static uint64_t renderer_present(
    BloodAndroidRenderer *r, const QuadInst *q, uint32_t nq, const TriInst *tri, uint32_t nt,
    const IconRun *icons, uint32_t ni, const TextRun *runs, uint32_t nr, const uint8_t *bytes,
    uint64_t nb, const StrokeInst *lines, uint32_t nl, const ImageInst *images, uint32_t nm,
    const ClipRect *clips, uint32_t nc, bool offscreen) {
    // The app stays clear of the system bars, but its page color belongs behind them too.
    float width = (float)ANativeWindow_getWidth(g_window) / g_scale, height = (float)ANativeWindow_getHeight(g_window) / g_scale;
    float top = (float)g_insets_px.top / g_scale, bottom = height - (float)g_insets_px.bottom / g_scale;
    for (uint32_t i = 0u; i < nq && i < 4u; i += 1u) {
        QuadInst *page = (QuadInst *)&q[i]; // Blood fills this list again before it is next used.
        if (page->fill[3] >= 1.0f && page->rect[0] < 1.0f && page->rect[2] > width - 1.0f &&
            fabsf(page->rect[1] - top) < 1.0f && fabsf(page->rect[1] + page->rect[3] - bottom) < 1.0f) {
            page->rect[1] = 0.0f;
            page->rect[3] = height;
            if (page->clip[2] > 0.0f) { // All zeros means it isn't clipped.
                page->clip[1] = 0.0f;
                page->clip[3] = height;
            }
        }
    }
    uint64_t us = g_ops.present(
        r, q, nq, tri, nt, icons, ni, runs, nr, bytes, nb, lines, nl, images, nm, clips, nc, offscreen);
    // 0 means the frame was dropped or offscreen, so nothing reached the display.
    if (us != 0u) venule_bench_android_record_frame(&g_trace, g_frame_start_us, venule_bench_android_now_us());
    return us;
}

// ---- Benchmark trace ----------------------------------------------------------------------------

/// Process start on CLOCK_MONOTONIC, from /proc/self/stat field 22 (clock ticks since boot).
static uint64_t process_start_us(void) {
    char stat[1024];
    FILE *file = fopen("/proc/self/stat", "r");
    if (file == NULL) return 0u;
    size_t length = fread(stat, 1u, sizeof(stat) - 1u, file);
    fclose(file);
    stat[length] = '\0';
    const char *cursor = strrchr(stat, ')'); // The process name may itself contain spaces.
    for (int field = 2; cursor != NULL && field < 22; field += 1) {
        cursor = strchr(cursor + 1, ' ');
    }
    long ticks_per_second = sysconf(_SC_CLK_TCK);
    struct timespec boot, mono;
    if (cursor == NULL || ticks_per_second <= 0 ||
        clock_gettime(CLOCK_BOOTTIME, &boot) != 0 || clock_gettime(CLOCK_MONOTONIC, &mono) != 0) return 0u;
    uint64_t start_us = strtoull(cursor + 1, NULL, 10) * 1000000u / (uint64_t)ticks_per_second;
    uint64_t boot_us = (uint64_t)boot.tv_sec * 1000000u + (uint64_t)boot.tv_nsec / 1000u;
    uint64_t mono_us = (uint64_t)mono.tv_sec * 1000000u + (uint64_t)mono.tv_nsec / 1000u;
    uint64_t age_us = boot_us > start_us ? boot_us - start_us : 0u;
    return age_us < mono_us ? mono_us - age_us : 0u;
}

static bool is_emulator(void) {
    char value[PROP_VALUE_MAX] = "";
    if (__system_property_get("ro.boot.qemu", value) > 0 && strcmp(value, "1") == 0) return true;
    if (__system_property_get("ro.kernel.qemu", value) > 0 && strcmp(value, "1") == 0) return true;
    return __system_property_get("ro.build.characteristics", value) > 0 && strstr(value, "emulator") != NULL;
}

static uint64_t frame_budget_us(ANativeActivity *activity) {
    JNIEnv *env = activity->env;
    if ((*env)->ExceptionCheck(env) || (*env)->PushLocalFrame(env, 8) != JNI_OK) {
        (*env)->ExceptionClear(env);
        return 0u;
    }
    jobject manager = call_object(env, activity->clazz, "getWindowManager", "()Landroid/view/WindowManager;");
    jobject display = call_object(env, manager, "getDefaultDisplay", "()Landroid/view/Display;");
    jmethodID rate = display != NULL
        ? (*env)->GetMethodID(env, (*env)->GetObjectClass(env, display), "getRefreshRate", "()F") : NULL;
    float hz = rate != NULL ? (*env)->CallFloatMethod(env, display, rate) : 0.0f;
    (*env)->ExceptionClear(env);
    (void)(*env)->PopLocalFrame(env, NULL);
    return isfinite(hz) && hz >= 1.0f ? (uint64_t)llroundf(1000000.0f / hz) : 0u;
}

/// Android apps do not inherit a shell environment, so a debug property opts in instead:
///   adb shell setprop debug.venule.bench 1
static void start_trace(ANativeActivity *activity) {
    if (g_trace.launched) return; // Activity recreation continues the process's one session.
    char value[PROP_VALUE_MAX] = "";
    if (__system_property_get(VENULE_BENCH_PROPERTY, value) > 0 && strcmp(value, "1") == 0) {
        (void)setenv("VENULE_BENCH_TRACE", "1", 0);
    }
    venule_bench_android_init(&g_trace);
    if (!g_trace.enabled) return;
    uint64_t started_us = process_start_us();
    if (started_us != 0u) g_trace.launch_at_us = started_us;

    char model[PROP_VALUE_MAX] = "";
    char release[PROP_VALUE_MAX] = "";
    char app[128] = "";
    (void)__system_property_get("ro.product.model", model);
    (void)__system_property_get("ro.build.version.release", release);
    FILE *cmdline = fopen("/proc/self/cmdline", "r");
    if (cmdline != NULL) {
        (void)fread(app, 1u, sizeof(app) - 1u, cmdline);
        fclose(cmdline);
    }
    venule_bench_android_emit_launch(&g_trace, is_emulator(), model, release, app, frame_budget_us(activity));
}

// ---- Saved state --------------------------------------------------------------------------------
//
// Android only restores an activity's state if the system ended it. A file also covers the user
// swiping the app away, so an app's `save` means the same on both platforms.

static bool state_path(ANativeActivity *activity, const char *suffix, char *out, size_t size) {
    if (activity->internalDataPath == NULL) return false;
    int length = snprintf(out, size, "%s/venule-state%s", activity->internalDataPath, suffix);
    return length > 0 && (size_t)length < size;
}

static void write_state(ANativeActivity *activity) {
    char path[512], partial[512];
    if (g_handle == 0u || !state_path(activity, "", path, sizeof(path)) ||
        !state_path(activity, ".partial", partial, sizeof(partial))) return;
    size_t size = (size_t)blood_android_snapshot(g_handle, NULL, 0u);
    if (size == 0u) { (void)unlink(path); return; }
    uint8_t *bytes = malloc(size);
    FILE *file = bytes != NULL ? fopen(partial, "wb") : NULL;
    if (file != NULL) {
        bool ok = blood_android_snapshot(g_handle, bytes, size) == size && fwrite(bytes, 1u, size, file) == size;
        ok = fclose(file) == 0 && ok;
        if (ok) (void)rename(partial, path); else (void)unlink(partial);
    }
    free(bytes);
}

/// Returns the saved bytes, or NULL. The caller frees them.
static void *read_state(ANativeActivity *activity, size_t *size) {
    char path[512];
    FILE *file = state_path(activity, "", path, sizeof(path)) ? fopen(path, "rb") : NULL;
    if (file == NULL) return NULL;
    void *bytes = NULL;
    if (fseek(file, 0, SEEK_END) == 0) {
        long length = ftell(file);
        rewind(file);
        bytes = length > 0 ? malloc((size_t)length) : NULL;
        if (bytes != NULL && fread(bytes, 1u, (size_t)length, file) != (size_t)length) { free(bytes); bytes = NULL; }
        *size = bytes != NULL ? (size_t)length : 0u;
    }
    fclose(file);
    return bytes;
}

// ---- Activity callbacks -------------------------------------------------------------------------

static void on_resume(ANativeActivity *activity) {
    venule_bench_android_record_resume(&g_trace);
    g_host.onResume(activity);
    if (g_handle != 0u) queue_event((AppEvent){ .kind = EV_FOREGROUND });
    flush_events();
}

static void on_pause(ANativeActivity *activity) {
    if (activity == g_activity && g_handle != 0u) {
        queue_event((AppEvent){ .kind = EV_BACKGROUND });
        flush_events();
        write_state(activity);
    }
    g_host.onPause(activity);
    venule_bench_android_record_suspend(&g_trace);
}

static void on_window_created(ANativeActivity *activity, ANativeWindow *window) {
    if (activity == g_activity) g_window = window;
    (void)refresh_insets(activity);
    g_host.onNativeWindowCreated(activity, window);
}

static void on_window_resized(ANativeActivity *activity, ANativeWindow *window) {
    (void)refresh_insets(activity);
    g_host.onNativeWindowResized(activity, window);
}

static void on_window_redraw_needed(ANativeActivity *activity, ANativeWindow *window) {
    (void)refresh_insets(activity);
    g_host.onNativeWindowRedrawNeeded(activity, window);
}

static void on_window_destroyed(ANativeActivity *activity, ANativeWindow *window) {
    if (activity == g_activity) g_window = NULL;
    g_host.onNativeWindowDestroyed(activity, window);
}

/// Insets can change without a resize, for example when the navigation mode switches.
static void redraw_if_insets_changed(ANativeActivity *activity) {
    if (refresh_insets(activity) && g_window != NULL) g_host.onNativeWindowRedrawNeeded(activity, g_window);
}

static void on_content_rect_changed(ANativeActivity *activity, const ARect *rect) {
    g_host.onContentRectChanged(activity, rect);
    redraw_if_insets_changed(activity);
}

static void on_window_focus_changed(ANativeActivity *activity, int focused) {
    g_host.onWindowFocusChanged(activity, focused);
    redraw_if_insets_changed(activity);
}

static void on_destroy(ANativeActivity *activity) {
    if (activity == g_activity) {
        phone_close(g_handle);
        release_editor(activity);
        g_activity = NULL;
        g_window = NULL;
    }
    g_host.onDestroy(activity);
}

void blood_android_native_activity_on_create(ANativeActivity *activity, void *saved_state, size_t saved_state_size) {
    if (activity == NULL || activity->callbacks == NULL) return;
    start_trace(activity);

    g_ops = *blood_android_vulkan_renderer_ops();
    BloodAndroidRendererOps ops = g_ops;
    ops.create = renderer_create;
    ops.resize = renderer_resize;
    ops.measure_text = renderer_measure_text;
    ops.present = renderer_present;
    blood_android_set_renderer_ops(&ops);

    void *stored = saved_state == NULL ? read_state(activity, &saved_state_size) : NULL;
    venule_ui_android_on_create(activity, stored != NULL ? stored : saved_state, saved_state_size);
    free(stored);
    if (activity->instance == NULL) return; // The host logged why it could not start.

    if (g_activity != NULL) release_editor(activity); // The previous activity is still being torn down.
    g_activity = activity;
    g_window = NULL;
    g_insets_px = (Edges){ 0 };
    g_insets_handle = 0u;
    g_handle = 0u;
    g_handles_back = false;
    g_light = false;
    g_editing = false;
    g_typed_len = 0u;
    phone_on_replies(activity, on_replies);
    phone_java_attach(activity, (PhoneScreen){ .press = press_element, .scroll = scroll_screen, .back = go_back });
    g_host = *activity->callbacks;
    activity->callbacks->onResume = on_resume;
    activity->callbacks->onPause = on_pause;
    activity->callbacks->onDestroy = on_destroy;
    activity->callbacks->onNativeWindowCreated = on_window_created;
    activity->callbacks->onNativeWindowResized = on_window_resized;
    activity->callbacks->onNativeWindowRedrawNeeded = on_window_redraw_needed;
    activity->callbacks->onNativeWindowDestroyed = on_window_destroyed;
    activity->callbacks->onConfigurationChanged = on_configuration_changed;
    activity->callbacks->onContentRectChanged = on_content_rect_changed;
    activity->callbacks->onWindowFocusChanged = on_window_focus_changed;
}
