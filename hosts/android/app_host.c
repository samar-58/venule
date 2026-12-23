// Blood Mobile's layer over the pinned `ui.android` NativeActivity host. The host sources stay
// byte-identical to the locked package; this file wraps them at their C seams to add:
//   - system bar and display cutout insets, delivered to Blood before each layout,
//   - text measurement at raster size, so hinted glyph advances match what is drawn,
//   - opt-in protocol-1 benchmark events.
//
// The staged build renames two symbols for every C source (see `stageAndroidCdylibPackage`):
//   ANativeActivity_onCreate -> blood_mobile_ui_android_on_create  (the pinned host's entrypoint)
//   blood_android_event      -> blood_mobile_android_event         (the pinned host's calls to Blood)
// All state below belongs to the UI thread, like the host it wraps.
#undef ANativeActivity_onCreate
#undef blood_android_event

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
#include "vulkan_android.h"

#define BLOOD_MOBILE_BENCH_PROPERTY "debug.blood_mobile.bench"

typedef struct Edges { int32_t left, top, right, bottom; } Edges;

// Exported by examples/*/android.blood. Units are 1/16 dp, matching HostEvent coordinates.
bool blood_android_set_insets(uint64_t handle, int32_t left, int32_t top, int32_t right, int32_t bottom);

void blood_mobile_ui_android_on_create(ANativeActivity *activity, void *saved_state, size_t saved_state_size);

static ANativeActivityCallbacks g_host;
static BloodAndroidRendererOps g_ops;
static BloodBenchAndroidTrace g_trace;
static ANativeActivity *g_activity;
static ANativeWindow *g_window;
static float g_scale = 1.0f;
static Edges g_insets_px;
static uint64_t g_insets_handle; // Handle that last received g_insets_px; 0 forces delivery.
static uint64_t g_frame_start_us;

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
        jint mask = inset_type(env, types, "systemBars") | inset_type(env, types, "displayCutout");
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

static int32_t fixed16(int32_t px) { return (int32_t)lroundf((float)px / g_scale * 16.0f); }

// ---- Blood events -------------------------------------------------------------------------------

/// The same events the iOS host counts as input (see bloodBenchIsInputEvent).
static bool is_input(uint32_t kind) {
    return kind == BLOOD_ANDROID_EV_DOWN || kind == BLOOD_ANDROID_EV_UP || kind == BLOOD_ANDROID_EV_SCROLL ||
           kind == BLOOD_ANDROID_EV_KEY || kind == BLOOD_ANDROID_EV_COMMIT || kind == BLOOD_ANDROID_EV_PREEDIT ||
           kind == BLOOD_ANDROID_EV_A11Y_ACTION;
}

uint32_t blood_mobile_android_event(
    uint64_t handle, uint32_t kind, uint32_t mods, int32_t a, int32_t b, uint64_t now_ns,
    bool reduce_motion, const uint8_t *text, size_t text_len) {
    if (handle != 0u && (g_insets_handle != handle || kind == BLOOD_ANDROID_EV_RESIZE)) {
        (void)blood_android_set_insets(
            handle, fixed16(g_insets_px.left), fixed16(g_insets_px.top),
            fixed16(g_insets_px.right), fixed16(g_insets_px.bottom));
        g_insets_handle = handle;
    }
    if (is_input(kind)) blood_bench_android_record_input(&g_trace);
    if (g_trace.enabled) g_frame_start_us = blood_bench_android_now_us();
    return blood_android_event(handle, kind, mods, a, b, now_ns, reduce_motion, text, text_len);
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
    g_ops.resize(r, w, h, scale);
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
    uint64_t us = g_ops.present(
        r, q, nq, tri, nt, icons, ni, runs, nr, bytes, nb, lines, nl, images, nm, clips, nc, offscreen);
    // 0 means the frame was dropped or offscreen, so nothing reached the display.
    if (us != 0u) blood_bench_android_record_frame(&g_trace, g_frame_start_us, blood_bench_android_now_us());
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
///   adb shell setprop debug.blood_mobile.bench 1
static void start_trace(ANativeActivity *activity) {
    if (g_trace.launched) return; // Activity recreation continues the process's one session.
    char value[PROP_VALUE_MAX] = "";
    if (__system_property_get(BLOOD_MOBILE_BENCH_PROPERTY, value) > 0 && strcmp(value, "1") == 0) {
        (void)setenv("BLOOD_BENCH_TRACE", "1", 0);
    }
    blood_bench_android_init(&g_trace);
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
    blood_bench_android_emit_launch(&g_trace, is_emulator(), model, release, app, frame_budget_us(activity));
}

// ---- Activity callbacks -------------------------------------------------------------------------

static void on_resume(ANativeActivity *activity) {
    blood_bench_android_record_resume(&g_trace);
    g_host.onResume(activity);
}

static void on_pause(ANativeActivity *activity) {
    g_host.onPause(activity);
    blood_bench_android_record_suspend(&g_trace);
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

    blood_mobile_ui_android_on_create(activity, saved_state, saved_state_size);
    if (activity->instance == NULL) return; // The host logged why it could not start.

    g_activity = activity;
    g_window = NULL;
    g_insets_px = (Edges){ 0 };
    g_insets_handle = 0u;
    g_host = *activity->callbacks;
    activity->callbacks->onResume = on_resume;
    activity->callbacks->onPause = on_pause;
    activity->callbacks->onDestroy = on_destroy;
    activity->callbacks->onNativeWindowCreated = on_window_created;
    activity->callbacks->onNativeWindowResized = on_window_resized;
    activity->callbacks->onNativeWindowRedrawNeeded = on_window_redraw_needed;
    activity->callbacks->onNativeWindowDestroyed = on_window_destroyed;
    activity->callbacks->onContentRectChanged = on_content_rect_changed;
    activity->callbacks->onWindowFocusChanged = on_window_focus_changed;
}
