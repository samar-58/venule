#include "phone_jni.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

bool phone_jni_clear_exception(JNIEnv *env) {
    if (!(*env)->ExceptionCheck(env)) return false;
    (*env)->ExceptionClear(env);
    return true;
}

jstring phone_jni_new_string(JNIEnv *env, const char *utf8) {
    if (utf8 == NULL) utf8 = "";
    if ((*env)->ExceptionCheck(env)) return NULL;
    size_t len = strlen(utf8);
    if (len == 0u) return (*env)->NewStringUTF(env, "");
    jbyteArray bytes = (*env)->NewByteArray(env, (jsize)len);
    if (bytes == NULL) return NULL;
    (*env)->SetByteArrayRegion(env, bytes, 0, (jsize)len, (const jbyte *)utf8);
    jclass str_cls = (*env)->FindClass(env, "java/lang/String");
    jmethodID ctor = str_cls != NULL
        ? (*env)->GetMethodID(env, str_cls, "<init>", "([BLjava/lang/String;)V") : NULL;
    jstring charset = ctor != NULL ? (*env)->NewStringUTF(env, "UTF-8") : NULL;
    jstring result = charset != NULL
        ? (jstring)(*env)->NewObject(env, str_cls, ctor, bytes, charset) : NULL;
    if (charset != NULL) (*env)->DeleteLocalRef(env, charset);
    if (str_cls != NULL) (*env)->DeleteLocalRef(env, str_cls);
    (*env)->DeleteLocalRef(env, bytes);
    return result;
}

char *phone_jni_strdup(JNIEnv *env, jstring str) {
    if (str == NULL || (*env)->ExceptionCheck(env)) return NULL;
    if ((*env)->PushLocalFrame(env, 8) != JNI_OK) return NULL;
    jclass str_cls = (*env)->FindClass(env, "java/lang/String");
    jmethodID get_bytes = str_cls != NULL
        ? (*env)->GetMethodID(env, str_cls, "getBytes", "(Ljava/lang/String;)[B") : NULL;
    jstring charset = get_bytes != NULL ? (*env)->NewStringUTF(env, "UTF-8") : NULL;
    jbyteArray bytes = charset != NULL
        ? (jbyteArray)(*env)->CallObjectMethod(env, str, get_bytes, charset) : NULL;
    char *copy = NULL;
    if (bytes != NULL && !(*env)->ExceptionCheck(env)) {
        jsize len = (*env)->GetArrayLength(env, bytes);
        copy = malloc((size_t)len + 1u);
        if (copy != NULL) {
            if (len > 0) (*env)->GetByteArrayRegion(env, bytes, 0, len, (jbyte *)copy);
            copy[len] = '\0';
        }
    }
    phone_jni_clear_exception(env);
    (void)(*env)->PopLocalFrame(env, NULL);
    return copy;
}

jobject phone_jni_system_service(JNIEnv *env, jobject context, const char *service_name) {
    if (context == NULL || service_name == NULL || (*env)->ExceptionCheck(env)) return NULL;
    jclass cls = (*env)->GetObjectClass(env, context);
    jmethodID get = cls != NULL
        ? (*env)->GetMethodID(env, cls, "getSystemService", "(Ljava/lang/String;)Ljava/lang/Object;") : NULL;
    jstring name = get != NULL ? (*env)->NewStringUTF(env, service_name) : NULL;
    jobject service = name != NULL ? (*env)->CallObjectMethod(env, context, get, name) : NULL;
    if (name != NULL) (*env)->DeleteLocalRef(env, name);
    if (cls != NULL) (*env)->DeleteLocalRef(env, cls);
    return service;
}

// ---- Compact calls ------------------------------------------------------------------------------

static jmethodID method_of(JNIEnv *env, jobject target, const char *name, const char *signature) {
    if (target == NULL || (*env)->ExceptionCheck(env)) return NULL;
    jclass type = (*env)->GetObjectClass(env, target);
    jmethodID method = (*env)->GetMethodID(env, type, name, signature);
    (*env)->DeleteLocalRef(env, type);
    return method;
}

jobject jni_new(JNIEnv *env, const char *type_name, const char *signature, ...) {
    jclass type = (*env)->ExceptionCheck(env) ? NULL : (*env)->FindClass(env, type_name);
    jmethodID create = type != NULL ? (*env)->GetMethodID(env, type, "<init>", signature) : NULL;
    if (create == NULL) return NULL;
    va_list arguments;
    va_start(arguments, signature);
    jobject object = (*env)->NewObjectV(env, type, create, arguments);
    va_end(arguments);
    return object;
}

jobject jni_static(JNIEnv *env, const char *type_name, const char *name, const char *signature, ...) {
    jclass type = (*env)->ExceptionCheck(env) ? NULL : (*env)->FindClass(env, type_name);
    jmethodID method = type != NULL ? (*env)->GetStaticMethodID(env, type, name, signature) : NULL;
    if (method == NULL) return NULL;
    va_list arguments;
    va_start(arguments, signature);
    jobject result = (*env)->CallStaticObjectMethodV(env, type, method, arguments);
    va_end(arguments);
    return result;
}

jobject jni_object(JNIEnv *env, jobject target, const char *name, const char *signature, ...) {
    jmethodID method = method_of(env, target, name, signature);
    if (method == NULL) return NULL;
    va_list arguments;
    va_start(arguments, signature);
    jobject result = (*env)->CallObjectMethodV(env, target, method, arguments);
    va_end(arguments);
    return result;
}

jint jni_int(JNIEnv *env, jobject target, const char *name, const char *signature, ...) {
    jmethodID method = method_of(env, target, name, signature);
    if (method == NULL) return 0;
    va_list arguments;
    va_start(arguments, signature);
    jint result = (*env)->CallIntMethodV(env, target, method, arguments);
    va_end(arguments);
    return result;
}

bool jni_bool(JNIEnv *env, jobject target, const char *name, const char *signature, ...) {
    jmethodID method = method_of(env, target, name, signature);
    if (method == NULL) return false;
    va_list arguments;
    va_start(arguments, signature);
    jboolean result = (*env)->CallBooleanMethodV(env, target, method, arguments);
    va_end(arguments);
    return result;
}

void jni_void(JNIEnv *env, jobject target, const char *name, const char *signature, ...) {
    jmethodID method = method_of(env, target, name, signature);
    if (method == NULL) return;
    va_list arguments;
    va_start(arguments, signature);
    (*env)->CallVoidMethodV(env, target, method, arguments);
    va_end(arguments);
}

jbyteArray jni_bytes(JNIEnv *env, const uint8_t *bytes, size_t length) {
    jbyteArray array = (*env)->ExceptionCheck(env) || length > INT32_MAX ? NULL : (*env)->NewByteArray(env, (jsize)length);
    if (array != NULL && length > 0u) (*env)->SetByteArrayRegion(env, array, 0, (jsize)length, (const jbyte *)bytes);
    return array;
}

uint8_t *jni_copy_bytes(JNIEnv *env, jbyteArray array, size_t *length) {
    if (array == NULL || (*env)->ExceptionCheck(env)) return NULL;
    jsize count = (*env)->GetArrayLength(env, array);
    uint8_t *bytes = malloc((size_t)count + 1u);
    if (bytes == NULL) return NULL;
    (*env)->GetByteArrayRegion(env, array, 0, count, (jbyte *)bytes);
    *length = (size_t)count;
    return bytes;
}

bool jni_is(JNIEnv *env, jobject object, const char *type_name) {
    jclass type = object == NULL || (*env)->ExceptionCheck(env) ? NULL : (*env)->FindClass(env, type_name);
    return type != NULL && (*env)->IsInstanceOf(env, object, type);
}

// ---- Bitmaps ------------------------------------------------------------------------------------

/// The EXIF orientation, 1 to 8, or 1 when there is none.
static jint orientation_of(JNIEnv *env, jbyteArray encoded) {
    jobject stream = jni_new(env, "java/io/ByteArrayInputStream", "([B)V", encoded);
    jobject exif = jni_new(env, "android/media/ExifInterface", "(Ljava/io/InputStream;)V", stream);
    jint orientation = jni_int(env, exif, "getAttributeInt", "(Ljava/lang/String;I)I",
        phone_jni_new_string(env, "Orientation"), (jint)1);
    phone_jni_clear_exception(env); // Not every format has EXIF.
    return orientation >= 1 && orientation <= 8 ? orientation : 1;
}

jobject jni_decode_bitmap(JNIEnv *env, jbyteArray encoded, uint32_t max_side) {
    static const char k_decode[] = "([BIILandroid/graphics/BitmapFactory$Options;)Landroid/graphics/Bitmap;";
    if (encoded == NULL || (*env)->ExceptionCheck(env)) return NULL;
    jsize length = (*env)->GetArrayLength(env, encoded);
    jint orientation = orientation_of(env, encoded);

    // Skip whole pixels while decoding, so a large photo never has to fit in memory at full size.
    jobject options = jni_new(env, "android/graphics/BitmapFactory$Options", "()V");
    if (options == NULL) return NULL;
    jclass type = (*env)->GetObjectClass(env, options);
    (*env)->SetBooleanField(env, options, (*env)->GetFieldID(env, type, "inJustDecodeBounds", "Z"), JNI_TRUE);
    (void)jni_static(env, "android/graphics/BitmapFactory", "decodeByteArray", k_decode, encoded, (jint)0, (jint)length, options);
    jint width = (*env)->GetIntField(env, options, (*env)->GetFieldID(env, type, "outWidth", "I"));
    jint height = (*env)->GetIntField(env, options, (*env)->GetFieldID(env, type, "outHeight", "I"));
    if (width <= 0 || height <= 0) return NULL;
    jint sample = 1;
    while (max_side > 0u && (uint32_t)((width > height ? width : height) / (sample * 2)) >= max_side) sample *= 2;
    (*env)->SetBooleanField(env, options, (*env)->GetFieldID(env, type, "inJustDecodeBounds", "Z"), JNI_FALSE);
    (*env)->SetIntField(env, options, (*env)->GetFieldID(env, type, "inSampleSize", "I"), sample);
    jobject bitmap = jni_static(
        env, "android/graphics/BitmapFactory", "decodeByteArray", k_decode, encoded, (jint)0, (jint)length, options);

    width = jni_int(env, bitmap, "getWidth", "()I");
    height = jni_int(env, bitmap, "getHeight", "()I");
    jint longest = width > height ? width : height;
    float scale = max_side > 0u && longest > (jint)max_side ? (float)max_side / (float)longest : 1.0f;
    if (bitmap == NULL || (orientation == 1 && scale == 1.0f)) return bitmap;

    // Orientations 5 to 8 are quarter turns; 2, 4, 5 and 7 are also mirrored.
    static const float k_turn[9] = { 0.0f, 0.0f, 0.0f, 180.0f, 180.0f, 90.0f, 90.0f, 270.0f, 270.0f };
    bool mirrored = orientation == 2 || orientation == 4 || orientation == 5 || orientation == 7;
    jobject matrix = jni_new(env, "android/graphics/Matrix", "()V");
    (void)jni_bool(env, matrix, "postRotate", "(F)Z", (jdouble)k_turn[orientation]);
    (void)jni_bool(env, matrix, "postScale", "(FF)Z", (jdouble)(mirrored ? -scale : scale), (jdouble)scale);
    jobject upright = jni_static(env, "android/graphics/Bitmap", "createBitmap",
        "(Landroid/graphics/Bitmap;IIIILandroid/graphics/Matrix;Z)Landroid/graphics/Bitmap;",
        bitmap, (jint)0, (jint)0, width, height, matrix, (jint)JNI_TRUE);
    if (upright != NULL && !(*env)->IsSameObject(env, upright, bitmap)) jni_void(env, bitmap, "recycle", "()V");
    return upright;
}
