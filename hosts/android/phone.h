// Services an app can ask the phone for. See examples/host/phone.blood for the app's side.
#pragma once

#include <android/native_activity.h>
#include <jni.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// One request from the app. Its arguments and body mean whatever the service says they do. Finish
/// each call exactly once with `phone_reply` or `phone_fail`, which also frees it.
typedef struct PhoneCall PhoneCall;

/// The argument at `index` as NUL-terminated UTF-8, or "". Valid until the call is finished.
const char *phone_arg(const PhoneCall *call, size_t index);
size_t phone_arg_count(const PhoneCall *call);
const uint8_t *phone_body(const PhoneCall *call, size_t *length);

/// Finishes the call from any thread; the reply reaches the app on the UI thread. Copies its input.
void phone_reply(PhoneCall *call, const char *const *values, size_t count, const uint8_t *body, size_t body_length);
void phone_fail(PhoneCall *call, const char *reason);

/// Runs `work` on a new thread with JNI attached. Any Java exception it leaves is cleared.
/// Fails the call if no thread can start.
void phone_in_background(PhoneCall *call, void (*work)(JNIEnv *env, PhoneCall *call));

/// Runs `work(data)` on the UI thread soon.
void phone_on_ui_thread(void (*work)(void *data), void *data);

/// The app's private files folder, with no trailing slash. Any thread, once an activity has started.
const char *phone_files_folder(void);

/// The current activity, or NULL while there is none. UI thread only.
ANativeActivity *phone_activity(void);

/// Registers a callback invoked on the UI thread whenever the activity resumes.
void phone_on_resume(void (*callback)(void));

/// Handlers run on the UI thread and must not block it.
typedef void (*PhoneService)(PhoneCall *call);
void phone_register(const char *name, PhoneService service);

/// Registers a handler when the library loads, so adding a file is enough:
///
///     static void echo(PhoneCall *call) { ... }
///     PHONE_SERVICE("echo", echo)
#define PHONE_SERVICE(name, function) \
    __attribute__((constructor)) static void phone_register_##function(void) { phone_register(name, function); }

// ---- Used by app_host.c ---------------------------------------------------------------------------

/// Starts one request. `args` is packed as in examples/host/phone.blood.
void phone_start(uint64_t handle, uint32_t request, const uint8_t *service, size_t service_length,
    const uint8_t *args, size_t args_length, const uint8_t *body, size_t body_length);

/// Takes the oldest finished reply for `handle`, dropping any for apps that have since closed.
/// Returns false when there are none. The caller frees `*bytes`.
bool phone_take_reply(uint64_t handle, uint32_t *request, bool *ok, uint8_t **bytes, size_t *length);

/// Called on the UI thread, from the looper, whenever replies are waiting.
void phone_on_replies(ANativeActivity *activity, void (*ready)(void));

/// Called by app_host.c on the UI thread from on_resume.
void phone_notify_resume(void);
