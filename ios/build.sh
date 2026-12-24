#!/bin/sh
set -eu

# Build the UIKit adapter against the exact ui package selected by Blood. The
# renderer and host ABI stay in that package. The app/archive modes also build
# the checked-in Blood entrypoint for the iOS simulator.

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
mode=${1:-check}

find_ui_package() {
    if [ -n "${VENULE_UI_PACKAGE:-}" ]; then
        printf '%s\n' "$VENULE_UI_PACKAGE"
        return 0
    fi

    # package.lock names the exact ui package by content hash. Caches can hold several versions.
    hash=$(awk '/name: "ui"/ { found = 1 } found && /hash: "blake3:/ { sub(/.*blake3:/, ""); sub(/".*/, ""); print; exit }' \
        "$root/package.lock")
    [ -n "$hash" ] || return 1

    common=
    if git_common=$(git -C "$root" rev-parse --git-common-dir 2>/dev/null); then
        case "$git_common" in
            /*) ;;
            *) git_common="$root/$git_common" ;;
        esac
        common="$(dirname "$git_common")/.blood"
    fi

    for cache in "$root/.blood" "$common" "${BLOOD_CACHE:-}" "$HOME/.cache/blood"; do
        if [ -n "$cache" ] && [ -f "$cache/pkgs/$hash/ios/surface.blood" ]; then
            printf '%s\n' "$cache/pkgs/$hash"
            return 0
        fi
    done
    return 1
}

ui_package=$(find_ui_package || true)
if [ -z "$ui_package" ]; then
    echo "Blood ui package not found. Run a pinned Blood build first or set VENULE_UI_PACKAGE." >&2
    exit 2
fi

for required in \
    "$ui_package/ios/surface.blood" \
    "$ui_package/mac/ui_abi.h" \
    "$ui_package/mac/metal_mac.m" \
    "$root/ios/VenuleViewController.m"; do
    [ -f "$required" ] || {
        echo "Missing pinned Blood host input: $required" >&2
        exit 2
    }
done

if [ "$mode" = device ]; then
    sdk=iphoneos
    target=${VENULE_IOS_TARGET:-arm64-apple-ios17.0}
else
    sdk=iphonesimulator
    target=${VENULE_IOS_TARGET:-arm64-apple-ios17.0-simulator}
fi
if [ -n "${VENULE_IOS_RELEASE:-}" ]; then
    blood_mode=--release
    clang_mode="-O2 -DNDEBUG"
else
    blood_mode=
    clang_mode=
fi
case "$mode" in dev|dev-code) blood_mode=--dev ;; esac
clang_args="$clang_mode -std=c23 -fobjc-arc -fmodules -Wall -Wextra -Werror -target $target"
frameworks="-framework UIKit -framework Foundation -framework CoreFoundation -framework Metal -framework QuartzCore -framework CoreText -framework CoreGraphics -framework ImageIO -framework UniformTypeIdentifiers -framework CoreVideo -framework IOSurface -framework AVFoundation -framework CoreLocation -framework PhotosUI -framework Security -framework UserNotifications"

# Hide a command's output unless it fails, so compiler errors reach the caller.
quietly() {
    if ! log=$("$@" 2>&1); then
        printf '%s\n' "$log" >&2
        return 1
    fi
}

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
    # --frozen builds exactly what `check` accepted. Hot reload skips both, which is much faster.
    frozen=
    if [ "$blood_mode" != --dev ]; then
        quietly "$compiler" check
        frozen=--frozen
    fi
    # shellcheck disable=SC2086
    quietly "$compiler" build $frozen $blood_mode --emit staticlib --target "$target" \
        --emit-header "$out/VenuleApp.h" -o "$out/libvenule.a"
}

# Sign a device build with a development identity and a provisioning profile that covers its
# bundle ID. iOS refuses to install unsigned apps; the simulator needs none of this.
sign_app() {
    app=$1
    tmp=$2
    if [ -z "${VENULE_IOS_SIGN_IDENTITY:-}" ] || [ -z "${VENULE_IOS_PROFILE:-}" ]; then
        echo "signed: no (set VENULE_IOS_SIGN_IDENTITY and VENULE_IOS_PROFILE to install on an iPhone)"
        return 0
    fi
    security cms -D -i "$VENULE_IOS_PROFILE" -o "$tmp/profile.plist"
    plutil -extract Entitlements xml1 -o "$tmp/entitlements.plist" "$tmp/profile.plist"
    team=$(plutil -extract TeamIdentifier.0 raw -o - "$tmp/profile.plist")
    bundle_id=$(plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")
    # A wildcard profile grants TEAM.*, but the signature must name the exact app.
    plutil -replace application-identifier -string "$team.$bundle_id" "$tmp/entitlements.plist"
    cp "$VENULE_IOS_PROFILE" "$app/embedded.mobileprovision"
    codesign --force --sign "$VENULE_IOS_SIGN_IDENTITY" --entitlements "$tmp/entitlements.plist" "$app"
    codesign --verify --strict "$app"
    echo "signed: yes"
}

case "$mode" in
    check)
        tmp=$(mktemp -d "${TMPDIR:-/tmp}/venule-ios.XXXXXX")
        trap 'rm -rf "$tmp"' EXIT HUP INT TERM
        cat > "$tmp/VenuleApp.h" <<'EOF_HEADER'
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
            "$tmp/ios_host_check.m" "$root/ios/VenuleViewController.m" "$root"/ios/Phone*.m "$ui_package/mac/metal_mac.m" \
            $frameworks -o "$tmp/venule-ios-host-check"
        file "$tmp/venule-ios-host-check"
        ;;
    archive)
        out=${2:-"$root/build/ios"}
        build_archive "$out"
        file "$out/libvenule.a"
        printf '%s\n' "$out/libvenule.a"
        ;;
    dev-code)
        # Only the Blood code, as a library a running `dev` app can switch to.
        out=${2:?usage: build.sh dev-code <output-directory> <library>}
        build_archive "$out"
        xcrun --sdk "$sdk" clang -target "$target" -isysroot "$(xcrun --sdk "$sdk" --show-sdk-path)" -w \
            -dynamiclib -undefined dynamic_lookup -Wl,-w,-force_load,"$out/libvenule.a" -o "$3"
        ;;
    app|device|dev)
        if [ "$mode" = device ]; then out=${2:-"$root/build/ios-device"}; else out=${2:-"$root/build/ios"}; fi
        blood="$out/libvenule.a"
        if [ "$mode" = dev ]; then blood=; else build_archive "$out"; fi
        tmp=$(mktemp -d "${TMPDIR:-/tmp}/venule-ios-app.XXXXXX")
        trap 'rm -rf "$tmp"' EXIT HUP INT TERM
        cat > "$tmp/android_stub.c" <<'EOF_STUB'
#include <stdint.h>
/* Blood emits the Android loader export in a multi-platform archive. */
void blood_android_native_activity_on_create(uint8_t *activity, uint8_t *saved_state, uint64_t saved_state_size) {
    (void)activity; (void)saved_state; (void)saved_state_size;
}
EOF_STUB
        SDK=$(xcrun --sdk "$sdk" --show-sdk-path)
        # Every ios/Phone*.m registers its own services, so adding a file is enough to ship one.
        objects=
        set -- "$root/ios/main.m" "$root/ios/VenuleViewController.m" "$root"/ios/Phone*.m "$ui_package/mac/metal_mac.m"
        if [ "$mode" = dev ]; then set -- "$@" "$root/ios/VenuleDev.m"; fi
        for source in "$@"; do
            object="$tmp/$(basename "$source" .m).o"
            # shellcheck disable=SC2086
            xcrun --sdk "$sdk" clang $clang_args -I "$out" -I "$root/ios" -I "$ui_package" -I "$ui_package/mac" \
                -c "$source" -o "$object"
            objects="$objects $object"
        done
        xcrun --sdk "$sdk" clang -target "$target" -isysroot "$SDK" -c "$tmp/android_stub.c" -o "$tmp/android_stub.o"
        # The Keychain only serves apps that say who they are. A device build says it in its signature; the
        # simulator reads it from the binary.
        entitlements=
        if [ "$mode" != device ]; then
            bundle_id=${VENULE_IOS_BUNDLE_ID:-$(plutil -extract CFBundleIdentifier raw -o - "$root/ios/Info.plist")}
            plutil -create xml1 "$tmp/simulator.plist"
            plutil -insert application-identifier -string "SIMULATOR.$bundle_id" "$tmp/simulator.plist"
            entitlements="-Wl,-sectcreate,__TEXT,__entitlements,$tmp/simulator.plist"
        fi
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang -target "$target" -isysroot "$SDK" $entitlements \
            $objects "$tmp/android_stub.o" $blood -Wl,-export_dynamic $frameworks -o "$tmp/Venule"
        app="$out/Venule.app"
        rm -rf "$app"
        mkdir -p "$app"
        cp "$tmp/Venule" "$app/Venule"
        cp "$root/ios/Info.plist" "$app/Info.plist"
        # ios/main.m opens the app in a scene, which iOS only does when asked to.
        plutil -extract UIApplicationSceneManifest xml1 -o /dev/null "$app/Info.plist" 2>/dev/null ||
            plutil -insert UIApplicationSceneManifest -json '{"UIApplicationSupportsMultipleScenes":false}' "$app/Info.plist"
        if [ -d "$root/assets" ]; then cp -R "$root/assets" "$app/assets"; fi
        if [ -n "${VENULE_IOS_BUNDLE_ID:-}" ]; then
            plutil -replace CFBundleIdentifier -string "$VENULE_IOS_BUNDLE_ID" "$app/Info.plist"
        fi
        if [ "$mode" = device ]; then
            plutil -insert CFBundleSupportedPlatforms -json '["iPhoneOS"]' "$app/Info.plist"
            sign_app "$app" "$tmp"
        fi
        file "$app/Venule"
        printf '%s\n' "$app"
        ;;
    objects)
        out=${2:-"$root/build/ios"}
        mkdir -p "$out"
        : "${VENULE_APP_HEADER:?set VENULE_APP_HEADER to the pinned Blood-generated header}"
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang $clang_args \
            -I "$(dirname "$VENULE_APP_HEADER")" -I "$ui_package" -I "$ui_package/mac" \
            -c "$root/ios/VenuleViewController.m" -o "$out/VenuleViewController.o"
        echo "$out/VenuleViewController.o"
        ;;
    *)
        echo "usage: $0 [check|archive [output-directory]|app [output-directory]|device [output-directory]|dev [output-directory]|dev-code <output-directory> <library>|objects [output-directory]]" >&2
        exit 64
        ;;
esac
