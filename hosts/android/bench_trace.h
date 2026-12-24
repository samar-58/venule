// Opt-in protocol-1 host benchmark trace emitter for Android NativeActivity hosts.
// Emits VENULE_BENCH_META / VENULE_BENCH_EVENT lines using CLOCK_MONOTONIC and
// /proc/self/statm resident memory without adding or duplicating any renderer.
#pragma once

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include <inttypes.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#ifdef __ANDROID__
#include <android/log.h>
#endif

#define VENULE_BENCH_ANDROID_LOG_TAG "VenuleBench"

typedef struct VenuleBenchAndroidTrace {
    FILE *file;
    bool enabled;
    bool log_enabled;
    bool launched;
    bool resumed;
    uint64_t launch_at_us;
    uint64_t last_at_us;
    uint64_t last_presented_us;
} VenuleBenchAndroidTrace;

static inline uint64_t venule_bench_android_now_us(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0 || ts.tv_sec < 0 || ts.tv_nsec < 0) {
        return 0uLL;
    }
    return (uint64_t)ts.tv_sec * 1000000uLL + (uint64_t)ts.tv_nsec / 1000uLL;
}

static inline uint64_t venule_bench_android_rss_bytes(void) {
    FILE *f = fopen("/proc/self/statm", "r");
    if (f == NULL) return 0uLL;
    unsigned long size_pages = 0ul;
    unsigned long rss_pages = 0ul;
    int matched = fscanf(f, "%lu %lu", &size_pages, &rss_pages);
    fclose(f);
    (void)size_pages;
    if (matched != 2 || rss_pages == 0ul) return 0uLL;
    long page_size = sysconf(_SC_PAGESIZE);
    if (page_size <= 0L) return 0uLL;
    return (uint64_t)rss_pages * (uint64_t)page_size;
}

static inline void venule_bench_android_emit_line(const VenuleBenchAndroidTrace *trace, const char *line) {
    if (trace == NULL || !trace->enabled || line == NULL) return;
    if (trace->file != NULL) {
        fprintf(trace->file, "%s\n", line);
        fflush(trace->file);
    }
    if (trace->log_enabled) {
#ifdef __ANDROID__
        __android_log_print(ANDROID_LOG_INFO, VENULE_BENCH_ANDROID_LOG_TAG, "%s", line);
#else
        fprintf(stderr, "%s\n", line);
#endif
    }
}

static inline uint64_t venule_bench_android_next_us(VenuleBenchAndroidTrace *trace, uint64_t raw_us) {
    uint64_t at_us = raw_us < trace->last_at_us ? trace->last_at_us : raw_us;
    trace->last_at_us = at_us;
    return at_us;
}

static inline void venule_bench_android_json_escape(const char *src, char *dst, size_t dst_cap) {
    if (dst_cap == 0u) return;
    size_t out = 0u;
    const char *p = src != NULL ? src : "";
    while (*p != '\0' && out + 2u < dst_cap) {
        unsigned char c = (unsigned char)*p++;
        if (c == '"' || c == '\\') {
            dst[out++] = '\\';
            dst[out++] = (char)c;
        } else if (c >= 0x20u && c != 0x7Fu) {
            dst[out++] = (char)c;
        }
    }
    dst[out] = '\0';
}

static inline void venule_bench_android_init(VenuleBenchAndroidTrace *trace) {
    if (trace == NULL) return;
    memset(trace, 0, sizeof(*trace));
    const char *path = getenv("VENULE_BENCH_TRACE_PATH");
    const char *flag = getenv("VENULE_BENCH_TRACE");
    bool wants_log = flag != NULL && (strcmp(flag, "1") == 0 || strcmp(flag, "log") == 0 || strcmp(flag, "true") == 0);
    if (path != NULL && path[0] != '\0') {
        trace->file = fopen(path, "a");
    }
    trace->log_enabled = wants_log;
    if (trace->file != NULL || trace->log_enabled) {
        trace->enabled = true;
        trace->launch_at_us = venule_bench_android_now_us();
    }
}

static inline void venule_bench_android_emit_launch(
    VenuleBenchAndroidTrace *trace,
    bool is_emulator,
    const char *device,
    const char *os_version,
    const char *app,
    uint64_t frame_budget_us) {
    if (trace == NULL || !trace->enabled || trace->launched) return;
    char dev_esc[128];
    char os_esc[64];
    char app_esc[128];
    venule_bench_android_json_escape(device != NULL && device[0] != '\0' ? device : "Android", dev_esc, sizeof(dev_esc));
    venule_bench_android_json_escape(os_version != NULL && os_version[0] != '\0' ? os_version : "unknown", os_esc, sizeof(os_esc));
    venule_bench_android_json_escape(app != NULL && app[0] != '\0' ? app : "dev.venule.counter", app_esc, sizeof(app_esc));

    time_t now = time(NULL);
    struct tm utc;
    char utc_buf[32] = "1970-01-01T00:00:00Z";
    if (gmtime_r(&now, &utc) != NULL) {
        (void)strftime(utc_buf, sizeof(utc_buf), "%Y-%m-%dT%H:%M:%SZ", &utc);
    }

    const char *source = is_emulator ? "simulator" : "device";
#ifdef NDEBUG
    const char *build_mode = "release";
#else
    const char *build_mode = "debug";
#endif
    uint64_t budget = frame_budget_us > 0uLL ? frame_budget_us : 16667uLL;

    char meta[768];
    int n = snprintf(
        meta,
        sizeof(meta),
        "VENULE_BENCH_META {\"protocol\":1,\"source\":\"%s\",\"frame_budget_us\":%" PRIu64
        ",\"capture\":{\"platform\":\"android\",\"device\":\"%s\",\"os_version\":\"%s\","
        "\"app\":\"%s\",\"build_mode\":\"%s\",\"clock\":\"clock_monotonic\",\"captured_at\":\"%s\"}}",
        source,
        budget,
        dev_esc,
        os_esc,
        app_esc,
        build_mode,
        utc_buf);
    if (n > 0 && (size_t)n < sizeof(meta)) {
        venule_bench_android_emit_line(trace, meta);
    }

    trace->last_at_us = trace->launch_at_us;
    trace->last_presented_us = trace->launch_at_us;
    trace->launched = true;

    char ev[128];
    snprintf(ev, sizeof(ev), "VENULE_BENCH_EVENT {\"kind\":\"launch\",\"at_us\":%" PRIu64 "}", trace->launch_at_us);
    venule_bench_android_emit_line(trace, ev);
}

static inline void venule_bench_android_record_resume(VenuleBenchAndroidTrace *trace) {
    if (trace == NULL || !trace->enabled || !trace->launched || trace->resumed) return;
    uint64_t at_us = venule_bench_android_next_us(trace, venule_bench_android_now_us());
    trace->resumed = true;
    char ev[128];
    snprintf(ev, sizeof(ev), "VENULE_BENCH_EVENT {\"kind\":\"resume\",\"at_us\":%" PRIu64 "}", at_us);
    venule_bench_android_emit_line(trace, ev);
}

static inline void venule_bench_android_record_suspend(VenuleBenchAndroidTrace *trace) {
    if (trace == NULL || !trace->enabled || !trace->resumed) return;
    uint64_t at_us = venule_bench_android_next_us(trace, venule_bench_android_now_us());
    trace->resumed = false;
    char ev[128];
    snprintf(ev, sizeof(ev), "VENULE_BENCH_EVENT {\"kind\":\"suspend\",\"at_us\":%" PRIu64 "}", at_us);
    venule_bench_android_emit_line(trace, ev);
}

static inline void venule_bench_android_record_input(VenuleBenchAndroidTrace *trace) {
    if (trace == NULL || !trace->enabled || !trace->resumed) return;
    uint64_t at_us = venule_bench_android_next_us(trace, venule_bench_android_now_us());
    char ev[128];
    snprintf(ev, sizeof(ev), "VENULE_BENCH_EVENT {\"kind\":\"input\",\"at_us\":%" PRIu64 "}", at_us);
    venule_bench_android_emit_line(trace, ev);
}

static inline void venule_bench_android_record_frame(
    VenuleBenchAndroidTrace *trace,
    uint64_t start_us,
    uint64_t end_us) {
    if (trace == NULL || !trace->enabled || !trace->resumed) return;
    uint64_t at_us = venule_bench_android_next_us(trace, start_us);
    uint64_t presented_us = end_us < at_us ? at_us : end_us;
    if (presented_us < trace->last_presented_us) presented_us = trace->last_presented_us;
    trace->last_presented_us = presented_us;

    char ev[192];
    snprintf(
        ev,
        sizeof(ev),
        "VENULE_BENCH_EVENT {\"kind\":\"frame\",\"at_us\":%" PRIu64 ",\"presented_us\":%" PRIu64 "}",
        at_us,
        presented_us);
    venule_bench_android_emit_line(trace, ev);

    uint64_t rss = venule_bench_android_rss_bytes();
    if (rss > 0uLL) {
        uint64_t mem_at_us = venule_bench_android_next_us(trace, venule_bench_android_now_us());
        snprintf(
            ev,
            sizeof(ev),
            "VENULE_BENCH_EVENT {\"kind\":\"memory\",\"at_us\":%" PRIu64 ",\"bytes\":%" PRIu64 "}",
            mem_at_us,
            rss);
        venule_bench_android_emit_line(trace, ev);
    }
}

static inline void venule_bench_android_close(VenuleBenchAndroidTrace *trace) {
    if (trace == NULL) return;
    venule_bench_android_record_suspend(trace);
    if (trace->file != NULL) {
        fflush(trace->file);
        fclose(trace->file);
        trace->file = NULL;
    }
    trace->enabled = false;
}
