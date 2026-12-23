#!/bin/sh
set -eu

# Build the UIKit adapter against the exact ui package selected by Blood. The
# renderer and host ABI stay in that package. The app/archive modes also build
# the checked-in Blood entrypoint for the iOS simulator.

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
mode=${1:-check}

find_ui_package() {
    if [ -n "${BLOOD_UI_PACKAGE:-}" ]; then
        printf '%s\n' "$BLOOD_UI_PACKAGE"
        return 0
    fi

    candidates="$root/.blood/pkgs"
    if git_common=$(git -C "$root" rev-parse --git-common-dir 2>/dev/null); then
        case "$git_common" in
            /*) ;;
            *) git_common="$root/$git_common" ;;
        esac
        common_blood="$(dirname "$git_common")/.blood/pkgs"
    else
        common_blood=""
    fi

    for candidate in "$candidates" "$common_blood"; do
        [ -d "$candidate" ] || continue
        match=$(find "$candidate" -type f -path '*/ios/surface.blood' -print -quit 2>/dev/null || true)
        if [ -n "$match" ]; then
            dirname "$(dirname "$match")"
            return 0
        fi
    done
    return 1
}

ui_package=$(find_ui_package || true)
if [ -z "$ui_package" ]; then
    echo "Blood ui package not found. Run a pinned Blood build first or set BLOOD_UI_PACKAGE." >&2
    exit 2
fi

for required in \
    "$ui_package/ios/surface.blood" \
    "$ui_package/mac/ui_abi.h" \
    "$ui_package/mac/metal_mac.m" \
    "$root/ios/BloodViewController.m"; do
    [ -f "$required" ] || {
        echo "Missing pinned Blood host input: $required" >&2
        exit 2
    }
done

sdk=iphonesimulator
target=${BLOOD_IOS_TARGET:-arm64-apple-ios17.0-simulator}
clang_args="-std=c23 -fobjc-arc -Wall -Wextra -Werror -target $target"
frameworks="-framework UIKit -framework Foundation -framework CoreFoundation -framework Metal -framework QuartzCore -framework CoreText -framework CoreGraphics -framework ImageIO -framework UniformTypeIdentifiers -framework CoreVideo -framework IOSurface"

build_archive() {
    out=$1
    compiler=${BLOOD_BIN:-}
    if [ -z "$compiler" ]; then
        echo "BLOOD_BIN must point at the pinned Blood compiler for archive/app builds." >&2
        exit 2
    fi
    [ -x "$compiler" ] || {
        echo "Blood compiler is not executable: $compiler" >&2
        exit 2
    }
    mkdir -p "$out"
    "$compiler" --json check >/dev/null
    "$compiler" --json build --frozen --emit staticlib --target "$target" \
        --emit-header "$out/BloodApp.h" -o "$out/libblood_mobile.a" >/dev/null
}

case "$mode" in
    check)
        tmp=$(mktemp -d "${TMPDIR:-/tmp}/blood-mobile-ios.XXXXXX")
        trap 'rm -rf "$tmp"' EXIT HUP INT TERM
        cat > "$tmp/BloodApp.h" <<'EOF_HEADER'
#include <stdbool.h>
#include <stdint.h>
uint64_t blood_ios_open(const void *snapshot, uint64_t snapshot_len);
bool blood_ios_close(uint64_t handle);
uint32_t blood_ios_event(uint64_t handle, uint32_t kind, uint32_t mods, int32_t a, int32_t b,
                         uint64_t now_ns, bool reduce_motion, const void *text, uint64_t text_len);
uint64_t blood_ios_snapshot(uint64_t handle, void *out, uint64_t capacity);
uint64_t blood_last_trap_code(void);
const char *blood_last_trap_msg(void);
EOF_HEADER
        cat > "$tmp/ios_host_check.m" <<'EOF_CHECK'
#include <stdbool.h>
#include <stdint.h>
uint64_t blood_ios_open(const void *p, uint64_t n) { (void)p; (void)n; return 1; }
bool blood_ios_close(uint64_t h) { (void)h; return true; }
uint32_t blood_ios_event(uint64_t h, uint32_t k, uint32_t m, int32_t a, int32_t b,
                         uint64_t now, bool reduce_motion, const void *t, uint64_t tn) {
    (void)h; (void)k; (void)m; (void)a; (void)b; (void)now; (void)reduce_motion; (void)t; (void)tn;
    return 0;
}
uint64_t blood_ios_snapshot(uint64_t h, void *out, uint64_t cap) { (void)h; (void)out; (void)cap; return 0; }
uint64_t blood_last_trap_code(void) { return 0; }
const char *blood_last_trap_msg(void) { return ""; }
int main(void) { return 0; }
EOF_CHECK
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang $clang_args \
            -I "$tmp" -I "$ui_package" -I "$ui_package/mac" \
            "$tmp/ios_host_check.m" "$root/ios/BloodViewController.m" "$ui_package/mac/metal_mac.m" \
            $frameworks -o "$tmp/blood-mobile-ios-host-check"
        file "$tmp/blood-mobile-ios-host-check"
        ;;
    archive)
        out=${2:-"$root/build/ios"}
        build_archive "$out"
        file "$out/libblood_mobile.a"
        printf '%s\n' "$out/libblood_mobile.a"
        ;;
    app)
        out=${2:-"$root/build/ios"}
        build_archive "$out"
        tmp=$(mktemp -d "${TMPDIR:-/tmp}/blood-mobile-ios-app.XXXXXX")
        trap 'rm -rf "$tmp"' EXIT HUP INT TERM
        cat > "$tmp/android_stub.c" <<'EOF_STUB'
#include <stdint.h>
/* Blood 0.0.19 emits the Android loader export in a multi-platform archive. */
void blood_android_native_activity_on_create(uint8_t *activity, uint8_t *saved_state, uint64_t saved_state_size) {
    (void)activity; (void)saved_state; (void)saved_state_size;
}
EOF_STUB
        SDK=$(xcrun --sdk "$sdk" --show-sdk-path)
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang $clang_args -I "$out" -I "$root/ios" -I "$ui_package" -I "$ui_package/mac" \
            -c "$root/ios/main.m" -o "$tmp/main.o"
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang $clang_args -I "$out" -I "$root/ios" -I "$ui_package" -I "$ui_package/mac" \
            -c "$root/ios/BloodViewController.m" -o "$tmp/BloodViewController.o"
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang $clang_args -I "$out" -I "$root/ios" -I "$ui_package" -I "$ui_package/mac" \
            -c "$ui_package/mac/metal_mac.m" -o "$tmp/metal_mac.o"
        xcrun --sdk "$sdk" clang -target "$target" -isysroot "$SDK" -c "$tmp/android_stub.c" -o "$tmp/android_stub.o"
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang -target "$target" -isysroot "$SDK" \
            "$tmp/main.o" "$tmp/BloodViewController.o" "$tmp/metal_mac.o" "$tmp/android_stub.o" \
            "$out/libblood_mobile.a" $frameworks -o "$tmp/BloodMobile"
        app="$out/BloodMobile.app"
        rm -rf "$app"
        mkdir -p "$app"
        cp "$tmp/BloodMobile" "$app/BloodMobile"
        cp "$root/ios/Info.plist" "$app/Info.plist"
        file "$app/BloodMobile"
        printf '%s\n' "$app"
        ;;
    objects)
        out=${2:-"$root/build/ios"}
        mkdir -p "$out"
        : "${BLOOD_APP_HEADER:?set BLOOD_APP_HEADER to the pinned Blood-generated header}"
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang $clang_args \
            -I "$(dirname "$BLOOD_APP_HEADER")" -I "$ui_package" -I "$ui_package/mac" \
            -c "$root/ios/BloodViewController.m" -o "$out/BloodViewController.o"
        echo "$out/BloodViewController.o"
        ;;
    *)
        echo "usage: $0 [check|archive [output-directory]|app [output-directory]|objects [output-directory]]" >&2
        exit 64
        ;;
esac
