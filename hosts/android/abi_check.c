// Static C23 ABI check verifying that Blood's emitted cdylib header matches
// Blood's pinned `pkg/ui/android/AndroidApp.h` contract without redeclaration drift.
#include "AndroidApp.h"

#ifdef BLOOD_EMITTED_HEADER
#include BLOOD_EMITTED_HEADER
#endif

typedef uint64_t (*blood_android_open_fn)(const uint8_t *, size_t);
typedef bool (*blood_android_close_fn)(uint64_t);
typedef uint32_t (*blood_android_event_fn)(
    uint64_t, uint32_t, uint32_t, int32_t, int32_t, uint64_t, bool, const uint8_t *, size_t);
typedef uint64_t (*blood_android_snapshot_fn)(uint64_t, uint8_t *, size_t);
typedef int32_t (*blood_last_trap_code_fn)(void);
typedef const char *(*blood_last_trap_msg_fn)(void);

static const blood_android_open_fn g_check_open = blood_android_open;
static const blood_android_close_fn g_check_close = blood_android_close;
static const blood_android_event_fn g_check_event = blood_android_event;
static const blood_android_snapshot_fn g_check_snapshot = blood_android_snapshot;
static const blood_last_trap_code_fn g_check_trap_code = blood_last_trap_code;
static const blood_last_trap_msg_fn g_check_trap_msg = blood_last_trap_msg;

bool blood_mobile_android_abi_ptrs_nonnull(void) {
    return g_check_open != NULL &&
           g_check_close != NULL &&
           g_check_event != NULL &&
           g_check_snapshot != NULL &&
           g_check_trap_code != NULL &&
           g_check_trap_msg != NULL;
}
