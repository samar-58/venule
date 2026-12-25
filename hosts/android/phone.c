#include "phone.h"

#include <android/log.h>
#include <android/looper.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <unistd.h>

#define PHONE_LOG(...) __android_log_print(ANDROID_LOG_ERROR, "VenulePhone", __VA_ARGS__)
// Slow downloads can hold a worker for a minute each, so there have to be enough for storage and pictures too.
#define PHONE_WORKER_COUNT 32u

typedef struct Registration {
    const char *name;
    PhoneService service;
    struct Registration *next;
} Registration;

struct PhoneCall {
    uint64_t id; // Monotonic non-zero handle; safe to pass across JNI.
    uint64_t handle;
    uint32_t request;
    char **args;
    size_t arg_count;
    uint8_t *body;
    size_t body_length;
    void (*cancel)(PhoneCall *call);
    uint32_t refs;     // 1 while active in g_active_calls, +1 while a cancel callback is running.
    bool finished;     // Set once a terminal reply or abandon has removed it from g_active_calls.
    bool java_owned;   // Handed to dev.venule.Native.
    bool busy;         // Answers by itself, soon. See phone_is_busy.
    bool is_sound;
    PhoneCall *next;   // Linked in g_active_calls, guarded by g_lock.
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

typedef struct BgJob {
    PhoneCall *call;
    void (*work)(JNIEnv *env, PhoneCall *call);
    struct BgJob *next;
} BgJob;

static Registration *g_services;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static Finished *g_first, *g_last; // Guarded by g_lock, as are g_work_first, g_work_last, g_active_calls and g_wake.
static UiWork *g_work_first, *g_work_last;
static PhoneCall *g_active_calls;
static uint64_t g_next_call_id;
static char g_files_folder[512];
static int g_wake = -1;
static void (*g_ready)(void);
static JavaVM *g_vm;

// Bounded background worker pool: each worker attaches to the JVM once and reuses its JNIEnv.
static pthread_mutex_t g_bg_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_bg_cond = PTHREAD_COND_INITIALIZER;
static BgJob *g_bg_first, *g_bg_last;
static size_t g_workers_started;
static size_t g_workers_busy;
static size_t g_jobs_waiting; // In the queue, not yet taken by a worker.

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

/// The same as on iOS: see isBusy in ios/PhoneServices.m.
static bool answers_soon(const char *service) {
    static const char *const k_quick[] = { "storage", "http.", "database.", "transfers.", "background.", "notifications.", "image.", "sound.play_background" };
    if (strstr(service, "watch") != NULL) return false;
    for (size_t i = 0u; i < sizeof(k_quick) / sizeof(*k_quick); i += 1u) {
        if (strncmp(service, k_quick[i], strlen(k_quick[i])) == 0) return true;
    }
    return false;
}

bool phone_is_busy(uint64_t handle) {
    bool busy = false;
    pthread_mutex_lock(&g_lock);
    for (PhoneCall *call = g_active_calls; call != NULL; call = call->next) busy = busy || (call->busy && call->handle == handle);
    pthread_mutex_unlock(&g_lock);
    return busy;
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

static PhoneCall *find_active_locked(uint64_t call_id) {
    if (call_id == 0u) return NULL;
    for (PhoneCall *call = g_active_calls; call != NULL; call = call->next) {
        if (call->id == call_id) return call;
    }
    return NULL;
}

static void unlink_active_locked(PhoneCall *call) {
    for (PhoneCall **at = &g_active_calls; *at != NULL; at = &(*at)->next) {
        if (*at == call) {
            *at = call->next;
            call->next = NULL;
            return;
        }
    }
}

uint64_t phone_call_id(const PhoneCall *call) { return call != NULL ? call->id : 0u; }
uint32_t phone_call_request(const PhoneCall *call) { return call->request; }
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
    if (call == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (!call->finished) call->cancel = cancel;
    pthread_mutex_unlock(&g_lock);
}

void phone_mark_java_owned(PhoneCall *call) {
    if (call == NULL) return;
    pthread_mutex_lock(&g_lock);
    if (!call->finished) call->java_owned = true;
    pthread_mutex_unlock(&g_lock);
}

void phone_abandon_java_calls(void) {
    PhoneCall *to_free = NULL;
    pthread_mutex_lock(&g_lock);
    PhoneCall **at = &g_active_calls;
    while (*at != NULL) {
        PhoneCall *call = *at;
        if (!call->java_owned) {
            at = &call->next;
            continue;
        }
        *at = call->next;
        call->next = NULL;
        call->finished = true;
        call->cancel = NULL;
        call->java_owned = false;
        if (call->refs > 0u) call->refs -= 1u;
        if (call->refs == 0u) {
            call->next = to_free;
            to_free = call;
        }
    }
    pthread_mutex_unlock(&g_lock);
    while (to_free != NULL) {
        PhoneCall *next = to_free->next;
        free_call(to_free);
        to_free = next;
    }
}

/// Cancels the calls of `handle`, or just one of them when `request` isn't 0.
static void cancel_calls(uint64_t handle, uint32_t request) {
    for (;;) {
        pthread_mutex_lock(&g_lock);
        PhoneCall *call = g_active_calls;
        while (call != NULL && (call->cancel == NULL || call->handle != handle || (request != 0u && call->request != request))) {
            call = call->next;
        }
        void (*cancel)(PhoneCall *) = call != NULL ? call->cancel : NULL;
        if (call != NULL) {
            call->cancel = NULL; // Only once.
            call->refs += 1u;    // Keep `call` alive even if a worker finishes it concurrently.
        }
        pthread_mutex_unlock(&g_lock);
        if (cancel == NULL) return;
        cancel(call);
        pthread_mutex_lock(&g_lock);
        bool should_free = false;
        if (call->refs > 0u) {
            call->refs -= 1u;
            should_free = call->refs == 0u;
        }
        pthread_mutex_unlock(&g_lock);
        if (should_free) free_call(call);
    }
}

void phone_close(uint64_t handle) { cancel_calls(handle, 0u); }

/// Answers "cancelled" for a call that has no way to stop. Its work goes on, and what comes of it is dropped.
static void give_up_on(uint64_t handle, uint32_t request) {
    PhoneCall *answered = calloc(1u, sizeof(*answered));
    if (answered == NULL) return;
    *answered = (PhoneCall){ .handle = handle, .request = request, .refs = 1u };
    pthread_mutex_lock(&g_lock);
    PhoneCall *call = g_active_calls;
    while (call != NULL && (call->handle != handle || call->request != request || call->java_owned)) call = call->next;
    if (call != NULL) call->request = 0u; // Those get no answer.
    pthread_mutex_unlock(&g_lock);
    if (call != NULL) phone_fail(answered, "cancelled"); else free(answered);
}

/// Delivers a reply for `call` with `g_lock` already held; unlocks `g_lock` before returning.
static void finish_call_locked(PhoneCall *call, PhoneState state, uint8_t *bytes, size_t length) {
    if (call == NULL || call->finished) {
        pthread_mutex_unlock(&g_lock);
        free(bytes);
        return;
    }

    uint64_t handle = call->handle;
    uint32_t request = call->request;
    bool wanted = request != 0u; // The host's own requests have the id 0 and get no answer.
    Finished *done = wanted && bytes != NULL ? malloc(sizeof(*done)) : NULL;
    if (wanted && (done == NULL || bytes == NULL)) {
        PHONE_LOG("out of memory answering request %u", request);
    } else if (done != NULL) {
        *done = (Finished){ .handle = handle, .request = request, .state = state, .bytes = bytes, .length = length };
        if (g_last != NULL) g_last->next = done; else g_first = done;
        g_last = done;
        wake_ui_thread();
    }

    bool should_free = false;
    if (state == PHONE_MORE) {
        call->busy = call->busy && !call->is_sound; // It plays now, and that keeps the app running by itself.
    } else {
        call->finished = true;
        call->cancel = NULL;
        call->java_owned = false;
        unlink_active_locked(call);
        if (call->refs > 0u) call->refs -= 1u;
        should_free = call->refs == 0u;
    }
    pthread_mutex_unlock(&g_lock);

    if (done == NULL) free(bytes);
    if (should_free) free_call(call);
}

void phone_reply_packed(PhoneCall *call, PhoneState state, uint8_t *bytes, size_t length) {
    pthread_mutex_lock(&g_lock);
    finish_call_locked(call, state, bytes, length);
}

void phone_reply_by_id(uint64_t call_id, PhoneState state, uint8_t *bytes, size_t length) {
    pthread_mutex_lock(&g_lock);
    PhoneCall *call = find_active_locked(call_id);
    finish_call_locked(call, state, bytes, length);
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

JNIEnv *phone_env(void) {
    JNIEnv *env = NULL;
    return g_vm != NULL && (*g_vm)->GetEnv(g_vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK ? env : NULL;
}

void phone_prepare(JavaVM *vm, const char *folder, void (*ready)(void)) {
    g_vm = vm;
    if (folder != NULL) snprintf(g_files_folder, sizeof(g_files_folder), "%s", folder);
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

static void *worker_main(void *unused) {
    (void)unused;
    JNIEnv *env = NULL;
    JavaVM *vm = g_vm;
    if (vm == NULL || (*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) {
        BgJob *orphaned = NULL;
        pthread_mutex_lock(&g_bg_lock);
        if (g_workers_started > 0u) g_workers_started -= 1u;
        if (g_workers_started == 0u) {
            orphaned = g_bg_first;
            g_bg_first = g_bg_last = NULL;
            g_jobs_waiting = 0u;
        }
        pthread_mutex_unlock(&g_bg_lock);
        while (orphaned != NULL) {
            BgJob *next = orphaned->next;
            phone_fail(orphaned->call, "can't attach to the Java VM");
            free(orphaned);
            orphaned = next;
        }
        return NULL;
    }

    for (;;) {
        pthread_mutex_lock(&g_bg_lock);
        while (g_bg_first == NULL) pthread_cond_wait(&g_bg_cond, &g_bg_lock);
        BgJob *job = g_bg_first;
        g_bg_first = job->next;
        if (g_bg_first == NULL) g_bg_last = NULL;
        g_jobs_waiting -= 1u;
        g_workers_busy += 1u;
        pthread_mutex_unlock(&g_bg_lock);

        if ((*env)->PushLocalFrame(env, 64) == JNI_OK) {
            job->work(env, job->call);
            if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
            (void)(*env)->PopLocalFrame(env, NULL);
        } else {
            (*env)->ExceptionClear(env);
            phone_fail(job->call, "out of memory");
        }
        free(job);

        pthread_mutex_lock(&g_bg_lock);
        g_workers_busy -= 1u;
        pthread_mutex_unlock(&g_bg_lock);
    }
}

void phone_in_background(PhoneCall *call, void (*work)(JNIEnv *env, PhoneCall *call)) {
    BgJob *job = malloc(sizeof(*job));
    if (job == NULL) {
        phone_fail(call, "out of memory");
        return;
    }
    *job = (BgJob){ .call = call, .work = work };

    pthread_mutex_lock(&g_bg_lock);
    if (g_bg_last != NULL) g_bg_last->next = job; else g_bg_first = job;
    g_bg_last = job;
    g_jobs_waiting += 1u;
    // Several jobs can arrive before any worker wakes up to take the first.
    bool need_worker = g_workers_started < PHONE_WORKER_COUNT && g_workers_busy + g_jobs_waiting > g_workers_started;
    if (need_worker) {
        pthread_t thread;
        if (pthread_create(&thread, NULL, worker_main, NULL) == 0) {
            pthread_detach(thread);
            g_workers_started += 1u;
        }
    }
    bool have_workers = g_workers_started > 0u;
    if (!have_workers) {
        // Remove the job we just enqueued since no worker thread could be created.
        for (BgJob **at = &g_bg_first; *at != NULL; at = &(*at)->next) {
            if (*at == job) {
                *at = job->next;
                if (g_bg_last == job) g_bg_last = NULL;
                g_jobs_waiting -= 1u;
                break;
            }
        }
    } else {
        pthread_cond_signal(&g_bg_cond);
    }
    pthread_mutex_unlock(&g_bg_lock);

    if (!have_workers) {
        free(job);
        phone_fail(call, "can't start a thread");
    }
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
    call->refs = 1u;
    call->busy = answers_soon(name);
    call->is_sound = strncmp(name, "sound.", 6u) == 0;
    unpack_args(call, args, args_length);
    if (body_length > 0u) {
        call->body = (uint8_t *)copy_text(body, body_length);
        call->body_length = call->body != NULL ? body_length : 0u;
    }
    pthread_mutex_lock(&g_lock);
    call->id = ++g_next_call_id;
    call->next = g_active_calls;
    g_active_calls = call;
    pthread_mutex_unlock(&g_lock);

    PhoneService run = NULL;
    for (Registration *entry = g_services; entry != NULL && run == NULL; entry = entry->next) {
        if (strcmp(entry->name, name) == 0) run = entry->service;
    }
    if (strcmp(name, "cancel") == 0) {
        uint32_t unwanted = (uint32_t)strtoul(phone_arg(call, 0u), NULL, 10);
        if (unwanted != 0u) { // An app that has nothing to cancel holds a 0, which below means everything.
            cancel_calls(handle, unwanted);
            give_up_on(handle, unwanted);
        }
        phone_reply(call, NULL, 0u, NULL, 0u);
    } else if (run != NULL) {
        run(call);
    } else {
        phone_java_start(call, name, args, args_length);
    }
    free(name);
}
