// Decodes pictures off the UI thread and hands them to the renderer. Wire format: examples/host/images.blood.
#include "phone.h"
#include "phone_jni.h"
#include "phone_storage.h"
#include "shapes.h"

#include <android/asset_manager.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct Decoded {
    PhoneCall *call;
    uint8_t *rgba;
    uint32_t width, height;
} Decoded;

static void upload(void *data) {
    Decoded *d = data;
    uint32_t image = blood_mobile_set_image(0u, d->rgba, (size_t)d->width * d->height * 4u, d->width, d->height);
    if (image != 0u) {
        char id[16], width[16], height[16];
        snprintf(id, sizeof(id), "%u", image);
        snprintf(width, sizeof(width), "%u", d->width);
        snprintf(height, sizeof(height), "%u", d->height);
        phone_reply(d->call, (const char *const[]){ id, width, height }, 3u, NULL, 0u);
    } else {
        phone_fail(d->call, "too many images");
    }
    free(d->rgba);
    free(d);
}

/// Copies a Bitmap out as RGBA with straight alpha.
static uint8_t *copy_pixels(JNIEnv *env, jobject bitmap, uint32_t width, uint32_t height) {
    size_t count = (size_t)width * height;
    jintArray pixels = (*env)->ExceptionCheck(env) || count > INT32_MAX / 4 ? NULL : (*env)->NewIntArray(env, (jsize)count);
    if (pixels == NULL) return NULL;
    jni_void(env, bitmap, "getPixels", "([IIIIIII)V", pixels, (jint)0, (jint)width, (jint)0, (jint)0, (jint)width, (jint)height);
    uint32_t *argb = (*env)->ExceptionCheck(env) ? NULL : malloc(count * 4u);
    if (argb == NULL) return NULL;
    (*env)->GetIntArrayRegion(env, pixels, 0, (jsize)count, (jint *)argb);
    // Swapping red and blue turns little-endian ARGB words into RGBA bytes, in place.
    for (size_t i = 0u; i < count; i += 1u) {
        argb[i] = (argb[i] & 0xFF00FF00u) | (argb[i] >> 16 & 0xFFu) | (argb[i] & 0xFFu) << 16;
    }
    return (uint8_t *)argb;
}

static AAssetManager *g_assets; // Safe to use from any thread.

/// A file from the project's assets folder, or NULL. The caller frees it.
static uint8_t *asset_read(const char *name, size_t *length) {
    AAsset *asset = AAssetManager_open(g_assets, name, AASSET_MODE_BUFFER);
    if (asset == NULL) return NULL;
    size_t size = (size_t)AAsset_getLength64(asset);
    uint8_t *bytes = malloc(size + 1u);
    if (bytes != NULL && AAsset_read(asset, bytes, size) == (int)size) *length = size;
    else { free(bytes); bytes = NULL; }
    AAsset_close(asset);
    return bytes;
}

static void decode(JNIEnv *env, PhoneCall *call) {
    const char *key = phone_arg(call, 0u);
    size_t length = 0u;
    const uint8_t *sent = phone_body(call, &length);
    uint8_t *stored = key[0] == '\0' ? NULL
        : phone_arg(call, 2u)[0] != '\0' ? asset_read(key, &length) : storage_read(key, &length);
    if (key[0] != '\0' && stored == NULL) { phone_fail(call, "missing"); return; }

    jobject bitmap = jni_decode_bitmap(
        env, jni_bytes(env, stored != NULL ? stored : sent, length), (uint32_t)strtoul(phone_arg(call, 1u), NULL, 10));
    free(stored);
    uint32_t width = (uint32_t)jni_int(env, bitmap, "getWidth", "()I"), height = (uint32_t)jni_int(env, bitmap, "getHeight", "()I");
    uint8_t *rgba = bitmap != NULL ? copy_pixels(env, bitmap, width, height) : NULL;
    jni_void(env, bitmap, "recycle", "()V");
    Decoded *decoded = rgba != NULL ? malloc(sizeof(*decoded)) : NULL;
    if (decoded == NULL) {
        free(rgba);
        phone_fail(call, bitmap == NULL ? "not an image" : "out of memory");
        return;
    }
    *decoded = (Decoded){ .call = call, .rgba = rgba, .width = width, .height = height };
    phone_on_ui_thread(upload, decoded);
}

static void image_load(PhoneCall *call) {
    if (phone_activity() == NULL) { phone_fail(call, "no activity"); return; }
    g_assets = phone_activity()->assetManager;
    phone_in_background(call, decode);
}
PHONE_SERVICE("image.load", image_load)

static void image_free(PhoneCall *call) {
    (void)blood_mobile_set_image((uint32_t)strtoul(phone_arg(call, 0u), NULL, 10), NULL, 0u, 0u, 0u);
    phone_reply(call, NULL, 0u, NULL, 0u);
}
PHONE_SERVICE("image.free", image_free)
