// Services an app can ask the phone for. See framework/core/phone.blood for the app's side.
#pragma once

#include <android/native_activity.h>
#include <jni.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// One request from the app. Its arguments and body mean whatever the service says they do. Finish
/// each call exactly once with `phone_reply` or `phone_fail`, which also frees it. Before that,
/// `phone_send` may send any number of partial replies.
typedef struct PhoneCall PhoneCall;

/// How a reply leaves its call. The app sees these numbers: see EV_REPLY in framework/core/app.blood.
typedef enum PhoneState { PHONE_FAILED = 0, PHONE_DONE = 1, PHONE_MORE = 2 } PhoneState;

/// The argument at `index` as NUL-terminated UTF-8, or "". Valid until the call is finished.
const char *phone_arg(const PhoneCall *call, size_t index);
size_t phone_arg_count(const PhoneCall *call);
const uint8_t *phone_body(const PhoneCall *call, size_t *length);

/// Finishes the call from any thread; the reply reaches the app on the UI thread. Copies its input.
void phone_reply(PhoneCall *call, const char *const *values, size_t count, const uint8_t *body, size_t body_length);
void phone_send(PhoneCall *call, const char *const *values, size_t count, const uint8_t *body, size_t body_length);
void phone_fail(PhoneCall *call, const char *reason);

/// `cancel` runs on the UI thread when the app no longer wants the call, or closes. It must lead to the
/// call being finished, now or later. Set it before anything else can finish the call.
void phone_on_cancel(PhoneCall *call, void (*cancel)(PhoneCall *call));

/// Runs `work` on the bounded background worker pool with JNI attached. Any Java exception it leaves
/// is cleared. Fails the call if no worker can start or memory runs out.
void phone_in_background(PhoneCall *call, void (*work)(JNIEnv *env, PhoneCall *call));

/// Runs `work(data)` on the UI thread soon.
void phone_on_ui_thread(void (*work)(void *data), void *data);

/// The app's private files folder, with no trailing slash. Any thread, once an activity has started.
const char *phone_files_folder(void);

/// Java, for the UI thread. An app can run without an activity.
JNIEnv *phone_env(void);

/// The current activity, or NULL while there is none. UI thread only.
ANativeActivity *phone_activity(void);

/// Handlers run on the UI thread and must not block it. A service no C file registers is looked for in
/// Java instead, which suits most of Android's own features: see dev.venule.Native.
typedef void (*PhoneService)(PhoneCall *call);
void phone_register(const char *name, PhoneService service);

/// Says that a call is answered by itself within seconds, so that an app at work in the background waits for it. Without
/// `keep_after_more` only until the first partial reply. Java has Call.answersSoon for it.
void phone_answers_soon(uint64_t call_id, bool keep_after_more);

/// Registers a handler when the library loads, so adding a file is enough. Those in C all answer soon:
///
///     static void echo(PhoneCall *call) { ... }
///     PHONE_SERVICE("echo", echo)
#define PHONE_SERVICE(name, function) \
    static void phone_service_##function(PhoneCall *call) { phone_answers_soon(phone_call_id(call), true); function(call); } \
    __attribute__((constructor)) static void phone_register_##function(void) { phone_register(name, phone_service_##function); }

// ---- Used by app_host.c ---------------------------------------------------------------------------

/// Starts one request. `args` is packed as in framework/core/phone.blood.
void phone_start(uint64_t handle, uint32_t request, const uint8_t *service, size_t service_length,
    const uint8_t *args, size_t args_length, const uint8_t *body, size_t body_length);

/// Takes the oldest finished reply for `handle`, dropping any for apps that have since closed.
/// Returns false when there are none. The caller frees `*bytes`.
bool phone_take_reply(uint64_t handle, uint32_t *request, PhoneState *state, uint8_t **bytes, size_t *length);

/// Cancels everything the app behind `handle` is still waiting for.
void phone_close(uint64_t handle);

/// Prepares services for an app whose private files are in `folder`. `ready` is called on the UI thread, from the
/// looper, whenever replies are waiting. Call it on that thread, as often as there are activities.
void phone_prepare(JavaVM *vm, const char *folder, void (*ready)(void));

/// Whether the app behind `handle` waits for an answer that comes by itself within seconds, such as one from storage
/// or a server. What people have to answer, and what is watched, doesn't count.
bool phone_is_busy(uint64_t handle);

/// What Java can tell the app. Distances are pixels.
typedef struct PhoneScreen {
    bool (*back)(void); // False when the app has nothing to go back from.
    void (*back_gesture)(uint32_t phase, float part);
    void (*insets_changed)(void);
    void (*typing_area)(int32_t left, int32_t top, int32_t right, int32_t bottom);
    void (*give_up_touch)(void);
    void (*dragged)(uint32_t phase, float x, float y); // A finger that is on another window.
    void (*typed)(uint8_t *text, size_t length, int32_t caret_top, int32_t caret_bottom, int32_t height); // Takes `text`.
    void (*typed_return)(void);
} PhoneScreen;

/// Connects dev.venule.Native to this library. Once per activity.
void phone_java_attach(ANativeActivity *activity, PhoneScreen screen);

/// Tells dev.venule.Hidden that the app was given something to do while it isn't on the screen: whether it has to be
/// saved, and in how many milliseconds its next timer is due, or 0.
void phone_heard(bool changed, uint32_t wake_ms);

/// Tells dev.venule.Hidden that the app's own code failed while it had no activity.
void phone_failed(const char *message);

/// The app's assets, which outlive its activities, or NULL. UI thread only.
struct AAssetManager *phone_assets(void);

// What dev.venule.Hidden asks of app_host.c.
bool venule_hidden_open(JavaVM *vm, const char *folder);
bool venule_running(void);
bool venule_busy(void);
void venule_hidden_tick(void);
void venule_hidden_save(void);
void venule_hidden_close(void);

/// Opens or closes the keyboard for the field being typed in.
void phone_keyboard(ANativeActivity *activity, bool open);

// ---- Between phone.c and phone_java.c -------------------------------------------------------------

/// Opaque non-zero call identifier safe to pass across JNI instead of a raw pointer.
uint64_t phone_call_id(const PhoneCall *call);
/// The app's own number for `call`.
uint32_t phone_call_request(const PhoneCall *call);

/// Marks `call` as owned by Java so library reload cleanup can release abandoned calls cleanly.
void phone_mark_java_owned(PhoneCall *call);

/// Releases all active Java-owned calls without replying (called when dev.venule.Native resets).
void phone_abandon_java_calls(void);

/// Starts a service written in Java. `args` is still packed.
void phone_java_start(PhoneCall *call, const char *service, const uint8_t *args, size_t args_length);

/// Like `phone_reply` and friends for a reply that is already packed. Takes `bytes`.
void phone_reply_packed(PhoneCall *call, PhoneState state, uint8_t *bytes, size_t length);

/// Resolves `call_id` in the active handle table and delivers a packed reply. Ignores stale or
/// already-finished ids cleanly (still freeing `bytes`), eliminating pointer-as-jlong UAF hazards.
void phone_reply_by_id(uint64_t call_id, PhoneState state, uint8_t *bytes, size_t length);
