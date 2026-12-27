// For measuring an app on a real phone, by tools/bench/twin/play.sh. It is only in apps that are built with VENULE_BENCH=1.
//
// VENULE_BENCH_PLAY says what a finger does, in frames of the screen, one step after the other:
//   wait <frames> | drag <x> <from y> <to y> <frames> | tap <x> <y> | memory
// At the end the app says how long each frame took, and when it was seen. A finger here goes the way of a real one from
// `touch:at:time:` on, so everything after UIKit is measured.
#import <Metal/Metal.h>
#import <pthread.h>
#include <mach-o/dyld.h>
#include <mach/mach.h>
#include <sys/resource.h>

typedef struct { double tick, begun, done, waited, seen; } VenuleBenchFrame;
static VenuleBenchFrame venuleBenchFrames[16384];
static int venuleBenchFrameCount;
static BOOL venuleBenchPlays(void) {
    static int plays = -1;
    if (plays < 0) plays = getenv("VENULE_BENCH_PLAY") != NULL;
    return plays && venuleBenchFrameCount < 16384;
}

/// Where the memory is. `images` are those as large as the screen, `graphics` everything else the GPU reads.
static void venuleBenchMemory(void) {
    task_vm_info_data_t info;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count);
    uint64_t images = 0, graphics = 0;
    vm_address_t at = 0;
    vm_size_t length = 0;
    natural_t depth = 0;
    for (;;) {
        vm_region_submap_info_data_64_t region;
        mach_msg_type_number_t size = VM_REGION_SUBMAP_INFO_COUNT_64;
        if (vm_region_recurse_64(mach_task_self(), &at, &length, &depth, (vm_region_recurse_info_t)&region, &size) != KERN_SUCCESS) break;
        if (region.is_submap) { depth++; continue; }
        uint64_t used = (uint64_t)(region.pages_dirtied + region.pages_swapped_out) * vm_page_size;
        if (region.user_tag == VM_MEMORY_IOSURFACE) images += used;
        if (region.user_tag == VM_MEMORY_IOACCELERATOR) graphics += used;
        at += length;
    }
    fprintf(stderr, "PLAY memory all %.1f peak %.1f own %.1f images %.1f graphics %.1f\n", info.phys_footprint / 1e6,
        info.ledger_phys_footprint_peak / 1e6, info.internal / 1e6, images / 1e6, graphics / 1e6);
}
/// All the time its threads have worked, in milliseconds.
static double venuleBenchWorked(void) {
    struct rusage usage;
    getrusage(RUSAGE_SELF, &usage);
    return (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1e3 + (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1e3;
}

/// Looks from another thread whether the finger still moves. When it doesn't, it says if the main thread is busy, and with
/// what (for `atos -l`), or whether iOS has stopped asking for frames, as it does when the screen is off.
static _Atomic double venuleBenchLastStep;
static void venuleBenchWatch(void) {
    thread_t main = pthread_mach_thread_np(pthread_self());
    [NSThread detachNewThreadWithBlock:^{
        for (;;) {
            [NSThread sleepForTimeInterval:1];
            double last = venuleBenchLastStep;
            if (last == 0 || CACurrentMediaTime() - last < 2) continue;
            __block _Atomic int state = -1;
            dispatch_async(dispatch_get_main_queue(), ^{ state = (int)UIApplication.sharedApplication.applicationState; });
            [NSThread sleepForTimeInterval:0.5];
            fprintf(stderr, "PLAY stuck for %.1f s, main thread %s, app state %d (0 active, 1 inactive, 2 background)\n", CACurrentMediaTime() - last, state < 0 ? "busy" : "free", state);
            if (state >= 0) continue;
            uintptr_t found[40]; int count = 0;
            thread_suspend(main);
            arm_thread_state64_t cpu; mach_msg_type_number_t size = ARM_THREAD_STATE64_COUNT;
            if (thread_get_state(main, ARM_THREAD_STATE64, (thread_state_t)&cpu, &size) == KERN_SUCCESS) {
                found[count++] = arm_thread_state64_get_pc(cpu); found[count++] = arm_thread_state64_get_lr(cpu);
                uintptr_t *frame = (uintptr_t *)arm_thread_state64_get_fp(cpu);
                while (frame && count < 40 && ((uintptr_t)frame & 7) == 0) { found[count++] = frame[1] & 0x7fffffffffULL; uintptr_t *next = (uintptr_t *)frame[0]; if (next <= frame) break; frame = next; }
            }
            thread_resume(main);
            fprintf(stderr, "PLAY at load %p:", (void *)_dyld_get_image_header(0));
            for (int i = 0; i < count; i++) fprintf(stderr, " %p", (void *)found[i]);
            fprintf(stderr, "\n");
        }
    }];
}
