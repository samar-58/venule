// Venule's layer over the pinned `ui.android` NativeActivity host. The host sources stay
// byte-identical to the locked package; this file wraps them at their C seams to add:
//   - system bar and display cutout insets, delivered to Blood before each layout,
//   - text input: the field being typed in is an EditText over the one Blood drew. See
//     services/Typing.java. Touches on it, and keys while it is open, are left to Android's views,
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

#include <errno.h>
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
#include "shapes.h"
#include "vulkan_android.h"

#define VENULE_BENCH_PROPERTY "debug.venule.bench"

// Venule's own events and request bit, numbered as in framework/core/app.blood.
enum { EV_REPLY = 100, EV_BACK, EV_FOREGROUND, EV_BACKGROUND, EV_TOUCH, EV_APPEARANCE, EV_EDIT, EV_CLOCK, EV_ASSIST };
#define ASK_ELEMENTS 0u // See framework/core/accessible.blood.
enum { TOUCH_DOWN, TOUCH_MOVE, TOUCH_UP, TOUCH_CANCEL, TOUCH_SECOND = 512, TOUCH_BACK = 1024 };
#define REPLY_MORE_FOLLOW 1u // In the mods of EV_REPLY.
#define EV_NEW_WINDOW 110u
#define STEP_HIDDEN 0x40000000u // In the mods of any event: hear it, but draw nothing.
#define TOUCH_WAS_CANCELED 0x20 // MotionEvent.FLAG_CANCELED, which the NDK leaves out.
#define REQ_CHANGED 4u // Something may have changed since the app was last saved.
#define REQ_HANDLES_BACK 0x40000000u
#define REQ_LIGHT 0x80000000u
#define REQ_OURS 0xE0000000u // Those two, and one that only iOS looks at.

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
static uint64_t g_clock_handle;
static int64_t g_clock_offset_ms;
static uint64_t g_frame_start_us;
static uint64_t g_handle;    // The running app, once it has handled an event.
static bool g_stopped;       // Its activity can't be seen.
static bool g_adrift;        // It runs without an activity, or its new activity has no window yet.
static uint32_t g_left_open; // How many activities still have to be destroyed that the running app has outlived.
static bool g_handles_back;
static bool g_failed;        // The app trapped. It is about to be opened again, in a new activity.
static bool g_from_saved;    // It was opened with saved data, and hasn't been drawn since.
static bool g_light; // The app is drawn in light mode.
static bool g_reduce_motion; // "Remove animations" is on. The pinned host doesn't look.
static uint8_t *g_elements;  // The app's last answer to ASK_ELEMENTS.
static size_t g_elements_len;
static const AInputEvent *g_dispatching; // The key event that passed the keyboard and reached the app.
static bool g_back_key;      // That event is a Back press the app wants.
static bool g_editing;       // Blood has a focused text field.
static Edges g_typing_area;  // Where the EditText is, in pixels. Empty without one.
static bool g_view_gesture;  // The fingers now down went to the EditText.
static struct { int32_t finger; float x, y; uint64_t t_ns; } g_view_touch; // How that gesture started.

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

// ---- What goes where ----------------------------------------------------------------------------

static bool touch(const AInputEvent *event);

/// Whether an event is for the EditText. Only the first touch of a gesture decides.
static bool is_for_views(const AInputEvent *event) {
    if (AInputEvent_getType(event) == AINPUT_EVENT_TYPE_KEY) {
        int32_t code = AKeyEvent_getKeyCode(event);
        return g_editing && code != AKEYCODE_BACK && code != AKEYCODE_TAB && code != AKEYCODE_ESCAPE;
    }
    int32_t action = AMotionEvent_getAction(event) & AMOTION_EVENT_ACTION_MASK;
    if (action == AMOTION_EVENT_ACTION_DOWN) {
        float x = AMotionEvent_getX(event, 0u), y = AMotionEvent_getY(event, 0u);
        g_view_gesture = x >= (float)g_typing_area.left && x < (float)g_typing_area.right &&
            y >= (float)g_typing_area.top && y < (float)g_typing_area.bottom;
        g_view_touch.finger = AMotionEvent_getPointerId(event, 0u);
        g_view_touch.x = x;
        g_view_touch.y = y;
        g_view_touch.t_ns = (uint64_t)AMotionEvent_getEventTime(event);
    }
    return g_view_gesture;
}

int32_t venule_pre_dispatch(AInputQueue *queue, AInputEvent *event) {
    bool moves = AInputEvent_getType(event) == AINPUT_EVENT_TYPE_MOTION;
    if (!moves || !is_for_views(event)) {
        if (moves && touch(event)) {
            AInputQueue_finishEvent(queue, event, 1);
            return 1; // The pinned host leaves the event alone.
        }
        int32_t consumed = AInputQueue_preDispatchEvent(queue, event); // The keyboard looks at keys first.
        g_dispatching = consumed == 0 ? event : NULL;
        g_back_key = false; // The pinned host has already looked, and may have met an event used before.
        if (consumed != 0 || moves || !is_for_views(event)) return consumed;
    }
    AInputQueue_finishEvent(queue, event, 0); // Unhandled events go on to the views.
    return 1;
}

/// The pinned host would send a Back press to the app as Escape. One the app wants is reported as Tab, so it is
/// dispatched with the host's usual lifecycle checks; `venule_android_event` then swaps the Tab for what it stands
/// for. Any other is reported as no key at all, which leaves it to Android.
int32_t venule_key_code(const AInputEvent *event) {
    int32_t code = AKeyEvent_getKeyCode(event);
    if (code != AKEYCODE_BACK || event != g_dispatching) return code; // The keyboard may take it first.
    g_dispatching = NULL; // Android uses the same event again for a later key.
    g_back_key = g_handles_back;
    return g_back_key ? AKEYCODE_TAB : AKEYCODE_UNKNOWN;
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

/// Whether the app has to do without drawing.
static bool is_hidden(void) { return g_handle != 0u && !g_failed && (g_adrift || g_stopped); }

static void hidden_step(const AppEvent *event);

/// Tells a hidden app what doesn't depend on a window. The rest waits for one.
static void flush_hidden(void) {
    AppEvent *events = g_events;
    size_t count = g_events_len;
    g_events = NULL;
    g_events_len = g_events_cap = 0u;
    for (size_t i = 0u; i < count; i += 1u) {
        if (is_hidden() && (events[i].kind == EV_REPLY || events[i].kind == EV_APPEARANCE)) {
            hidden_step(&events[i]);
            free(events[i].text);
        } else {
            queue_event(events[i]);
        }
    }
    free(events);
}

/// A redraw request makes the host dispatch a resize, which `venule_android_event` replaces with
/// the queued events. While the app is paused nothing is dispatched and they stay queued.
static void flush_events(void) {
    if (g_events_len == 0u) return;
    if (is_hidden()) { flush_hidden(); return; }
    if (g_activity == NULL || g_window == NULL) return;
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

// ---- Screen readers -----------------------------------------------------------------------------

/// Asks the app, which answers with `keep_elements` before `flush_events` returns. While it is paused, the last
/// answer has to do.
static jbyteArray native_elements(JNIEnv *env, jclass type) {
    (void)type;
    bool asked = false;
    for (size_t i = 0u; i < g_events_len; i += 1u) asked = asked || (g_events[i].kind == EV_ASSIST && g_events[i].mods == ASK_ELEMENTS);
    if (!asked) queue_event((AppEvent){ .kind = EV_ASSIST, .mods = ASK_ELEMENTS });
    flush_events();
    return jni_bytes(env, g_elements, g_elements_len);
}

static void native_assist(JNIEnv *env, jclass type, jint what, jlong element) {
    (void)env; (void)type;
    queue_event((AppEvent){ .kind = EV_ASSIST, .mods = (uint32_t)what, .a = (int32_t)element, .b = (int32_t)(element >> 32) });
    flush_events();
}

static void attach_screen_reader(ANativeActivity *activity) {
    static const JNINativeMethod k_methods[] = {
        { "elements", "()[B", (void *)native_elements },
        { "assist", "(IJ)V", (void *)native_assist },
    };
    JNIEnv *env = activity->env;
    jclass type = (*env)->GetObjectClass(env, activity->clazz);
    (void)(*env)->RegisterNatives(env, type, k_methods, sizeof(k_methods) / sizeof(*k_methods));
    (void)phone_jni_clear_exception(env);
    (*env)->DeleteLocalRef(env, type);
    g_elements_len = 0u;
}

static void read_reduced_motion(ANativeActivity *activity) {
    g_reduce_motion = jni_bool(activity->env, activity->clazz, "reducedMotion", "()Z");
    if (phone_jni_clear_exception(activity->env)) g_reduce_motion = false;
}

static bool go_back(void) {
    if (!g_handles_back) return false;
    queue_event((AppEvent){ .kind = EV_BACK });
    flush_events();
    return true;
}

/// Android has to know before the gesture starts.
static void set_handles_back(bool on) {
    if (on == g_handles_back || g_activity == NULL) return;
    g_handles_back = on;
    jni_void(g_activity->env, g_activity->clazz, "handlesBack", "(Z)V", (jint)on);
    (void)phone_jni_clear_exception(g_activity->env);
}

static void keep_elements(const uint8_t *bytes, size_t length) {
    uint8_t *copy = malloc(length + 1u);
    if (copy == NULL) return;
    memcpy(copy, bytes, length);
    free(g_elements);
    g_elements = copy;
    g_elements_len = length;
}

// Android has no UIKit system glass surface. Complete the capability as a
// no-op so app state does not wait for an unsupported host.
static void system_glass_noop(PhoneCall *call) { phone_reply(call, NULL, 0, NULL, 0); }
PHONE_SERVICE("system.glass", system_glass_noop)
static void system_glass_components_noop(PhoneCall *call) { system_glass_noop(call); } // Each service needs its own function.
PHONE_SERVICE("system.glass.components", system_glass_components_noop)

void venule_request(uint64_t handle, uint32_t request, const uint8_t *service, size_t service_length,
    const uint8_t *args, size_t args_length, const uint8_t *body, size_t body_length) {
    static const char k_elements[] = "accessible.elements";
    if (service_length == sizeof(k_elements) - 1u && memcmp(service, k_elements, service_length) == 0) {
        keep_elements(body, body_length);
        return;
    }
    phone_start(handle, request, service, service_length, args, args_length, body, body_length);
}

// ---- Typing -------------------------------------------------------------------------------------
//
// Blood asks services/Typing.java directly for the EditText. What is left here is closing the keyboard at
// the right moment, and handing over what is typed.

static bool g_pointer_down;
static int32_t g_finger = -1; // The touch being followed, or -1.
static int32_t g_second_finger = -1; // One more, for making pictures larger.
static bool g_hide_pending; // The keyboard should close once the finger lifts.
static bool g_edits_posted;

void venule_show_keyboard(ANativeActivity *activity, uint32_t flags) {
    (void)flags;
    if (activity == g_activity) g_hide_pending = false; // Typing.java opened it with the field.
}

/// Closing the keyboard relayouts the screen, which cancels a press in progress. Wait for the finger
/// to lift, so tapping a button while typing still activates it.
static void hide_if_released(void) {
    if (!g_hide_pending || g_pointer_down) return;
    g_hide_pending = false;
    phone_keyboard(g_activity, false);
}

void venule_hide_keyboard(ANativeActivity *activity, uint32_t flags) {
    (void)flags;
    if (activity != g_activity) return;
    g_hide_pending = true;
    hide_if_released();
}

static void send_edits(long frame_time_ns, void *data) {
    (void)frame_time_ns;
    (void)data;
    g_edits_posted = false;
    flush_events();
}

/// The EditText is in the middle of changing, so Blood hears of it just after, before the next frame.
static void queue_edit(AppEvent event) {
    queue_event(event);
    if (g_edits_posted) return;
    g_edits_posted = true;
    AChoreographer_postFrameCallback(AChoreographer_getInstance(), send_edits, NULL);
}

static void typing_area(int32_t left, int32_t top, int32_t right, int32_t bottom) {
    g_typing_area = (Edges){ left, top, right, bottom };
    if (right > left) return;
    // Nothing is typed in any more. The pinned host would only close the keyboard with its next event, which may be long
    // in coming: until then people would type into a field that can't be seen.
    g_hide_pending = true;
    hide_if_released();
}
static void typed(uint8_t *text, size_t length, int32_t caret_top, int32_t caret_bottom, int32_t height) {
    queue_edit((AppEvent){ .kind = EV_EDIT, .mods = (uint32_t)fixed16(height), .a = fixed16(caret_top), .b = fixed16(caret_bottom),
        .text = text, .len = length });
}
static void typed_return(void) { queue_edit((AppEvent){ .kind = BLOOD_ANDROID_EV_KEY, .a = UI_KEY_ENTER }); }

static void stop_typing(void) {
    clear_events();
    g_pointer_down = false;
    g_hide_pending = false;
    g_view_gesture = false;
    g_typing_area = (Edges){ 0 };
    g_finger = g_second_finger = -1;
}

// ---- Fingers ------------------------------------------------------------------------------------
//
// framework/core/touch.blood decides what fingers mean, so they are reported as they are. A finger moves
// more often than the screen draws; only its last place in each frame is sent.

static bool g_move_posted;

static void send_move(long frame_time_ns, void *data) {
    (void)frame_time_ns;
    (void)data;
    g_move_posted = false;
    flush_events();
}

/// Android's Back gesture: 1 from the left edge, -1 from the right one, or 0 when there is none to follow here.
/// From Android 15 on, Android's views work out how far it has gone, from touches that this window hands to C instead.
static int32_t g_back_side;
static float g_back_from; // Where the finger was then, in pixels.
static float g_touch_x;   // Where it is.

/// `part` is how much of the width the finger has gone, or for TOUCH_DOWN the side it comes from.
static void back_gesture(uint32_t phase, float part) {
    if (phase == TOUCH_DOWN) {
        g_back_side = part < 0.0f ? -1 : 1;
        g_back_from = g_touch_x;
        return;
    }
    g_back_side = 0; // It is over, or Android itself says where the finger is.
    if (phase != TOUCH_MOVE) {
        g_finger = -1; // Letting go is no touch of the app's.
        g_pointer_down = false;
    }
    if (g_window == NULL) return;
    int32_t x = fixed16_exact(part * (float)ANativeWindow_getWidth(g_window));
    queue_event((AppEvent){ .kind = EV_TOUCH, .mods = phase | TOUCH_BACK, .a = x });
    flush_events();
}

static void queue_touch(uint32_t phase, const AInputEvent *event, size_t pointer) {
    AppEvent next = {
        .kind = EV_TOUCH, .mods = phase, .t_ns = (uint64_t)AMotionEvent_getEventTime(event),
        .a = fixed16_exact(AMotionEvent_getX(event, pointer)), .b = fixed16_exact(AMotionEvent_getY(event, pointer)),
    };
    if ((phase & TOUCH_BACK) != 0u) {
        float gone = (g_touch_x - g_back_from) * (float)g_back_side;
        next.a = fixed16_exact(gone > 0.0f ? gone : 0.0f);
        next.b = 0;
    }
    bool moves = (phase & 3u) == TOUCH_MOVE, replaced = false;
    // Of two fingers, each has its own last place.
    for (size_t i = g_events_len; moves && !replaced && i > 0u && i + 2u > g_events_len; i -= 1u) {
        AppEvent *last = &g_events[i - 1u];
        if (last->kind != EV_TOUCH || (last->mods & 3u) != TOUCH_MOVE) break;
        replaced = last->mods == phase;
        if (replaced) *last = next;
    }
    if (!replaced) queue_event(next);
    if (!moves) {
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
            g_pointer_down = true;
            g_touch_x = AMotionEvent_getX(event, 0u);
            g_back_side = 0;
            queue_touch(TOUCH_DOWN, event, 0u);
            return true;
        case AMOTION_EVENT_ACTION_MOVE:
            for (size_t i = 0u; i < AMotionEvent_getPointerCount(event); i += 1u) {
                int32_t finger = AMotionEvent_getPointerId(event, i);
                if (finger == g_finger) g_touch_x = AMotionEvent_getX(event, i);
                if (finger == g_finger) queue_touch(g_back_side != 0 ? TOUCH_MOVE | TOUCH_BACK : TOUCH_MOVE, event, i);
                else if (finger == g_second_finger) queue_touch(TOUCH_MOVE | TOUCH_SECOND, event, i);
            }
            return true;
        case AMOTION_EVENT_ACTION_UP:
        case AMOTION_EVENT_ACTION_POINTER_UP: {
            uint32_t phase = (AMotionEvent_getFlags(event) & TOUCH_WAS_CANCELED) != 0 ? TOUCH_CANCEL : TOUCH_UP;
            if (AMotionEvent_getPointerId(event, at) == g_second_finger) {
                g_second_finger = -1;
                queue_touch(phase | TOUCH_SECOND, event, at);
            }
            if (AMotionEvent_getPointerId(event, at) != g_finger) return true;
            g_finger = -1;
            g_pointer_down = false;
            if (g_back_side == 0) queue_touch(phase, event, at); // Android says how its gesture ends.
            return true;
        }
        case AMOTION_EVENT_ACTION_CANCEL:
            g_second_finger = -1;
            if (g_finger < 0) return true;
            g_finger = -1;
            g_pointer_down = false;
            if (g_back_side == 0) queue_touch(TOUCH_CANCEL, event, 0u);
            return true;
        case AMOTION_EVENT_ACTION_POINTER_DOWN:
            if (g_finger < 0 || g_second_finger >= 0) return true;
            g_second_finger = AMotionEvent_getPointerId(event, at);
            queue_touch(TOUCH_DOWN | TOUCH_SECOND, event, at);
            return true;
        default: return false;
    }
}

/// The EditText had this touch until it turned out to be scrolling the page.
static void give_up_touch(void) {
    if (!g_view_gesture) return;
    g_view_gesture = false;
    g_finger = g_view_touch.finger;
    g_pointer_down = true;
    queue_event((AppEvent){ .kind = EV_TOUCH, .mods = TOUCH_DOWN, .t_ns = g_view_touch.t_ns,
        .a = fixed16_exact(g_view_touch.x), .b = fixed16_exact(g_view_touch.y) });
}

/// Android's views have the finger, in a window over this one. They hear of it once a frame, so it isn't put off.
static void dragged(uint32_t phase, float x, float y) {
    if (g_window == NULL || g_finger >= 0 || phase > TOUCH_CANCEL) return;
    g_pointer_down = phase == TOUCH_DOWN || phase == TOUCH_MOVE;
    queue_event((AppEvent){ .kind = EV_TOUCH, .mods = phase, .a = fixed16_exact(x), .b = fixed16_exact(y) });
    flush_events();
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

static void write_state(bool for_good);
static bool g_save_posted;

static void save_now(long frame_time_ns, void *data) {
    (void)frame_time_ns;
    (void)data;
    g_save_posted = false;
    write_state(false);
}

/// Saves once a second while the app keeps changing, so that little is lost if it fails.
static void save_soon(void) {
    if (g_save_posted) return;
    g_save_posted = true;
    AChoreographer_postFrameCallbackDelayed(AChoreographer_getInstance(), save_now, NULL, 1000);
}

// ---- Failures -----------------------------------------------------------------------------------

/// Tells Java when the app has trapped, which the pinned host answers by standing still.
static void check_for_failure(void) {
    if (g_failed || blood_last_trap_code() == 0) return;
    g_failed = true;
    if (g_activity == NULL) {
        phone_failed(blood_last_trap_msg() != NULL ? blood_last_trap_msg() : "failed");
        return;
    }
    JNIEnv *env = g_activity->env;
    if ((*env)->PushLocalFrame(env, 8) != JNI_OK) { (*env)->ExceptionClear(env); return; }
    const char *message = blood_last_trap_msg();
    jni_void(env, g_activity->clazz, "failed", "(Ljava/lang/String;Z)V",
        phone_jni_new_string(env, message != NULL ? message : "failed"), (jint)g_from_saved);
    (void)phone_jni_clear_exception(env);
    (void)(*env)->PopLocalFrame(env, NULL);
}

// ---- Blood events -------------------------------------------------------------------------------

/// The same events the iOS host counts as input (see venuleBenchIsInputEvent).
static bool is_input(uint32_t kind) {
    return kind == BLOOD_ANDROID_EV_DOWN || kind == BLOOD_ANDROID_EV_UP || kind == BLOOD_ANDROID_EV_SCROLL ||
           kind == BLOOD_ANDROID_EV_KEY || kind == BLOOD_ANDROID_EV_COMMIT || kind == BLOOD_ANDROID_EV_PREEDIT ||
           kind == BLOOD_ANDROID_EV_A11Y_ACTION || kind == EV_TOUCH || kind == EV_EDIT;
}

/// Sends the queued events. Returns the last request bits; stops at the first trap so the host sees it.
/// Of replies in a row only the last is drawn, because each drawing waits for the screen. The same goes for what
/// tells the app that it is back, which `followed` says the host's own event comes after.
static uint32_t send_events(uint64_t handle, uint64_t now_ns, bool reduce_motion, bool followed) {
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
            bool more = e->kind == EV_REPLY && i + 1u < count && events[i + 1u].kind == EV_REPLY;
            bool back = e->kind == EV_FOREGROUND || e->kind == EV_NEW_WINDOW || e->kind == EV_APPEARANCE;
            uint32_t mods = more ? REPLY_MORE_FOLLOW : back && (followed || i + 1u < count) ? e->mods | STEP_HIDDEN : e->mods;
            requests = blood_android_event(handle, e->kind, mods, e->a, e->b,
                e->t_ns != 0u ? e->t_ns : now_ns, reduce_motion, e->text, e->len);
            trapped = blood_last_trap_code() != 0;
        }
        free(e->text);
    }
    free(events);
    return requests;
}

static void sync_clock(uint64_t handle, uint64_t now_ns, bool reduce_motion) {
    if (handle == 0u) return;
    struct timespec wall;
    if (clock_gettime(CLOCK_REALTIME, &wall) != 0) return;
    int64_t wall_ms = (int64_t)wall.tv_sec * 1000 + wall.tv_nsec / 1000000;
    int64_t offset_ms = wall_ms - (int64_t)(now_ns / 1000000uLL);
    if (g_clock_handle == handle && llabs(offset_ms - g_clock_offset_ms) <= 500) return;
    (void)blood_android_event(handle, EV_CLOCK, 0u, (int32_t)(uint32_t)wall_ms,
        (int32_t)(uint32_t)((uint64_t)wall_ms >> 32), now_ns, reduce_motion, NULL, 0u);
    g_clock_handle = handle;
    g_clock_offset_ms = offset_ms;
}

uint32_t venule_android_event(
    uint64_t handle, uint32_t kind, uint32_t mods, int32_t a, int32_t b, uint64_t now_ns,
    bool reduce_motion, const uint8_t *text, size_t text_len) {
    g_handle = handle;
    reduce_motion = reduce_motion || g_reduce_motion;
    sync_clock(handle, now_ns, reduce_motion);
    if (handle != 0u && (g_insets_handle != handle || kind == BLOOD_ANDROID_EV_RESIZE)) {
        (void)blood_android_set_insets(
            handle, fixed16(g_insets_px.left), fixed16(g_insets_px.top),
            fixed16(g_insets_px.right), fixed16(g_insets_px.bottom));
        if (g_insets_handle != handle) { // The app has just started.
            AppEvent look = appearance_event();
            (void)blood_android_event(handle, look.kind, STEP_HIDDEN, look.a, look.b, now_ns, reduce_motion, NULL, 0u);
        }
        g_insets_handle = handle;
    }
    if (kind == BLOOD_ANDROID_EV_DOWN) g_pointer_down = true;
    if (kind == BLOOD_ANDROID_EV_UP || kind == BLOOD_ANDROID_EV_BLUR) g_pointer_down = false;

    uint32_t requests = 0u;
    bool sent = false;
    if (g_events_len > 0u) {
        bool only_flushing = g_flushing && kind == BLOOD_ANDROID_EV_RESIZE;
        requests = send_events(handle, now_ns, reduce_motion, !only_flushing);
        sent = blood_last_trap_code() != 0 || only_flushing;
    }
    if (!sent) {
        if (g_back_key) {
            // Act when the key is released. The press only has to be swallowed.
            g_back_key = false;
            kind = kind == BLOOD_ANDROID_EV_KEY_UP ? EV_BACK : BLOOD_ANDROID_EV_KEY_UP;
        }
        if (is_input(kind)) venule_bench_android_record_input(&g_trace);
        if (g_trace.enabled) g_frame_start_us = venule_bench_android_now_us();
        requests = blood_android_event(handle, kind, mods, a, b, now_ns, reduce_motion, text, text_len);
    }
    check_for_failure();
    if (kind == BLOOD_ANDROID_EV_RESIZE && blood_last_trap_code() == 0) g_from_saved = false;
    if ((requests & REQ_CHANGED) != 0u) save_soon();
    g_editing = (requests & BLOOD_ANDROID_REQ_WANTS_KEYBOARD) != 0u;
    set_handles_back((requests & REQ_HANDLES_BACK) != 0u);
    set_light((requests & REQ_LIGHT) != 0u);
    hide_if_released();
    return requests & ~REQ_OURS;
}

// ---- While the app isn't on the screen ----------------------------------------------------------
//
// It hears replies, its timers go on while there is a reason to, and what it asks for is done, but nothing is
// drawn. The pinned host is left out: it dispatches nothing without a window. dev.venule.Hidden keeps the time.
//
// So an app can go on after its activity, or start without one. The pinned host opens and closes apps with the two
// functions below, where it is given the app that already runs. There is never a second one.

static uint64_t now(void) {
    struct timespec t;
    return clock_gettime(CLOCK_MONOTONIC, &t) == 0 ? (uint64_t)t.tv_sec * 1000000000uLL + (uint64_t)t.tv_nsec : 0u;
}

static void hidden_step(const AppEvent *event) {
    uint64_t now_ns = now();
    sync_clock(g_handle, now_ns, g_reduce_motion);
    // The clock runs the app's code as well, and another call would clear what went wrong in it.
    uint32_t bits = blood_last_trap_code() != 0 ? 0u
        : blood_android_event(g_handle, event->kind, event->mods | STEP_HIDDEN, event->a, event->b, now_ns, g_reduce_motion, event->text, event->len);
    check_for_failure();
    if (!g_failed) g_from_saved = false; // Out of sight, opening and hearing something is all there is.
    if (!g_failed) phone_heard((bits & REQ_CHANGED) != 0u, bits >> 8);
}

bool venule_running(void) { return g_handle != 0u && !g_failed; }
bool venule_busy(void) { return g_handle != 0u && phone_is_busy(g_handle); }
void venule_hidden_tick(void) { if (is_hidden()) hidden_step(&(AppEvent){ .kind = BLOOD_ANDROID_EV_TICK }); }
void venule_hidden_save(void) { if (is_hidden()) write_state(true); }

static void end_app(void);
static void *read_state(size_t *size, bool *unreadable);

bool venule_hidden_open(JavaVM *vm, const char *folder) {
    if (venule_running()) return true;
    phone_prepare(vm, folder, on_replies);
    size_t size = 0u;
    bool unreadable = false;
    void *saved = read_state(&size, &unreadable);
    if (unreadable) return false; // It would start empty, and save that over what is there.
    g_failed = false;
    g_from_saved = size > 0u;
    uint64_t handle = blood_android_open(saved, size);
    free(saved);
    if (handle == 0u || blood_last_trap_code() != 0) {
        check_for_failure();
        if (handle != 0u) (void)blood_android_close(handle);
        return false;
    }
    g_handle = handle;
    g_adrift = true;
    venule_hidden_tick(); // Starts what it asks for as it opens.
    return venule_running();
}

/// Only for an app without an activity.
void venule_hidden_close(void) {
    if (g_handle == 0u || !g_adrift || g_left_open > 0u) return;
    uint64_t handle = g_handle;
    end_app();
    (void)blood_android_close(handle);
}

uint64_t venule_android_open(const uint8_t *saved, size_t length) {
    if (!g_adrift || !venule_running()) return blood_android_open(saved, length);
    g_adrift = false;
    queue_event((AppEvent){ .kind = EV_NEW_WINDOW });
    return g_handle;
}

bool venule_android_close(uint64_t handle) {
    if (handle != 0u && handle == g_handle && g_left_open > 0u) {
        g_left_open -= 1u;
        return true; // It goes on.
    }
    return blood_android_close(handle);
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

static bool state_path(const char *suffix, char *out, size_t size) {
    if (phone_files_folder()[0] == '\0') return false;
    int length = snprintf(out, size, "%s/venule-state%s", phone_files_folder(), suffix);
    return length > 0 && (size_t)length < size;
}

/// `for_good` also waits until it is on the disk, which survives the battery running out but takes a moment.
static void write_state(bool for_good) {
    char path[512], partial[512];
    // A failed app has nothing to save, and must not lose what it saved before.
    if (g_failed || g_handle == 0u || !state_path("", path, sizeof(path)) ||
        !state_path(".partial", partial, sizeof(partial))) return;
    size_t size = (size_t)blood_android_snapshot(g_handle, NULL, 0u);
    if (blood_last_trap_code() != 0) { check_for_failure(); return; } // The app's `save` failed, which isn't having nothing to keep.
    if (size == 0u) { (void)unlink(path); return; }
    uint8_t *bytes = malloc(size);
    FILE *file = bytes != NULL ? fopen(partial, "wb") : NULL;
    if (file != NULL) {
        bool ok = blood_android_snapshot(g_handle, bytes, size) == size && fwrite(bytes, 1u, size, file) == size;
        ok = fflush(file) == 0 && (!for_good || fsync(fileno(file)) == 0) && ok;
        ok = fclose(file) == 0 && ok;
        if (ok) (void)rename(partial, path); else (void)unlink(partial);
    }
    free(bytes);
    check_for_failure();
}

/// Returns the saved bytes, or NULL. The caller frees them. `unreadable` says that there are some all the same.
static void *read_state(size_t *size, bool *unreadable) {
    char path[512];
    errno = 0;
    FILE *file = state_path("", path, sizeof(path)) ? fopen(path, "rb") : NULL;
    *unreadable = file == NULL && errno != ENOENT;
    if (file == NULL) return NULL;
    *unreadable = true;
    void *bytes = NULL;
    if (fseek(file, 0, SEEK_END) == 0) {
        long length = ftell(file);
        rewind(file);
        bytes = length > 0 ? malloc((size_t)length) : NULL;
        *unreadable = length != 0;
        if (bytes != NULL && fread(bytes, 1u, (size_t)length, file) != (size_t)length) { free(bytes); bytes = NULL; }
        *size = bytes != NULL ? (size_t)length : 0u;
        if (bytes != NULL) *unreadable = false;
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
        write_state(true);
    }
    g_host.onPause(activity);
    venule_bench_android_record_suspend(&g_trace);
}

static void on_start(ANativeActivity *activity) {
    g_host.onStart(activity);
    if (activity == g_activity) g_stopped = false;
}

static void on_stop(ANativeActivity *activity) {
    g_host.onStop(activity);
    if (activity != g_activity) return;
    g_stopped = true;
    if (!is_hidden()) return;
    flush_hidden(); // What came since the pause.
    venule_hidden_tick(); // Says when its next timer is due.
}

static void on_window_created(ANativeActivity *activity, ANativeWindow *window) {
    if (activity == g_activity) g_window = window;
    (void)refresh_insets(activity);
    g_host.onNativeWindowCreated(activity, window);
    check_for_failure(); // The host opens the app when it first has a window.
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

static void insets_changed(void) { if (g_activity != NULL) redraw_if_insets_changed(g_activity); }

static void on_content_rect_changed(ANativeActivity *activity, const ARect *rect) {
    g_host.onContentRectChanged(activity, rect);
    redraw_if_insets_changed(activity);
}

static void on_window_focus_changed(ANativeActivity *activity, int focused) {
    if (focused) read_reduced_motion(activity);
    g_host.onWindowFocusChanged(activity, focused);
    redraw_if_insets_changed(activity);
}

/// The app is closing, or was closed and opened again before Android destroyed its old activity.
static void end_app(void) {
    phone_close(g_handle);
    stop_typing();
    venule_free_images(); // Only the app knew their ids.
    g_adrift = false;
    g_left_open = 0u;
    g_handle = 0u; // Answers still to come must not reach the next app, which numbers its requests from 1 again.
}

/// Whether the app goes on without `activity`, because of sound, a run being followed, or work not finished.
static bool outlives(ANativeActivity *activity) {
    bool keeps = venule_running() && jni_bool(activity->env, activity->clazz, "appGoesOn", "()Z");
    if (phone_jni_clear_exception(activity->env) || !keeps) return false;
    if (!g_adrift) g_left_open += 1u; // It got as far as opening the app, so the host is going to close it.
    g_adrift = true;
    stop_typing();
    return true;
}

static void on_destroy(ANativeActivity *activity) {
    if (activity == g_activity) {
        if (!outlives(activity)) end_app();
        g_stopped = false;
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

    bool reopening = jni_bool(activity->env, activity->clazz, "reopening", "()Z");
    if (phone_jni_clear_exception(activity->env)) reopening = false;
    phone_prepare(activity->vm, activity->internalDataPath, on_replies);
    // The file comes first. What Android kept with the activity is as old as the last time it was seen, and the app
    // may have gone on since. An app that still runs needs neither.
    size_t stored_size = 0u;
    bool unreadable = false;
    void *stored = !g_adrift ? read_state(&stored_size, &unreadable) : NULL;
    if (stored != NULL || reopening || g_adrift) { saved_state = stored; saved_state_size = stored_size; }
    bool from_saved = saved_state != NULL;
    venule_ui_android_on_create(activity, saved_state, saved_state_size);
    free(stored);
    if (activity->instance == NULL) return; // The host logged why it could not start.

    if (g_activity != NULL && !outlives(g_activity)) end_app(); // The previous activity is still being torn down.
    g_stopped = false;
    g_activity = activity;
    g_window = NULL;
    g_insets_px = (Edges){ 0 };
    g_insets_handle = 0u;
    g_handles_back = false;
    g_failed = false;
    g_from_saved = from_saved;
    g_light = false;
    g_editing = false;
    attach_screen_reader(activity);
    read_reduced_motion(activity);
    phone_java_attach(activity, (PhoneScreen){ .back = go_back, .back_gesture = back_gesture,
        .insets_changed = insets_changed, .typing_area = typing_area, .give_up_touch = give_up_touch, .dragged = dragged, .typed = typed, .typed_return = typed_return });
    g_host = *activity->callbacks;
    activity->callbacks->onResume = on_resume;
    activity->callbacks->onPause = on_pause;
    activity->callbacks->onStart = on_start;
    activity->callbacks->onStop = on_stop;
    activity->callbacks->onDestroy = on_destroy;
    activity->callbacks->onNativeWindowCreated = on_window_created;
    activity->callbacks->onNativeWindowResized = on_window_resized;
    activity->callbacks->onNativeWindowRedrawNeeded = on_window_redraw_needed;
    activity->callbacks->onNativeWindowDestroyed = on_window_destroyed;
    activity->callbacks->onConfigurationChanged = on_configuration_changed;
    activity->callbacks->onContentRectChanged = on_content_rect_changed;
    activity->callbacks->onWindowFocusChanged = on_window_focus_changed;
}
