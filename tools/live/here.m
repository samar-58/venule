// For pretend_phone: calls the app's code in this process.
#import <dlfcn.h>
#import <stdio.h>
#import <stdlib.h>
#import <stdint.h>
#import <stdbool.h>
#import <stddef.h>
static void *code;
void hereLoad(const char *path) { if (!(code = dlopen(path, RTLD_NOW))) { fprintf(stderr, "%s\n", dlerror()); exit(1); } }
#define THERE(result, name, types, ...) result name types { return ((result (*) types)dlsym(code, #name))(__VA_ARGS__); }
#pragma clang diagnostic ignored "-Wmissing-prototypes"
__attribute__((visibility("hidden"))) THERE(uint64_t, blood_ios_open, (const uint8_t *p, size_t n), p, n)
__attribute__((visibility("hidden"))) THERE(bool, blood_ios_close, (uint64_t h), h)
__attribute__((visibility("hidden"))) THERE(uint32_t, blood_ios_event, (uint64_t h, uint32_t k, uint32_t m, int32_t a, int32_t b, uint64_t t, bool r, const uint8_t *p, size_t n), h, k, m, a, b, t, r, p, n)
__attribute__((visibility("hidden"))) THERE(uint64_t, blood_ios_snapshot, (uint64_t h, uint8_t *p, size_t n), h, p, n)
__attribute__((visibility("hidden"))) THERE(int32_t, blood_last_trap_code, (void))
__attribute__((visibility("hidden"))) THERE(const char *, blood_last_trap_msg, (void))
