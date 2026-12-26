// HTTP through java.net.HttpURLConnection, which handles redirects, gzip and certificate checks.
// Wire format and failure reasons: framework/core/http.blood.
#include "phone.h"
#include "phone_jni.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/// Clears the pending exception and names it as http.blood does.
static void failure_reason(JNIEnv *env, char *out, size_t size) {
    jthrowable error = (*env)->ExceptionOccurred(env);
    (*env)->ExceptionClear(env);
    char *message = phone_jni_strdup(env, (jstring)jni_object(env, error, "toString", "()Ljava/lang/String;"));
    // A server that hangs up without answering has no exception type of its own.
    bool dropped = message != NULL && strstr(message, "unexpected end of stream") != NULL;
    const char *known =
        jni_is(env, error, "java/net/SocketTimeoutException") ? "timeout"
        : jni_is(env, error, "javax/net/ssl/SSLException") ? "tls"
        : dropped || jni_is(env, error, "java/net/UnknownHostException") || jni_is(env, error, "java/net/SocketException")
            ? "unreachable"
        : jni_is(env, error, "java/net/MalformedURLException") ? "bad-url" : NULL;
    if (known != NULL) snprintf(out, size, "%s", known);
    else snprintf(out, size, "failed: %s", message != NULL ? message : "network error");
    free(message);
    phone_jni_clear_exception(env);
}

/// Reads a stream to its end. Sets `*too_large` instead if it passes `limit` bytes.
static uint8_t *read_all(JNIEnv *env, jobject stream, size_t limit, size_t *length, bool *too_large) {
    jbyteArray chunk = (*env)->NewByteArray(env, 65536);
    size_t capacity = 65536u;
    uint8_t *bytes = malloc(capacity);
    while (bytes != NULL && chunk != NULL) {
        jint count = jni_int(env, stream, "read", "([B)I", chunk);
        if ((*env)->ExceptionCheck(env) || count < 0) break;
        if (*length + (size_t)count > limit) { *too_large = true; break; }
        if (*length + (size_t)count > capacity) {
            capacity = (*length + (size_t)count) * 2u;
            uint8_t *grown = realloc(bytes, capacity);
            if (grown == NULL) { free(bytes); return NULL; }
            bytes = grown;
        }
        (*env)->GetByteArrayRegion(env, chunk, 0, count, (jbyte *)bytes + *length);
        *length += (size_t)count;
    }
    return bytes;
}

/// Replies with the status, headers and body, unless a Java exception is pending.
static bool reply(JNIEnv *env, PhoneCall *call, jobject connection, jint status, const uint8_t *body, size_t length) {
    char status_text[16];
    snprintf(status_text, sizeof(status_text), "%d", status);
    const char *values[1 + 2 * 128] = { status_text };
    size_t count = 1u;
    // Header 0 is the status line. Its name, and the name after the last header, is null.
    for (jint i = 0; i < 129 && count + 2u <= sizeof(values) / sizeof(values[0]); i += 1) {
        if ((*env)->PushLocalFrame(env, 8) != JNI_OK) break;
        char *name = phone_jni_strdup(env, (jstring)jni_object(env, connection, "getHeaderFieldKey", "(I)Ljava/lang/String;", i));
        char *value = phone_jni_strdup(env, (jstring)jni_object(env, connection, "getHeaderField", "(I)Ljava/lang/String;", i));
        (void)(*env)->PopLocalFrame(env, NULL);
        bool added = name != NULL && strncmp(name, "X-Android-", 10u) == 0; // By Android, not the server.
        if (name != NULL && value != NULL && !added) {
            values[count++] = name;
            values[count++] = value;
            continue;
        }
        free(name);
        free(value);
        if (i > 0 && !added) break;
    }
    bool ok = !(*env)->ExceptionCheck(env);
    if (ok) phone_reply(call, values, count, body, length);
    for (size_t i = 1u; i < count; i += 1u) free((char *)values[i]);
    return ok;
}

static void fetch(JNIEnv *env, PhoneCall *call) {
    long timeout = strtol(phone_arg(call, 2u), NULL, 10);
    size_t limit = strtoull(phone_arg(call, 3u), NULL, 10);
    jobject url = jni_new(env, "java/net/URL", "(Ljava/lang/String;)V", phone_jni_new_string(env, phone_arg(call, 1u)));
    jobject connection = jni_object(env, url, "openConnection", "()Ljava/net/URLConnection;");
    if (!(*env)->ExceptionCheck(env) && !jni_is(env, connection, "java/net/HttpURLConnection")) {
        phone_fail(call, "bad-url"); // file:, jar: and other schemes URL also understands.
        return;
    }
    jni_void(env, connection, "setConnectTimeout", "(I)V", (jint)timeout);
    jni_void(env, connection, "setReadTimeout", "(I)V", (jint)timeout);
    jni_void(env, connection, "setUseCaches", "(Z)V", (jint)JNI_FALSE);
    jni_void(env, connection, "setRequestMethod", "(Ljava/lang/String;)V", phone_jni_new_string(env, phone_arg(call, 0u)));
    for (size_t i = 4u; i + 1u < phone_arg_count(call); i += 2u) {
        jstring name = phone_jni_new_string(env, phone_arg(call, i)), value = phone_jni_new_string(env, phone_arg(call, i + 1u));
        jni_void(env, connection, "addRequestProperty", "(Ljava/lang/String;Ljava/lang/String;)V", name, value);
        if ((*env)->ExceptionCheck(env)) break;
        (*env)->DeleteLocalRef(env, name);
        (*env)->DeleteLocalRef(env, value);
    }
    size_t sent_length = 0u;
    const uint8_t *sent = phone_body(call, &sent_length);
    if (sent_length > 0u || strcmp(phone_arg(call, 0u), "POST") == 0) {
        jni_void(env, connection, "setDoOutput", "(Z)V", (jint)JNI_TRUE);
        // Otherwise Android sends a request again by itself when a connection drops, and an order is placed twice.
        jni_void(env, connection, "setFixedLengthStreamingMode", "(J)V", (jlong)sent_length);
        jobject out = jni_object(env, connection, "getOutputStream", "()Ljava/io/OutputStream;");
        jni_void(env, out, "write", "([B)V", jni_bytes(env, sent, sent_length));
        jni_void(env, out, "close", "()V");
    }

    jint status = jni_int(env, connection, "getResponseCode", "()I");
    // Error pages come from a different stream, which is null when there is no body.
    jobject stream = jni_object(env, connection, status >= 400 ? "getErrorStream" : "getInputStream", "()Ljava/io/InputStream;");
    size_t length = 0u;
    bool too_large = false;
    uint8_t *body = stream != NULL ? read_all(env, stream, limit, &length, &too_large) : NULL;
    if (too_large) phone_fail(call, "too-large");
    else if (stream != NULL && body == NULL) phone_fail(call, "failed: out of memory");
    else if (!reply(env, call, connection, status, body, length)) {
        char reason[256];
        failure_reason(env, reason, sizeof(reason));
        phone_fail(call, reason);
    }
    free(body);
    phone_jni_clear_exception(env);
    jni_void(env, connection, "disconnect", "()V");
}

static void http_fetch(PhoneCall *call) { phone_in_background(call, fetch); }
PHONE_SERVICE("http.fetch", http_fetch)
