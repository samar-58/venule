// Shared JNI helpers for Android phone services. Callers wrap blocks in PushLocalFrame/PopLocalFrame
// and never retain JNI local references across callbacks.
#pragma once

#include <jni.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// Clears any pending Java exception and returns true if one was pending.
bool phone_jni_clear_exception(JNIEnv *env);

/// If a Java exception is pending, copies its message (or class name) into `out`, clears it, and returns true.
bool phone_jni_take_exception(JNIEnv *env, char *out, size_t out_size);

/// Creates a Java String from standard UTF-8 bytes (preserving non-BMP characters such as emoji).
jstring phone_jni_new_string(JNIEnv *env, const char *utf8);

/// Copies a Java String as NUL-terminated standard UTF-8. Caller frees the result. Returns NULL on error.
char *phone_jni_strdup(JNIEnv *env, jstring str);

/// Calls a zero-argument method returning an Object. Returns NULL if target is NULL or an exception is pending.
jobject phone_jni_call_object(JNIEnv *env, jobject target, const char *name, const char *sig);

/// Calls `context.getSystemService(service_name)`.
jobject phone_jni_system_service(JNIEnv *env, jobject context, const char *service_name);

/// Calls `context.checkSelfPermission(permission)`. Returns true if PackageManager.PERMISSION_GRANTED (0).
bool phone_jni_has_permission(JNIEnv *env, jobject context, const char *permission);

/// Returns `activity.isDestroyed() || activity.isFinishing()`.
bool phone_jni_activity_gone(JNIEnv *env, jobject activity);

/// Returns `activity.hasWindowFocus()`.
bool phone_jni_has_window_focus(JNIEnv *env, jobject activity);

/// Calls `activity.startActivity(intent)`. On exception, writes the message into `err` and returns false.
bool phone_jni_start_activity(JNIEnv *env, jobject activity, jobject intent, char *err, size_t err_size);

// Compact calls for long chains of Java. Each does nothing and returns NULL or 0 when a Java exception
// is pending or its target is NULL, so a chain can run to the end and be checked once.
jobject jni_new(JNIEnv *env, const char *type, const char *signature, ...);
jobject jni_static(JNIEnv *env, const char *type, const char *method, const char *signature, ...);
jobject jni_object(JNIEnv *env, jobject target, const char *method, const char *signature, ...);
jint jni_int(JNIEnv *env, jobject target, const char *method, const char *signature, ...);
bool jni_bool(JNIEnv *env, jobject target, const char *method, const char *signature, ...);
void jni_void(JNIEnv *env, jobject target, const char *method, const char *signature, ...);

jbyteArray jni_bytes(JNIEnv *env, const uint8_t *bytes, size_t length);
/// Copies an array out. The caller frees the result; it is NULL on failure, never for an empty array.
uint8_t *jni_copy_bytes(JNIEnv *env, jbyteArray array, size_t *length);
bool jni_is(JNIEnv *env, jobject object, const char *type);

/// Decodes an encoded image (JPEG, PNG, WebP, ...) into an upright Bitmap whose longer side is at most
/// `max_side`, or full size when that is 0. NULL if it isn't an image.
jobject jni_decode_bitmap(JNIEnv *env, jbyteArray encoded, uint32_t max_side);
