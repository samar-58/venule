#include "phone.h"

#include <android/log.h>
#include <android/looper.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <unistd.h>

#define PHONE_LOG(...) __android_log_print(ANDROID_LOG_ERROR, "BloodPhone", __VA_ARGS__)

typedef struct Registration {
    const char *name;
    PhoneService service;
    struct Registration *next;
} Registration;

struct PhoneCall {
    uint64_t handle;
    uint32_t request;
    char **args;
    size_t arg_count;
    uint8_t *body;
    size_t body_length;
    void (*work)(JNIEnv *env, PhoneCall *call);
    void (*cancel)(PhoneCall *call);
    PhoneCall *next; // In g_cancellable, once `cancel` is set.
};

typedef struct Finished {
    uint64_t handle;
    uint32_t request;
    PhoneState state;
    uint8_t *bytes;
    size_t length;
    struct Finished *next;
} Finished;

typedef struct UiWork {
    void (*work)(void *data);
    void *data;
    struct UiWork *next;
} UiWork;

static Registration *g_services;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static Finished *g_first, *g_last; // Guarded by g_lock, as are g_work_first, g_work_last and g_wake.
static UiWork *g_work_first, *g_work_last;
static PhoneCall *g_cancellable; // Guarded by g_lock.
static char g_files_folder[512];
static int g_wake = -1;
static void (*g_ready)(void);
static JavaVM *g_vm;

void phone_register(const char *name, PhoneService service) {
    Registration *entry = malloc(sizeof(*entry));
    if (entry == NULL) return;
    *entry = (Registration){ .name = name, .service = service, .next = g_services };
    g_services = entry;
}

static uint32_t read_u32(const uint8_t *bytes) {
    return (uint32_t)bytes[0] | (uint32_t)bytes[1] << 8 | (uint32_t)bytes[2] << 16 | (uint32_t)bytes[3] << 24;
}

static uint8_t *write_u32(uint8_t *out, size_t value) {
    for (int shift = 0; shift < 32; shift += 8) *out++ = (uint8_t)(value >> shift);
    return out;
}

static char *copy_text(const uint8_t *bytes, size_t length) {
    char *text = malloc(length + 1u);
    if (text == NULL) return NULL;
    if (length > 0u) memcpy(text, bytes, length);
    text[length] = '\0';
    return text;
}

static void unpack_args(PhoneCall *call, const uint8_t *bytes, size_t length) {
    if (length < 4u) return;
    size_t count = read_u32(bytes), at = 4u;
    if (count > length / 4u) return; // Each string takes at least its own length field.
    call->args = calloc(count + 1u, sizeof(*call->args));
    if (call->args == NULL) return;
    while (call->arg_count < count && length - at >= 4u) {
        size_t size = read_u32(bytes + at);
        at += 4u;
        if (size > length - at) return;
        char *text = copy_text(bytes + at, size);
        if (text == NULL) return;
        call->args[call->arg_count++] = text;
        at += size;
    }
}

static void free_call(PhoneCall *call) {
    for (size_t i = 0u; i < call->arg_count; i += 1u) free(call->args[i]);
    free(call->args);
    free(call->body);
    free(call);
}

const char *phone_arg(const PhoneCall *call, size_t index) { return index < call->arg_count ? call->args[index] : ""; }
size_t phone_arg_count(const PhoneCall *call) { return call->arg_count; }

const uint8_t *phone_body(const PhoneCall *call, size_t *length) {
    *length = call->body_length;
    return call->body;
}

/// Call with g_lock held.
static void wake_ui_thread(void) {
    if (g_wake >= 0) (void)write(g_wake, &(uint64_t){ 1u }, sizeof(uint64_t));
}

void phone_on_ui_thread(void (*work)(void *data), void *data) {
    UiWork *item = malloc(sizeof(*item));
    if (item == NULL) { PHONE_LOG("out of memory; dropped work for the UI thread"); return; }
    *item = (UiWork){ .work = work, .data = data };
    pthread_mutex_lock(&g_lock);
    if (g_work_last != NULL) g_work_last->next = item; else g_work_first = item;
    g_work_last = item;
    wake_ui_thread();
    pthread_mutex_unlock(&g_lock);
}

const char *phone_files_folder(void) { return g_files_folder; }

void phone_on_cancel(PhoneCall *call, void (*cancel)(PhoneCall *call)) {
    pthread_mutex_lock(&g_lock);
    call->cancel = cancel;
    call->next = g_cancellable;
    g_cancellable = call;
    pthread_mutex_unlock(&g_lock);
}

/// Cancels the calls of `handle`, or just one of them when `request` isn't 0.
static void cancel_calls(uint64_t handle, uint32_t request) {
    for (;;) {
        pthread_mutex_lock(&g_lock);
        PhoneCall *call = g_cancellable;
        while (call != NULL && (call->cancel == NULL || call->handle != handle || (request != 0u && call->request != request))) {
            call = call->next;
        }
        void (*cancel)(PhoneCall *) = call != NULL ? call->cancel : NULL;
        if (call != NULL) call->cancel = NULL; // Only once.
        pthread_mutex_unlock(&g_lock);
        if (cancel == NULL) return;
        cancel(call);
    }
}

void phone_close(uint64_t handle) { cancel_calls(handle, 0u); }

void phone_reply_packed(PhoneCall *call, PhoneState state, uint8_t *bytes, size_t length) {
    Finished *done = malloc(sizeof(*done));
    if (done == NULL || bytes == NULL) PHONE_LOG("out of memory answering request %u", call->request);
    else *done = (Finished){ .handle = call->handle, .request = call->request, .state = state, .bytes = bytes, .length = length };

    pthread_mutex_lock(&g_lock);
    bool wanted = call->request != 0u; // The host's own requests have the id 0 and get no answer.
    if (done != NULL && bytes != NULL && wanted) {
        if (g_last != NULL) g_last->next = done; else g_first = done;
        g_last = done;
        wake_ui_thread();
    }
    if (state != PHONE_MORE) {
        for (PhoneCall **at = &g_cancellable; *at != NULL; at = &(*at)->next) {
            if (*at == call) { *at = call->next; break; }
        }
    }
    pthread_mutex_unlock(&g_lock);
    if (done == NULL || bytes == NULL || !wanted) { free(done); free(bytes); }
    if (state != PHONE_MORE) free_call(call);
}

static void answer(
    PhoneCall *call, PhoneState state, const char *const *values, size_t count, const uint8_t *body, size_t body_length) {
    size_t length = 4u + body_length;
    for (size_t i = 0u; i < count; i += 1u) length += 4u + strlen(values[i]);
    uint8_t *bytes = malloc(length);
    if (bytes != NULL) {
        uint8_t *out = write_u32(bytes, count);
        for (size_t i = 0u; i < count; i += 1u) {
            size_t size = strlen(values[i]);
            out = write_u32(out, size);
            memcpy(out, values[i], size);
            out += size;
        }
        if (body_length > 0u) memcpy(out, body, body_length);
    }
    phone_reply_packed(call, state, bytes, length);
}

void phone_reply(PhoneCall *call, const char *const *values, size_t count, const uint8_t *body, size_t body_length) {
    answer(call, PHONE_DONE, values, count, body, body_length);
}

void phone_send(PhoneCall *call, const char *const *values, size_t count, const uint8_t *body, size_t body_length) {
    answer(call, PHONE_MORE, values, count, body, body_length);
}

void phone_fail(PhoneCall *call, const char *reason) {
    answer(call, PHONE_FAILED, (const char *const[]){ reason != NULL ? reason : "failed" }, 1u, NULL, 0u);
}

bool phone_take_reply(uint64_t handle, uint32_t *request, PhoneState *state, uint8_t **bytes, size_t *length) {
    for (;;) {
        pthread_mutex_lock(&g_lock);
        Finished *done = g_first;
        if (done != NULL) {
            g_first = done->next;
            if (g_first == NULL) g_last = NULL;
        }
        pthread_mutex_unlock(&g_lock);
        if (done == NULL) return false;
        bool current = done->handle == handle;
        if (current) {
            *request = done->request;
            *state = done->state;
            *bytes = done->bytes;
            *length = done->length;
        } else {
            free(done->bytes);
        }
        free(done);
        if (current) return true;
    }
}

static int on_wake(int fd, int events, void *data) {
    (void)events;
    (void)data;
    uint64_t count;
    (void)read(fd, &count, sizeof(count));
    pthread_mutex_lock(&g_lock);
    UiWork *item = g_work_first;
    g_work_first = g_work_last = NULL;
    pthread_mutex_unlock(&g_lock);
    while (item != NULL) {
        UiWork *next = item->next;
        item->work(item->data);
        free(item);
        item = next;
    }
    g_ready();
    return 1; // Keep listening.
}

void phone_on_replies(ANativeActivity *activity, void (*ready)(void)) {
    g_vm = activity->vm;
    if (activity->internalDataPath != NULL) snprintf(g_files_folder, sizeof(g_files_folder), "%s", activity->internalDataPath);
    g_ready = ready;
    if (g_wake >= 0) return; // The UI thread and its looper outlive every activity.
    int wake = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    if (wake < 0 || ALooper_addFd(ALooper_forThread(), wake, ALOOPER_POLL_CALLBACK, ALOOPER_EVENT_INPUT, on_wake, NULL) != 1) {
        PHONE_LOG("can't listen for replies");
        if (wake >= 0) close(wake);
        return;
    }
    pthread_mutex_lock(&g_lock);
    g_wake = wake;
    pthread_mutex_unlock(&g_lock);
}

static void *run_work(void *data) {
    PhoneCall *call = data;
    JNIEnv *env = NULL;
    if ((*g_vm)->AttachCurrentThread(g_vm, &env, NULL) != JNI_OK) {
        phone_fail(call, "can't attach to the Java VM");
        return NULL;
    }
    call->work(env, call);
    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    (*g_vm)->DetachCurrentThread(g_vm);
    return NULL;
}

void phone_in_background(PhoneCall *call, void (*work)(JNIEnv *env, PhoneCall *call)) {
    call->work = work;
    pthread_t thread;
    if (pthread_create(&thread, NULL, run_work, call) == 0) pthread_detach(thread);
    else phone_fail(call, "can't start a thread");
}

void phone_start(uint64_t handle, uint32_t request, const uint8_t *service, size_t service_length,
    const uint8_t *args, size_t args_length, const uint8_t *body, size_t body_length) {
    PhoneCall *call = calloc(1u, sizeof(*call));
    char *name = copy_text(service, service_length);
    if (call == NULL || name == NULL) {
        PHONE_LOG("out of memory starting request %u", request);
        free(call);
        free(name);
        return;
    }
    call->handle = handle;
    call->request = request;
    unpack_args(call, args, args_length);
    if (body_length > 0u) {
        call->body = (uint8_t *)copy_text(body, body_length);
        call->body_length = call->body != NULL ? body_length : 0u;
    }
    PhoneService run = NULL;
    for (Registration *entry = g_services; entry != NULL && run == NULL; entry = entry->next) {
        if (strcmp(entry->name, name) == 0) run = entry->service;
    }
    if (strcmp(name, "cancel") == 0) {
        cancel_calls(handle, (uint32_t)strtoul(phone_arg(call, 0u), NULL, 10));
        phone_reply(call, NULL, 0u, NULL, 0u);
    } else if (run != NULL) {
        run(call);
    } else {
        phone_java_start(call, name, args, args_length);
    }
    free(name);
}
