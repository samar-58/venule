// Hot reload for Android, packaged only by `venule dev` in place of the app's library. It opens the newest
// build from the app's files/dev folder, passes the activity to it, and restarts the activity whenever
// `venule dev` pushes another. The file `current` there names the build to run. The app's saved state
// carries over because the activity goes through its normal pause and create.
#include <android/log.h>
#include <android/looper.h>
#include <android/native_activity.h>
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
#include <sys/inotify.h>
#include <unistd.h>

#define DEV_LOG(...) __android_log_print(ANDROID_LOG_ERROR, "VenuleDev", __VA_ARGS__)

static ANativeActivity *g_activity;
static void (*g_destroy)(ANativeActivity *activity);
static int g_watch = -1;

static void on_destroy(ANativeActivity *activity) {
    if (activity == g_activity) g_activity = NULL;
    if (g_destroy != NULL) g_destroy(activity);
}

static int on_new_build(int fd, int events, void *data) {
    (void)events;
    (void)data;
    char changes[4096];
    if (read(fd, changes, sizeof(changes)) <= 0 || g_activity == NULL) return 1;
    JNIEnv *env = g_activity->env;
    jclass type = (*env)->GetObjectClass(env, g_activity->clazz);
    jmethodID recreate = (*env)->GetMethodID(env, type, "recreate", "()V");
    if (recreate != NULL) (*env)->CallVoidMethod(env, g_activity->clazz, recreate);
    if ((*env)->ExceptionCheck(env)) (*env)->ExceptionClear(env);
    (*env)->DeleteLocalRef(env, type);
    return 1;
}

static void *open_current(const char *folder) {
    char path[512], name[128] = "";
    snprintf(path, sizeof(path), "%s/current", folder);
    FILE *file = fopen(path, "r");
    if (file == NULL || fgets(name, sizeof(name), file) == NULL) {
        DEV_LOG("no build in %s; start the app with `venule dev`", folder);
        if (file != NULL) fclose(file);
        return NULL;
    }
    fclose(file);
    name[strcspn(name, "\r\n")] = '\0';
    snprintf(path, sizeof(path), "%s/%s", folder, name);
    void *build = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (build == NULL) DEV_LOG("%s", dlerror());
    return build;
}

__attribute__((visibility("default")))
void ANativeActivity_onCreate(ANativeActivity *activity, void *saved, size_t saved_size) {
    char folder[384];
    snprintf(folder, sizeof(folder), "%s/dev", activity->internalDataPath);
    void *build = open_current(folder);
    ANativeActivity_createFunc *create = build != NULL
        ? (ANativeActivity_createFunc *)dlsym(build, "ANativeActivity_onCreate") : NULL;
    if (create == NULL) { ANativeActivity_finish(activity); return; }
    create(activity, saved, saved_size);
    g_activity = activity;
    g_destroy = activity->callbacks->onDestroy;
    activity->callbacks->onDestroy = on_destroy;

    if (g_watch >= 0) return;
    g_watch = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (g_watch < 0 || inotify_add_watch(g_watch, folder, IN_MOVED_TO) < 0 ||
        ALooper_addFd(ALooper_forThread(), g_watch, ALOOPER_POLL_CALLBACK, ALOOPER_EVENT_INPUT, on_new_build, NULL) != 1) {
        DEV_LOG("can't watch %s for new builds", folder);
    }
}
