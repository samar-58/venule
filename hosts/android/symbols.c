#include "symbols.h"

#include <android/log.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

// Drawings on a 24 by 24 grid. M, L, C and Z are as in SVG; O is a circle (center, radius) and R a
// rounded rectangle (x, y, width, height, radius). A part is stroked, or filled after `*`. `!` starts
// a part stroked as a cutout and `#` another stroked part.
static const struct { const char *name, *drawing; } k_symbols[] = {
    { "arrow.clockwise", "M19.5 12C19.5 16.1 16.1 19.5 12 19.5C7.9 19.5 4.5 16.1 4.5 12C4.5 7.9 7.9 4.5 12 4.5C14.6 4.5 16.8 5.7 18.2 7.6M18.6 3.6L18.6 8L14.2 8" },
    { "arrow.down", "M12 4L12 20M5 13L12 20L19 13" },
    { "arrow.left", "M20 12L4 12M11 5L4 12L11 19" },
    { "arrow.right", "M4 12L20 12M13 5L20 12L13 19" },
    { "arrow.up", "M12 20L12 4M5 11L12 4L19 11" },
    { "bag", "M5.5 8L18.5 8L19.8 20.5L4.2 20.5ZM8.5 10.5L8.5 7C8.5 4.9 10 3.4 12 3.4C14 3.4 15.5 4.9 15.5 7L15.5 10.5" },
    { "bell", "M6 16.5L6 11C6 7.5 8.5 5 12 5C15.5 5 18 7.5 18 11L18 16.5L19.5 18.2L4.5 18.2L6 16.5ZM10 20.8C10.6 21.7 13.4 21.7 14 20.8M12 5L12 3.4" },
    { "bell.fill", "*M6 16.5L6 11C6 7.5 8.5 5 12 5C15.5 5 18 7.5 18 11L18 16.5L19.5 18.2L4.5 18.2ZR11.2 3 1.6 3 0.8M9.8 20L14.2 20C14 22.3 10 22.3 9.8 20Z" },
    { "book", "M12 6.6L12 20M12 6.6C9.6 4.8 6.4 4.4 3 5L3 18.4C6.4 17.8 9.6 18.2 12 20C14.4 18.2 17.6 17.8 21 18.4L21 5C17.6 4.4 14.4 4.8 12 6.6" },
    { "bookmark", "M6.5 3.8L17.5 3.8L17.5 20.2L12 15.8L6.5 20.2Z" },
    { "bookmark.fill", "*M6.5 3.8L17.5 3.8L17.5 20.2L12 15.8L6.5 20.2Z" },
    { "bubble.left", "M6 4.5L18 4.5C19.7 4.5 21 5.8 21 7.5L21 14C21 15.7 19.7 17 18 17L11 17L6.5 20.8L6.5 17L6 17C4.3 17 3 15.7 3 14L3 7.5C3 5.8 4.3 4.5 6 4.5Z" },
    { "calendar", "R3.5 5 17 15.5 2.5M3.5 10L20.5 10M8 3L8 6.6M16 3L16 6.6" },
    { "camera", "M8.2 6.8L9.8 4.4L14.2 4.4L15.8 6.8L18.8 6.8C20 6.8 21 7.8 21 9L21 17.6C21 18.8 20 19.8 18.8 19.8L5.2 19.8C4 19.8 3 18.8 3 17.6L3 9C3 7.8 4 6.8 5.2 6.8ZO12 13 3.7" },
    { "cart", "M2.5 4L5 4L7.5 15.5L18.5 15.5L20.5 7.5L5.8 7.5O9 19.4 1.2O17 19.4 1.2" },
    { "chart.bar", "R3.5 12 4 8.5 1R10 4 4 16.5 1R16.5 8.5 4 12 1" },
    { "checkmark", "M5 12.5L10 17.5L19 7" },
    { "checkmark.circle", "O12 12 9M7.8 12.4L10.9 15.4L16.3 9.2" },
    { "checkmark.circle.fill", "*O12 12 10!M7.8 12.4L10.9 15.4L16.3 9.2" },
    { "chevron.down", "M5 9L12 16L19 9" },
    { "chevron.left", "M15 5L8 12L15 19" },
    { "chevron.right", "M9 5L16 12L9 19" },
    { "chevron.up", "M5 15L12 8L19 15" },
    { "circle", "O12 12 9" },
    { "circle.fill", "*O12 12 10" },
    { "clock", "O12 12 9M12 6.5L12 12L15.8 14.2" },
    { "cloud", "M7 18.5C4.5 18.5 2.8 16.8 2.8 14.6C2.8 12.6 4.2 11 6.2 10.7C6.8 7.7 9 5.8 11.8 5.8C14.8 5.8 17.2 8 17.5 11C19.7 11.2 21.2 12.8 21.2 14.8C21.2 16.9 19.6 18.5 17.4 18.5Z" },
    { "creditcard", "R2.8 5.5 18.4 13 2.4M2.8 9.8L21.2 9.8M6 15L10 15" },
    { "doc", "M6 3.5L14 3.5L18.5 8L18.5 20.5L6 20.5ZM13.8 3.5L13.8 8.2L18.5 8.2" },
    { "ellipsis", "*O5 12 1.8O12 12 1.8O19 12 1.8" },
    { "envelope", "R3 5.5 18 13 2.2M3.6 7.2L12 13.4L20.4 7.2" },
    { "exclamationmark.triangle", "M12 4L21.2 19.8L2.8 19.8ZM12 9.8L12 14.2M12 17L12 17.1" },
    { "eye", "M2.5 12C5 7.8 8.3 5.8 12 5.8C15.7 5.8 19 7.8 21.5 12C19 16.2 15.7 18.2 12 18.2C8.3 18.2 5 16.2 2.5 12ZO12 12 3" },
    { "eye.slash", "M2.5 12C5 7.8 8.3 5.8 12 5.8C15.7 5.8 19 7.8 21.5 12C19 16.2 15.7 18.2 12 18.2C8.3 18.2 5 16.2 2.5 12ZO12 12 3M4.5 4L19.5 20" },
    { "folder", "M3 6.8C3 5.8 3.8 5 4.8 5L9.2 5L11.2 7.4L19.2 7.4C20.2 7.4 21 8.2 21 9.2L21 17.4C21 18.4 20.2 19.2 19.2 19.2L4.8 19.2C3.8 19.2 3 18.4 3 17.4Z" },
    { "gear", "O12 12 3O12 12 6.4M12 2.6L12 5.6M12 18.4L12 21.4M2.6 12L5.6 12M18.4 12L21.4 12M5.35 5.35L7.5 7.5M16.5 16.5L18.65 18.65M18.65 5.35L16.5 7.5M7.5 16.5L5.35 18.65" },
    { "gearshape", "O12 12 3O12 12 6.4M12 2.6L12 5.6M12 18.4L12 21.4M2.6 12L5.6 12M18.4 12L21.4 12M5.35 5.35L7.5 7.5M16.5 16.5L18.65 18.65M18.65 5.35L16.5 7.5M7.5 16.5L5.35 18.65" },
    { "globe", "O12 12 9M3 12L21 12M12 3C9.4 5.4 8.2 8.4 8.2 12C8.2 15.6 9.4 18.6 12 21C14.6 18.6 15.8 15.6 15.8 12C15.8 8.4 14.6 5.4 12 3" },
    { "heart", "M12 20.5C5 15.5 3 12 3 8.8C3 6 5 4 7.6 4C9.4 4 11 5 12 6.7C13 5 14.6 4 16.4 4C19 4 21 6 21 8.8C21 12 19 15.5 12 20.5Z" },
    { "heart.fill", "*M12 20.5C5 15.5 3 12 3 8.8C3 6 5 4 7.6 4C9.4 4 11 5 12 6.7C13 5 14.6 4 16.4 4C19 4 21 6 21 8.8C21 12 19 15.5 12 20.5Z" },
    { "house", "M3.2 11.8L12 4L20.8 11.8M5.5 10L5.5 20L10 20L10 14.2L14 14.2L14 20L18.5 20L18.5 10" },
    { "house.fill", "*M12 3.2L21.6 11.9L18.8 11.9L18.8 20.6L14 20.6L14 14.6L10 14.6L10 20.6L5.2 20.6L5.2 11.9L2.4 11.9Z" },
    { "info.circle", "O12 12 9M12 11L12 16.4M12 7.6L12 7.7" },
    { "line.3.horizontal", "M4 7L20 7M4 12L20 12M4 17L20 17" },
    { "link", "M10 14L14 10M11 7.5L13.6 4.9C15 3.5 17.4 3.5 18.8 4.9C20.4 6.4 20.4 8.8 19 10.3L16.5 12.8M13 16.5L10.4 19.1C9 20.5 6.6 20.5 5.2 19.1C3.6 17.6 3.6 15.2 5 13.7L7.5 11.2" },
    { "list.bullet", "O4.5 6.5 0.6O4.5 12 0.6O4.5 17.5 0.6M9 6.5L20.5 6.5M9 12L20.5 12M9 17.5L20.5 17.5" },
    { "location", "M20.8 3.2L3.2 10.8L11 13L13.2 20.8Z" },
    { "lock", "R5 10.5 14 10 2.2M8 10.5L8 8C8 5.6 9.7 4 12 4C14.3 4 16 5.6 16 8L16 10.5" },
    { "lock.fill", "*R4.6 10 14.8 11 2.4#M8 10.5L8 8C8 5.6 9.7 4 12 4C14.3 4 16 5.6 16 8L16 10.5" },
    { "magnifyingglass", "O10.5 10.5 6.6M15.5 15.5L20.6 20.6" },
    { "map", "M3.5 6.5L9 4L15 6.5L20.5 4L20.5 17.5L15 20L9 17.5L3.5 20ZM9 4L9 17.5M15 6.5L15 20" },
    { "mappin", "M12 21.2C8 16.8 5.5 13.3 5.5 10C5.5 6.2 8.4 3.4 12 3.4C15.6 3.4 18.5 6.2 18.5 10C18.5 13.3 16 16.8 12 21.2ZO12 10 2.4" },
    { "mappin.and.ellipse", "M12 17.5C9.3 14.2 7.4 11.6 7.4 8.8C7.4 5.9 9.4 3.6 12 3.6C14.6 3.6 16.6 5.9 16.6 8.8C16.6 11.6 14.7 14.2 12 17.5ZO12 8.6 1.6M7.6 15.6C5 16.1 3.2 17 3.2 18.2C3.2 19.9 7.1 21 12 21C16.9 21 20.8 19.9 20.8 18.2C20.8 17 19 16.1 16.4 15.6" },
    { "message", "M6 4.5L18 4.5C19.7 4.5 21 5.8 21 7.5L21 14C21 15.7 19.7 17 18 17L11 17L6.5 20.8L6.5 17L6 17C4.3 17 3 15.7 3 14L3 7.5C3 5.8 4.3 4.5 6 4.5Z" },
    { "mic", "R9 3 6 11.5 3M5.5 11.5C5.5 15.2 8.3 17.8 12 17.8C15.7 17.8 18.5 15.2 18.5 11.5M12 17.8L12 21M8.5 21L15.5 21" },
    { "minus", "M5 12L19 12" },
    { "moon", "M20 14.5C18.9 15 17.7 15.3 16.5 15.3C11.7 15.3 8.7 12 8.7 7.8C8.7 6.4 9 5 9.6 3.8C6 4.9 3.5 8.1 3.5 12C3.5 16.9 7.3 20.5 12 20.5C15.7 20.5 18.9 18.1 20 14.5Z" },
    { "paperplane", "M21 3.2L3 10.2L10.2 13.8L13.8 21ZM21 3.2L10.2 13.8" },
    { "pause.fill", "*R6 4.8 4.2 14.4 1.1R13.8 4.8 4.2 14.4 1.1" },
    { "pencil", "M4 20L5 15.5L16.5 4L20 7.5L8.5 19ZM14 6.5L17.5 10" },
    { "person", "O12 8 4M4.5 20.2C4.5 16.2 8 14.2 12 14.2C16 14.2 19.5 16.2 19.5 20.2" },
    { "person.2", "O9 8.2 3.6M2.4 19.6C2.4 16 5.4 14.2 9 14.2C12.6 14.2 15.6 16 15.6 19.6M15.4 4.9C17.3 5 18.7 6.4 18.7 8.2C18.7 10 17.3 11.4 15.4 11.5M17.8 14.7C20.2 15.4 21.6 17.2 21.6 19.6" },
    { "person.fill", "*O12 7.8 4.6M3.8 20.8C3.8 16 7.6 13.8 12 13.8C16.4 13.8 20.2 16 20.2 20.8Z" },
    { "phone", "M6.4 3.6L9.2 3.6L10.6 8L8.4 9.8C9.5 12.2 11.8 14.5 14.2 15.6L16 13.4L20.4 14.8L20.4 17.6C20.4 19.2 19.2 20.4 17.6 20.4C9.9 20 4 14.1 3.6 6.4C3.6 4.8 4.8 3.6 6.4 3.6Z" },
    { "photo", "R3 4.5 18 15 2.5O8.4 9.6 1.7M3.6 17L9 12.4L13 16L16 13.4L20.4 17.4" },
    { "play.fill", "*M7 4.2L20 12L7 19.8Z" },
    { "plus", "M12 5L12 19M5 12L19 12" },
    { "plus.circle", "O12 12 9M12 7.8L12 16.2M7.8 12L16.2 12" },
    { "plus.circle.fill", "*O12 12 10!M12 7.4L12 16.6M7.4 12L16.6 12" },
    { "speaker.wave.2", "M3.5 9.5L7 9.5L12 5L12 19L7 14.5L3.5 14.5ZM15.2 9C16.8 10.6 16.8 13.4 15.2 15M17.8 6.5C21 9.6 21 14.4 17.8 17.5" },
    { "square.and.arrow.up", "M8.5 9L5.8 9L5.8 20.5L18.2 20.5L18.2 9L15.5 9M12 15L12 3.5M8.4 7.1L12 3.5L15.6 7.1" },
    { "square.and.pencil", "M12 4.5L6 4.5C4.6 4.5 3.5 5.6 3.5 7L3.5 18C3.5 19.4 4.6 20.5 6 20.5L17 20.5C18.4 20.5 19.5 19.4 19.5 18L19.5 12M9 15L9.8 11.6L18.2 3.2L20.8 5.8L12.4 14.2Z" },
    { "star", "M12.00 3.20L14.41 9.48L21.13 9.83L15.90 14.07L17.64 20.57L12.00 16.90L6.36 20.57L8.10 14.07L2.87 9.83L9.59 9.48Z" },
    { "star.fill", "*M12.00 3.20L14.41 9.48L21.13 9.83L15.90 14.07L17.64 20.57L12.00 16.90L6.36 20.57L8.10 14.07L2.87 9.83L9.59 9.48Z" },
    { "sun.max", "O12 12 4M12 2.8L12 5M12 19L12 21.2M2.8 12L5 12M19 12L21.2 12M5.5 5.5L7 7M17 17L18.5 18.5M18.5 5.5L17 7M7 17L5.5 18.5" },
    { "tag", "M3.5 11.8L3.5 4.8C3.5 4.1 4.1 3.5 4.8 3.5L11.8 3.5L20.5 12.2L12.2 20.5ZO8 8 1.3" },
    { "trash", "M4 6.5L20 6.5M9 6.5L9 4L15 4L15 6.5M6 6.5L7 20.5L17 20.5L18 6.5M10 10L10.3 17M14 10L13.7 17" },
    { "video", "R2.5 6 13 12 2.4M15.5 10.5L21.5 7L21.5 17L15.5 13.5" },
    { "wifi", "M3 9.6C8 4.9 16 4.9 21 9.6M6.2 13.2C9.6 10 14.4 10 17.8 13.2M9.2 16.6C10.9 15.1 13.1 15.1 14.8 16.6M12 19.8L12 19.9" },
    { "xmark", "M6 6L18 18M18 6L6 18" },
    { "xmark.circle.fill", "*O12 12 10!M8.4 8.4L15.6 15.6M15.6 8.4L8.4 15.6" },
};

static const char *find_drawing(const char *name) {
    for (size_t i = 0u; i < sizeof(k_symbols) / sizeof(k_symbols[0]); i += 1u) {
        if (strcmp(k_symbols[i].name, name) == 0) return k_symbols[i].drawing;
    }
    return NULL;
}

bool symbol_exists(const char *name) { return find_drawing(name) != NULL; }

/// A bitmap being drawn on. Everything is a JNI local reference inside the caller's frame.
typedef struct Drawing {
    JNIEnv *env;
    jclass path_type, paint_type, canvas_type;
    jobject bitmap, canvas, paint;
} Drawing;

static bool failed(JNIEnv *env) { return (*env)->ExceptionCheck(env); }

static jobject static_field(JNIEnv *env, const char *type_name, const char *field, const char *signature) {
    jclass type = failed(env) ? NULL : (*env)->FindClass(env, type_name);
    jfieldID id = type != NULL ? (*env)->GetStaticFieldID(env, type, field, signature) : NULL;
    return id != NULL ? (*env)->GetStaticObjectField(env, type, id) : NULL;
}

static bool begin(Drawing *d, JNIEnv *env, uint32_t width, uint32_t height) {
    *d = (Drawing){ .env = env };
    jobject argb = static_field(env, "android/graphics/Bitmap$Config", "ARGB_8888", "Landroid/graphics/Bitmap$Config;");
    if (argb == NULL) return false;
    jclass bitmap_type = (*env)->FindClass(env, "android/graphics/Bitmap");
    d->path_type = (*env)->FindClass(env, "android/graphics/Path");
    d->paint_type = (*env)->FindClass(env, "android/graphics/Paint");
    d->canvas_type = (*env)->FindClass(env, "android/graphics/Canvas");
    if (failed(env)) return false;
    jmethodID create = (*env)->GetStaticMethodID(
        env, bitmap_type, "createBitmap", "(IILandroid/graphics/Bitmap$Config;)Landroid/graphics/Bitmap;");
    d->bitmap = (*env)->CallStaticObjectMethod(env, bitmap_type, create, (jint)width, (jint)height, argb);
    if (failed(env)) return false;
    d->canvas = (*env)->NewObject(
        env, d->canvas_type, (*env)->GetMethodID(env, d->canvas_type, "<init>", "(Landroid/graphics/Bitmap;)V"), d->bitmap);
    if (failed(env)) return false;
    d->paint = (*env)->NewObject(env, d->paint_type, (*env)->GetMethodID(env, d->paint_type, "<init>", "(I)V"), 1); // ANTI_ALIAS
    return !failed(env);
}

/// Copies the bitmap out as RGBA with straight alpha.
static uint8_t *finish(Drawing *d, uint32_t width, uint32_t height) {
    JNIEnv *env = d->env;
    if (failed(env)) return NULL;
    jsize count = (jsize)(width * height);
    jintArray pixels = (*env)->NewIntArray(env, count);
    if (pixels == NULL) return NULL;
    jclass type = (*env)->GetObjectClass(env, d->bitmap);
    (*env)->CallVoidMethod(env, d->bitmap, (*env)->GetMethodID(env, type, "getPixels", "([IIIIIII)V"),
        pixels, 0, (jint)width, 0, 0, (jint)width, (jint)height);
    uint8_t *rgba = failed(env) ? NULL : malloc((size_t)count * 4u);
    if (rgba != NULL) {
        (*env)->GetIntArrayRegion(env, pixels, 0, count, (jint *)rgba);
        for (jsize i = 0; i < count; i += 1) {
            uint32_t argb;
            memcpy(&argb, rgba + i * 4, 4u);
            rgba[i * 4] = (uint8_t)(argb >> 16);
            rgba[i * 4 + 1] = (uint8_t)(argb >> 8);
            rgba[i * 4 + 2] = (uint8_t)argb;
            rgba[i * 4 + 3] = (uint8_t)(argb >> 24);
        }
    }
    (*env)->CallVoidMethod(env, d->bitmap, (*env)->GetMethodID(env, type, "recycle", "()V"));
    return rgba;
}

/// Reads `count` numbers and scales them to pixels. Coordinates alternate x and y.
static const char *read_points(const char *at, float *out, int count, float scale, float left, float top) {
    for (int i = 0; i < count; i += 1) {
        char *end;
        out[i] = strtof(at, &end) * scale + (i % 2 == 0 ? left : top);
        at = end;
    }
    return at;
}

/// Adds one part of a drawing to `path` and returns where the part ends.
static const char *add_part(Drawing *d, jobject path, const char *at, float scale, float left, float top) {
    JNIEnv *env = d->env;
    jobject clockwise = static_field(env, "android/graphics/Path$Direction", "CW", "Landroid/graphics/Path$Direction;");
    if (failed(env)) return "";
    jmethodID move = (*env)->GetMethodID(env, d->path_type, "moveTo", "(FF)V");
    jmethodID line = (*env)->GetMethodID(env, d->path_type, "lineTo", "(FF)V");
    jmethodID curve = (*env)->GetMethodID(env, d->path_type, "cubicTo", "(FFFFFF)V");
    jmethodID close = (*env)->GetMethodID(env, d->path_type, "close", "()V");
    jmethodID circle = (*env)->GetMethodID(env, d->path_type, "addCircle", "(FFFLandroid/graphics/Path$Direction;)V");
    jmethodID rect = (*env)->GetMethodID(env, d->path_type, "addRoundRect", "(FFFFFFLandroid/graphics/Path$Direction;)V");
    if (failed(env)) return "";
    float p[6];
    while (*at != '\0' && *at != '!' && *at != '#' && !failed(env)) {
        char command = *at++;
        // Varargs promote float to double, which is what JNI's float arguments expect.
        if (command == 'M' || command == 'L') {
            at = read_points(at, p, 2, scale, left, top);
            (*env)->CallVoidMethod(env, path, command == 'M' ? move : line, p[0], p[1]);
        } else if (command == 'C') {
            at = read_points(at, p, 6, scale, left, top);
            (*env)->CallVoidMethod(env, path, curve, p[0], p[1], p[2], p[3], p[4], p[5]);
        } else if (command == 'O') {
            at = read_points(at, p, 2, scale, left, top);
            at = read_points(at, p + 2, 1, scale, 0.0f, 0.0f);
            (*env)->CallVoidMethod(env, path, circle, p[0], p[1], p[2], clockwise);
        } else if (command == 'R') {
            at = read_points(at, p, 2, scale, left, top);
            at = read_points(at, p + 2, 3, scale, 0.0f, 0.0f);
            (*env)->CallVoidMethod(env, path, rect, p[0], p[1], p[0] + p[2], p[1] + p[3], p[4], p[4], clockwise);
        } else if (command == 'Z') {
            (*env)->CallVoidMethod(env, path, close);
        }
    }
    return at;
}

static void set_paint(Drawing *d, const char *method, const char *enum_name, const char *enum_type, const char *signature) {
    jobject value = static_field(d->env, enum_type, enum_name, signature);
    if (value == NULL) return;
    char method_signature[96] = "(";
    strncat(method_signature, signature, sizeof(method_signature) - 4u);
    strcat(method_signature, ")V");
    jmethodID set = (*d->env)->GetMethodID(d->env, d->paint_type, method, method_signature);
    if (set != NULL) (*d->env)->CallVoidMethod(d->env, d->paint, set, value);
}

uint8_t *symbol_draw(JNIEnv *env, const char *name, uint32_t width, uint32_t height, float size, uint32_t weight) {
    const char *at = find_drawing(name);
    if (at == NULL || failed(env) || (*env)->PushLocalFrame(env, 64) != JNI_OK) return NULL;
    uint8_t *rgba = NULL;
    Drawing d;
    if (begin(&d, env, width, height)) {
        float scale = size / 24.0f;
        float left = ((float)width - size) * 0.5f, top = ((float)height - size) * 0.5f;
        (*env)->CallVoidMethod(env, d.paint, (*env)->GetMethodID(env, d.paint_type, "setColor", "(I)V"), (jint)0xFFFFFFFF);
        (*env)->CallVoidMethod(env, d.paint, (*env)->GetMethodID(env, d.paint_type, "setStrokeWidth", "(F)V"),
            (1.7f + 0.4f * (float)weight) * scale);
        set_paint(&d, "setStrokeCap", "ROUND", "android/graphics/Paint$Cap", "Landroid/graphics/Paint$Cap;");
        set_paint(&d, "setStrokeJoin", "ROUND", "android/graphics/Paint$Join", "Landroid/graphics/Paint$Join;");
        jmethodID create_path = (*env)->GetMethodID(env, d.path_type, "<init>", "()V");
        jmethodID draw_path = (*env)->GetMethodID(
            env, d.canvas_type, "drawPath", "(Landroid/graphics/Path;Landroid/graphics/Paint;)V");
        while (*at != '\0' && !failed(env)) {
            bool fill = *at == '*', cutout = *at == '!';
            if (fill || cutout || *at == '#') at += 1;
            set_paint(&d, "setStyle", fill ? "FILL" : "STROKE", "android/graphics/Paint$Style", "Landroid/graphics/Paint$Style;");
            if (cutout) {
                jobject clear = static_field(env, "android/graphics/PorterDuff$Mode", "CLEAR", "Landroid/graphics/PorterDuff$Mode;");
                jclass mode_type = failed(env) ? NULL : (*env)->FindClass(env, "android/graphics/PorterDuffXfermode");
                jobject mode = mode_type == NULL ? NULL : (*env)->NewObject(env, mode_type,
                    (*env)->GetMethodID(env, mode_type, "<init>", "(Landroid/graphics/PorterDuff$Mode;)V"), clear);
                if (mode == NULL) break;
                (void)(*env)->CallObjectMethod(env, d.paint, (*env)->GetMethodID(env, d.paint_type, "setXfermode",
                    "(Landroid/graphics/Xfermode;)Landroid/graphics/Xfermode;"), mode);
            }
            jobject path = failed(env) ? NULL : (*env)->NewObject(env, d.path_type, create_path);
            if (path == NULL) break;
            at = add_part(&d, path, at, scale, left, top);
            if (!failed(env)) (*env)->CallVoidMethod(env, d.canvas, draw_path, path, d.paint);
        }
        rgba = finish(&d, width, height);
    }
    if (failed(env)) {
        (*env)->ExceptionClear(env);
        __android_log_print(ANDROID_LOG_ERROR, "BloodAndroid", "can't draw symbol %s", name);
    }
    (void)(*env)->PopLocalFrame(env, NULL);
    return rgba;
}

static jstring new_string(JNIEnv *env, const char *text) {
    // NewStringUTF takes Java's modified UTF-8, which has no four-byte characters, so decode here.
    size_t length = strlen(text);
    jchar *units = malloc((length + 1u) * sizeof(*units));
    if (units == NULL) return NULL;
    jsize count = 0;
    for (size_t i = 0u; i < length;) {
        uint32_t c = (uint8_t)text[i];
        size_t size = c < 0x80u ? 1u : c < 0xE0u ? 2u : c < 0xF0u ? 3u : 4u;
        if (size > 1u) c &= 0xFFu >> (size + 1u);
        for (size_t k = 1u; k < size && i + k < length; k += 1u) c = c << 6 | ((uint8_t)text[i + k] & 0x3Fu);
        i += size;
        if (c >= 0x10000u) {
            units[count++] = (jchar)(0xD800u + ((c - 0x10000u) >> 10));
            units[count++] = (jchar)(0xDC00u + ((c - 0x10000u) & 0x3FFu));
        } else {
            units[count++] = (jchar)c;
        }
    }
    jstring string = (*env)->NewString(env, units, count);
    free(units);
    return string;
}

uint8_t *emoji_draw(JNIEnv *env, const char *text, uint32_t width, uint32_t height, float size) {
    if (failed(env) || (*env)->PushLocalFrame(env, 32) != JNI_OK) return NULL;
    uint8_t *rgba = NULL;
    Drawing d;
    jstring string = new_string(env, text);
    if (string != NULL && begin(&d, env, width, height)) {
        // A text size of 0.8 em leaves room for the glyph's own margins inside `size`.
        (*env)->CallVoidMethod(env, d.paint, (*env)->GetMethodID(env, d.paint_type, "setTextSize", "(F)V"), size * 0.8f);
        jfloat advance = (*env)->CallFloatMethod(
            env, d.paint, (*env)->GetMethodID(env, d.paint_type, "measureText", "(Ljava/lang/String;)F"), string);
        jfloat ascent = (*env)->CallFloatMethod(env, d.paint, (*env)->GetMethodID(env, d.paint_type, "ascent", "()F"));
        jfloat descent = (*env)->CallFloatMethod(env, d.paint, (*env)->GetMethodID(env, d.paint_type, "descent", "()F"));
        if (!failed(env)) {
            (*env)->CallVoidMethod(env, d.canvas, (*env)->GetMethodID(
                env, d.canvas_type, "drawText", "(Ljava/lang/String;FFLandroid/graphics/Paint;)V"),
                string, ((float)width - advance) * 0.5f, ((float)height - ascent - descent) * 0.5f, d.paint);
        }
        rgba = finish(&d, width, height);
    }
    if (failed(env)) (*env)->ExceptionClear(env);
    (void)(*env)->PopLocalFrame(env, NULL);
    return rgba;
}
