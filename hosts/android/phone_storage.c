// Keys and values as files in the app's private folder, and secrets encrypted with a key that never
// leaves the Android Keystore. Wire format: framework/core/storage.blood.
#include "phone.h"
#include "phone_jni.h"
#include "phone_storage.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

// storage.blood refuses longer keys, because a file name holds 255 bytes and each takes two.
#define MAX_KEY 120u
#define IV_SIZE 12u

/// Builds the path for `key` in `folder` ("store" or "secrets"), creating the folder.
static bool path_for(const char *folder, const char *key, const char *suffix, char out[1024]) {
    size_t length = strlen(key);
    if (length > MAX_KEY) return false;
    int at = snprintf(out, 1024u, "%s/venule-%s", phone_files_folder(), folder);
    if (at < 0 || (size_t)at + 2u * length + 32u > 1024u) return false;
    (void)mkdir(out, 0700);
    out[at++] = '/';
    out[at++] = 'k'; // So the empty key has a name too.
    for (size_t i = 0u; i < length; i += 1u) at += sprintf(out + at, "%02x", (unsigned)(uint8_t)key[i]);
    strcpy(out + at, suffix);
    return true;
}

static uint8_t *read_file(const char *path, size_t *length) {
    int file = open(path, O_RDONLY | O_CLOEXEC);
    struct stat info;
    if (file < 0) return NULL;
    uint8_t *bytes = fstat(file, &info) == 0 ? malloc((size_t)info.st_size + 1u) : NULL;
    size_t at = 0u;
    while (bytes != NULL && at < (size_t)info.st_size) {
        ssize_t count = read(file, bytes + at, (size_t)info.st_size - at);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) { free(bytes); bytes = NULL; break; }
        at += (size_t)count;
    }
    close(file);
    *length = at;
    return bytes;
}

/// Writes a whole new file and swaps it in, so a crash leaves either the old value or the new one.
static bool write_file(const char *path, const char *partial, const uint8_t *bytes, size_t length) {
    int file = open(partial, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (file < 0) return false;
    size_t at = 0u;
    while (at < length) {
        ssize_t count = write(file, bytes + at, length - at);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        at += (size_t)count;
    }
    bool ok = at == length && fsync(file) == 0;
    ok = close(file) == 0 && ok && rename(partial, path) == 0;
    if (!ok) (void)unlink(partial);
    return ok;
}

uint8_t *storage_read(const char *key, size_t *length) {
    char path[1024];
    return path_for("store", key, "", path) ? read_file(path, length) : NULL;
}

// ---- Secrets ------------------------------------------------------------------------------------

/// The app's AES key, made on first use.
static jobject secret_key(JNIEnv *env) {
    jstring provider = phone_jni_new_string(env, "AndroidKeyStore"), alias = phone_jni_new_string(env, "venule-secrets");
    jobject store = jni_static(env, "java/security/KeyStore", "getInstance", "(Ljava/lang/String;)Ljava/security/KeyStore;", provider);
    jni_void(env, store, "load", "(Ljava/security/KeyStore$LoadStoreParameter;)V", NULL);
    jobject key = jni_object(env, store, "getKey", "(Ljava/lang/String;[C)Ljava/security/Key;", alias, NULL);
    if (key != NULL || (*env)->ExceptionCheck(env)) return key;

    jclass strings = (*env)->FindClass(env, "java/lang/String");
    jobjectArray modes = (*env)->NewObjectArray(env, 1, strings, phone_jni_new_string(env, "GCM"));
    jobjectArray paddings = (*env)->NewObjectArray(env, 1, strings, phone_jni_new_string(env, "NoPadding"));
#define BUILDER "Landroid/security/keystore/KeyGenParameterSpec$Builder;"
    jobject builder = jni_new(env, "android/security/keystore/KeyGenParameterSpec$Builder", "(Ljava/lang/String;I)V",
        alias, (jint)3); // PURPOSE_ENCRYPT | PURPOSE_DECRYPT
    (void)jni_object(env, builder, "setBlockModes", "([Ljava/lang/String;)" BUILDER, modes);
    (void)jni_object(env, builder, "setEncryptionPaddings", "([Ljava/lang/String;)" BUILDER, paddings);
    (void)jni_object(env, builder, "setKeySize", "(I)" BUILDER, (jint)256);
#undef BUILDER
    jobject spec = jni_object(env, builder, "build", "()Landroid/security/keystore/KeyGenParameterSpec;");
    jobject generator = jni_static(env, "javax/crypto/KeyGenerator", "getInstance",
        "(Ljava/lang/String;Ljava/lang/String;)Ljavax/crypto/KeyGenerator;", phone_jni_new_string(env, "AES"), provider);
    jni_void(env, generator, "init", "(Ljava/security/spec/AlgorithmParameterSpec;)V", spec);
    return jni_object(env, generator, "generateKey", "()Ljavax/crypto/SecretKey;");
}

static jobject new_cipher(JNIEnv *env) {
    return jni_static(env, "javax/crypto/Cipher", "getInstance", "(Ljava/lang/String;)Ljavax/crypto/Cipher;",
        phone_jni_new_string(env, "AES/GCM/NoPadding"));
}

/// Encrypts to the IV followed by the ciphertext. The secret's name is authenticated along with it, so
/// swapping two files is detected.
static uint8_t *encrypt(JNIEnv *env, const char *name, const uint8_t *plain, size_t length, size_t *out_length) {
    jobject cipher = new_cipher(env);
    jni_void(env, cipher, "init", "(ILjava/security/Key;)V", (jint)1, secret_key(env));
    jni_void(env, cipher, "updateAAD", "([B)V", jni_bytes(env, (const uint8_t *)name, strlen(name)));
    jbyteArray sealed = (jbyteArray)jni_object(env, cipher, "doFinal", "([B)[B", jni_bytes(env, plain, length));
    jbyteArray iv = (jbyteArray)jni_object(env, cipher, "getIV", "()[B");
    if (sealed == NULL || iv == NULL || (*env)->ExceptionCheck(env) || (*env)->GetArrayLength(env, iv) != IV_SIZE) return NULL;
    jsize count = (*env)->GetArrayLength(env, sealed);
    uint8_t *out = malloc(IV_SIZE + (size_t)count);
    if (out == NULL) return NULL;
    (*env)->GetByteArrayRegion(env, iv, 0, IV_SIZE, (jbyte *)out);
    (*env)->GetByteArrayRegion(env, sealed, 0, count, (jbyte *)out + IV_SIZE);
    *out_length = IV_SIZE + (size_t)count;
    return out;
}

static uint8_t *decrypt(JNIEnv *env, const char *name, const uint8_t *sealed, size_t length, size_t *out_length) {
    if (length < IV_SIZE) return NULL;
    jobject spec = jni_new(env, "javax/crypto/spec/GCMParameterSpec", "(I[B)V", (jint)128, jni_bytes(env, sealed, IV_SIZE));
    jobject cipher = new_cipher(env);
    jni_void(env, cipher, "init", "(ILjava/security/Key;Ljava/security/spec/AlgorithmParameterSpec;)V",
        (jint)2, secret_key(env), spec);
    jni_void(env, cipher, "updateAAD", "([B)V", jni_bytes(env, (const uint8_t *)name, strlen(name)));
    return jni_copy_bytes(env, (jbyteArray)jni_object(
        env, cipher, "doFinal", "([B)[B", jni_bytes(env, sealed + IV_SIZE, length - IV_SIZE)), out_length);
}

// ---- Service ------------------------------------------------------------------------------------

static void reply_found(PhoneCall *call, const uint8_t *bytes, size_t length) {
    phone_reply(call, (const char *const[]){ bytes != NULL ? "found" : "missing" }, 1u, bytes, bytes != NULL ? length : 0u);
}

static void reply_keys(PhoneCall *call) {
    char folder[1024];
    snprintf(folder, sizeof(folder), "%s/venule-store", phone_files_folder());
    const char *prefix = phone_arg(call, 1u);
    char **keys = NULL;
    size_t count = 0u;
    DIR *directory = opendir(folder);
    for (struct dirent *entry; directory != NULL && (entry = readdir(directory)) != NULL;) {
        const char *hex = entry->d_name + 1;
        size_t length = strlen(entry->d_name);
        if (entry->d_name[0] != 'k' || length % 2u != 1u || strchr(entry->d_name, '.') != NULL) continue; // A partial write.
        char *key = calloc(length / 2u + 1u, 1u);
        char **grown = key != NULL ? realloc(keys, (count + 1u) * sizeof(*keys)) : NULL;
        if (grown == NULL) { free(key); break; }
        keys = grown;
        for (size_t i = 0u; hex[2u * i] != '\0'; i += 1u) {
            unsigned byte = 0u;
            (void)sscanf(hex + 2u * i, "%2x", &byte);
            key[i] = (char)byte;
        }
        if (strncmp(key, prefix, strlen(prefix)) == 0) keys[count++] = key; else free(key);
    }
    if (directory != NULL) closedir(directory);
    phone_reply(call, (const char *const *)keys, count, NULL, 0u);
    for (size_t i = 0u; i < count; i += 1u) free(keys[i]);
    free(keys);
}

static void run(JNIEnv *env, PhoneCall *call) {
    const char *action = phone_arg(call, 0u), *key = phone_arg(call, 1u);
    bool secret = strncmp(action, "secret-", 7u) == 0;
    if (secret) action += 7;
    char path[1024], partial[1024];
    if (strcmp(action, "keys") == 0) { reply_keys(call); return; }
    if (!path_for(secret ? "secrets" : "store", key, "", path) ||
        !path_for(secret ? "secrets" : "store", key, ".partial", partial)) {
        phone_fail(call, "the key is too long");
        return;
    }
    size_t length = 0u;
    if (strcmp(action, "set") == 0) {
        const uint8_t *value = phone_body(call, &length);
        uint8_t *sealed = secret ? encrypt(env, key, value, length, &length) : NULL;
        bool ok = (!secret || sealed != NULL) && write_file(path, partial, secret ? sealed : value, length);
        free(sealed);
        if (ok) phone_reply(call, NULL, 0u, NULL, 0u);
        else phone_fail(call, secret && phone_jni_clear_exception(env) ? "the keystore refused" : strerror(errno));
    } else if (strcmp(action, "get") == 0) {
        uint8_t *bytes = read_file(path, &length);
        if (secret && bytes != NULL) {
            // Restoring a backup brings the file but not its key. Such a secret is gone, not broken.
            uint8_t *plain = decrypt(env, key, bytes, length, &length);
            phone_jni_clear_exception(env);
            free(bytes);
            bytes = plain;
        }
        reply_found(call, bytes, length);
        free(bytes);
    } else if (strcmp(action, "delete") == 0) {
        if (unlink(path) == 0 || errno == ENOENT) phone_reply(call, NULL, 0u, NULL, 0u);
        else phone_fail(call, strerror(errno));
    } else {
        phone_fail(call, "unknown action");
    }
}

// One thread at a time works through the calls, so they take effect in the order the app made them.
typedef struct Waiting { PhoneCall *call; struct Waiting *next; } Waiting;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static Waiting *g_first, *g_last;
static bool g_running;

static void run_waiting(JNIEnv *env, PhoneCall *unused) {
    (void)unused; // Also in the queue, possibly behind others.
    for (;;) {
        pthread_mutex_lock(&g_lock);
        Waiting *next = g_first;
        if (next == NULL) g_running = false;
        else if ((g_first = next->next) == NULL) g_last = NULL;
        pthread_mutex_unlock(&g_lock);
        if (next == NULL) return;
        if ((*env)->PushLocalFrame(env, 64) == JNI_OK) {
            run(env, next->call);
            phone_jni_clear_exception(env);
            (void)(*env)->PopLocalFrame(env, NULL);
        } else {
            (*env)->ExceptionClear(env);
            phone_fail(next->call, "out of memory");
        }
        free(next);
    }
}

static void storage(PhoneCall *call) {
    Waiting *entry = malloc(sizeof(*entry));
    if (entry == NULL) { phone_fail(call, "out of memory"); return; }
    *entry = (Waiting){ .call = call };
    pthread_mutex_lock(&g_lock);
    if (g_last != NULL) g_last->next = entry; else g_first = entry;
    g_last = entry;
    bool start = !g_running;
    g_running = true;
    pthread_mutex_unlock(&g_lock);
    if (start) phone_in_background(call, run_waiting);
}
PHONE_SERVICE("storage", storage)
