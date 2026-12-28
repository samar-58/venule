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

    package="${BLOOD_CACHE_DIR:-$HOME/.cache/blood}/v1/pkgs/$hash"
    if [ -f "$package/ios/surface.blood" ]; then
        printf '%s\n' "$package"
        return 0
    fi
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
    target=${VENULE_IOS_TARGET:-arm64-apple-ios17.4}
else
    sdk=iphonesimulator
    target=${VENULE_IOS_TARGET:-arm64-apple-ios17.4-simulator}
fi
if [ -n "${VENULE_IOS_RELEASE:-}" ]; then
    # Smaller code is as fast here: the same frames and the same time to save, on an iPhone 15 Plus. `z` is slower.
    blood_mode="--release --opt s"
    clang_mode="-O2 -DNDEBUG -g"
elif [ "$mode" = device ]; then
    blood_mode=
    clang_mode="-g"
else
    blood_mode=
    clang_mode=
fi
case "$mode" in dev|dev-code) blood_mode=--dev ;; esac
stage=${VENULE_IOS_STAGE_DIR:-}
# Code for what the app doesn't declare stays out of it. See ios/PhoneServices.h.
without=
if [ -n "$stage" ] && [ -f "$stage/without" ]; then
    without=$(sed -n 's/^\([A-Z][A-Z]*\)$/-DVENULE_WITHOUT_\1=1/p' "$stage/without" | tr '\n' ' ')
fi
if [ -n "${VENULE_BENCH:-}" ]; then without="$without-DVENULE_BENCH=1 "; fi # See ios/VenuleBench.h.
clang_args="$clang_mode $without-std=c23 -fobjc-arc -fmodules -Wall -Wextra -Werror -target $target"
frameworks="-framework UIKit -framework Foundation -framework CoreFoundation -framework Metal -framework QuartzCore -framework CoreText -framework CoreGraphics -framework ImageIO -framework UniformTypeIdentifiers -framework CoreVideo -framework IOSurface -framework AVFoundation -framework CoreLocation -framework PhotosUI -framework Security -framework UserNotifications"

# Hide a command's output unless it fails, so compiler errors reach the caller.
quietly() {
    if ! log=$("$@" 2>&1); then
        printf '%s\n' "$log" >&2
        return 1
    fi
}

# The pinned renderer with our own corrections, as hosts/android/*.patch has for Android. The package stays as it is.
patch_renderer() {
    cp "$ui_package/mac/metal_mac.m" "$1/metal_mac.m"
    chmod u+w "$1/metal_mac.m" # The package cache is read-only.
    quietly patch -s "$1/metal_mac.m" "$root/ios/metal_mac.patch" || {
        echo "ios/metal_mac.patch does not fit the locked ui package." >&2
        exit 1
    }
    # The shaders, compiled already. See ios/build-shaders.sh.
    cp "$root/ios/shaders.h" "$1/shaders.h"
    base64 -d -i "$root/ios/shaders.$sdk.base64" -o "$1/shaders.metallib"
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

# Adds what the app declares to an entitlements file. With a profile, that has to allow it too.
add_entitlements() {
    file=$1
    allowed=${2:-}
    [ -n "$stage" ] && [ -f "$stage/entitlements" ] || return 0
    while IFS=$(printf '\t') read -r name value; do
        key=$(printf '%s' "$name" | sed 's/\./\\./g') # plutil takes a plain dot for the way into a dictionary.
        if [ -n "$allowed" ] && ! plutil -extract "Entitlements.$key" xml1 -o /dev/null "$allowed" 2>/dev/null; then
            echo "The provisioning profile doesn't allow $name. Turn it on for this app's identifier on developer.apple.com, and download the profile again." >&2
            return 1
        fi
        # Only this one differs between test builds and the store, and the profile knows which it is.
        if [ -n "$allowed" ] && [ "$name" = aps-environment ]; then
            value="\"$(plutil -extract Entitlements.aps-environment raw -o - "$allowed")\""
        fi
        plutil -replace "$key" -json "$value" "$file"
    done < "$stage/entitlements"
}

# Sign a device build with a development identity and a provisioning profile that covers its
# bundle ID. iOS refuses to install unsigned apps; the simulator needs none of this.
sign_app() {
    if [ -z "${VENULE_IOS_SIGN_IDENTITY:-}" ] || [ -z "${VENULE_IOS_PROFILE:-}" ]; then
        echo "signed: no (set VENULE_IOS_SIGN_IDENTITY and VENULE_IOS_PROFILE to install on an iPhone)"
        return 0
    fi
    # Apple wants a profile for each extension, too. The app works without them.
    for extension in "$1"/PlugIns/*.appex; do
        [ -d "$extension" ] || continue
        if [ -n "${VENULE_IOS_EXTENSION_PROFILE:-}" ]; then
            sign_bundle "$extension" "$2" "$VENULE_IOS_EXTENSION_PROFILE"
        else
            echo "left out: $(basename "$extension" .appex)"
            rm -rf "$extension"
        fi
    done
    rmdir "$1/PlugIns" 2>/dev/null || true # An empty one is no use to Apple.
    sign_bundle "$1" "$2" "$VENULE_IOS_PROFILE"
    echo "signed: yes"
}

# Signs the app, or an extension in it, with this profile.
sign_bundle() {
    app=$1
    tmp=$2
    profile=$3
    security cms -D -i "$profile" -o "$tmp/profile.plist"
    plutil -extract Entitlements xml1 -o "$tmp/entitlements.plist" "$tmp/profile.plist"
    # App Store profiles say get-task-allow is false, and an app for the store has to leave it out.
    if [ "$(plutil -extract get-task-allow raw -o - "$tmp/entitlements.plist" 2>/dev/null)" != true ]; then
        plutil -remove get-task-allow "$tmp/entitlements.plist" >/dev/null 2>&1 || true
    fi
    team=$(plutil -extract TeamIdentifier.0 raw -o - "$tmp/profile.plist")
    bundle_id=$(plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")
    profile_app_id=$(plutil -extract application-identifier raw -o - "$tmp/entitlements.plist")
    expected_app_id="$team.$bundle_id"
    case "$profile_app_id" in
        "$expected_app_id") ;;
        *\*)
            prefix=${profile_app_id%\*}
            case "$expected_app_id" in
                "$prefix"*) ;;
                *)
                    echo "Provisioning profile ($profile_app_id) does not cover bundle ID ($expected_app_id)." >&2
                    return 1
                    ;;
            esac
            ;;
        *)
            echo "Provisioning profile ($profile_app_id) does not match bundle ID ($expected_app_id)." >&2
            return 1
            ;;
    esac
    # A wildcard profile grants TEAM.*, but the signature must name the exact app.
    plutil -replace application-identifier -string "$expected_app_id" "$tmp/entitlements.plist"
    # A profile allows whatever its identifier may do. The app only takes what it declares.
    if [ -n "$stage" ]; then
        plutil -remove 'com\.apple\.developer\.applesignin' "$tmp/entitlements.plist" >/dev/null 2>&1 || true
    fi
    case "$app" in *.appex) ;; *) add_entitlements "$tmp/entitlements.plist" "$tmp/profile.plist" || return 1 ;; esac
    if plutil -extract keychain-access-groups xml1 -o /dev/null "$tmp/entitlements.plist" 2>/dev/null; then
        plutil -replace keychain-access-groups -json "[\"$expected_app_id\"]" "$tmp/entitlements.plist"
    fi
    cp "$profile" "$app/embedded.mobileprovision"
    for framework in "$app"/Frameworks/*; do
        [ ! -e "$framework" ] || codesign --force --sign "$VENULE_IOS_SIGN_IDENTITY" "$framework"
    done
    codesign --force --sign "$VENULE_IOS_SIGN_IDENTITY" --entitlements "$tmp/entitlements.plist" "$app"
    codesign --verify --strict "$app"
}

# Sets an Info.plist key, unless the app has its own value for it.
default_key() {
    plutil -extract "$2" xml1 -o /dev/null "$1/Info.plist" 2>/dev/null || plutil -insert "$2" "$3" "$4" "$1/Info.plist"
}

# What Xcode writes into every app. App Store Connect reads from it which SDK an app was built with.
describe_build() {
    app=$1
    xcode=$(xcodebuild -version)
    sdk_version=$(xcrun --sdk "$sdk" --show-sdk-version)
    sdk_build=$(xcrun --sdk "$sdk" --show-sdk-build-version)
    set -- DTPlatformName "$sdk" DTPlatformVersion "$sdk_version" DTPlatformBuild "$sdk_build" \
        DTSDKName "$sdk$sdk_version" DTSDKBuild "$sdk_build" \
        DTXcode "$(printf '%s\n' "$xcode" | awk '/^Xcode/ { split($2, v, "."); printf "%02d%d%d", v[1], v[2], v[3] }')" \
        DTXcodeBuild "$(printf '%s\n' "$xcode" | awk '/^Build version/ { print $3 }')" \
        DTCompiler com.apple.compilers.llvm.clang.1_0 BuildMachineOSBuild "$(sw_vers -buildVersion)"
    while [ $# -gt 0 ]; do
        plutil -replace "$1" -string "$2" "$app/Info.plist"
        shift 2
    done
    plutil -replace CFBundleSupportedPlatforms -json '["iPhoneOS"]' "$app/Info.plist"
    default_key "$app" CFBundleInfoDictionaryVersion -string 6.0
    default_key "$app" CFBundleDevelopmentRegion -string en
    default_key "$app" LSRequiresIPhoneOS -bool true
    default_key "$app" UIRequiredDeviceCapabilities -json '["arm64","metal"]'
}

compile_assets() {
    app=$1
    tmp=$2
    xcassets=$3
    min_os=$(plutil -extract MinimumOSVersion raw -o - "$app/Info.plist" 2>/dev/null || echo "17.4")
    set -- "$xcassets" --compile "$app" --platform "$sdk" --target-device iphone --minimum-deployment-target "$min_os" --output-partial-info-plist "$tmp/asset-info.plist"
    # An app is for iPads too when its Info.plist says so, with 2 in UIDeviceFamily.
    case "$(plutil -extract UIDeviceFamily json -o - "$app/Info.plist" 2>/dev/null)" in *2*) set -- "$@" --target-device ipad ;; esac
    if [ -d "$xcassets/AppIcon.appiconset" ]; then
        set -- "$@" --app-icon AppIcon
    fi
    quietly xcrun actool "$@"
    if [ -f "$tmp/asset-info.plist" ]; then
        quietly /usr/libexec/PlistBuddy -c "Merge $tmp/asset-info.plist" "$app/Info.plist"
    fi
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
        patch_renderer "$tmp"
        hash=$(cat "$ui_package/mac/ui_types.metal.inc" "$ui_package/mac/shaders.metal.inc" | shasum -a 256 | cut -d' ' -f1 | sed 's/../\\x&/g')
        grep -qF "$hash" "$root/ios/shaders.h" || {
            echo "The ui package has other shaders than ios/shaders.h. Run: ios/build-shaders.sh $ui_package" >&2
            exit 1
        }
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang $clang_args \
            -I "$tmp" -I "$root/ios" -I "$ui_package" -I "$ui_package/mac" \
            "$tmp/ios_host_check.m" "$root/ios/VenuleViewController.m" "$root"/ios/Phone*.m "$root"/framework/modules/*/ios/*.m "$root/ios/swift/PhoneSwift.m" "$tmp/metal_mac.m" \
            $frameworks -o "$tmp/venule-ios-host-check"
        # And once more as an app that declares nothing builds it. App Review would turn that app down for any of
        # these, so a new file that uses one needs an #if VENULE_WITHOUT_... around it, as in PhoneServices.h.
        # shellcheck disable=SC2086
        (cd "$tmp" && xcrun --sdk "$sdk" clang $clang_args -c -I "$tmp" -I "$root/ios" -I "$ui_package" -I "$ui_package/mac" \
            $(sed -n 's/^#.*\(VENULE_WITHOUT_[A-Z]*\).*/-D\1=1/p' "$root"/ios/Phone*.m "$root"/framework/modules/*/ios/*.m | sort -u) "$root"/ios/Phone*.m "$root"/framework/modules/*/ios/*.m)
        protected='AVCaptureDevice|AVAudioRecorder|UIImagePickerController|CLLocationManager|PHPhotoLibrary|EKEventStore|LAContext|CMMotionManager'
        for object in "$tmp"/Phone*.o; do
            if found=$(nm -u "$object" | grep -oE "_OBJC_CLASS_[$]_($protected)$"); then
                echo "ios/$(basename "$object" .o).m uses $(echo $found | sed 's/_OBJC_CLASS_[$]_//g') in an app that declares nothing." >&2
                exit 1
            fi
        done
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
        mkdir -p "$out"
        out=$(CDPATH= cd -- "$out" && pwd)
        blood="$out/libvenule.a"
        # VENULE_IOS_LIVE: an app for a real iPhone whose code stays on the Mac. See ios/VenuleLive.m.
        live=${VENULE_IOS_LIVE:-}
        if [ "$mode" = dev ] || [ -n "$live" ]; then blood=; else build_archive "$out"; fi
        # In one place every time, because the linker notes where it found things: the same code makes the same app.
        tmp="$out/objects"
        rm -rf "$tmp"
        mkdir -p "$tmp"
        export ZERO_AR_DATE=1
        trap 'rm -rf "$tmp"' EXIT HUP INT TERM
        cat > "$tmp/android_stub.c" <<'EOF_STUB'
#include <stdint.h>
/* Blood emits the Android loader export in a multi-platform archive. */
void blood_android_native_activity_on_create(uint8_t *activity, uint8_t *saved_state, uint64_t saved_state_size) {
    (void)activity; (void)saved_state; (void)saved_state_size;
}
EOF_STUB
        SDK=$(xcrun --sdk "$sdk" --show-sdk-path)
        # Every ios/Phone*.m registers its own services, so adding a file is enough to ship one. Of those in
        # framework/modules, only what the app uses goes in: see tools/cli/src/modules.ts.
        # The ui package is in the shared cache at an app's first build and in its .blood later. Debug information, and
        # the id made from it, get one name for both.
        objects=
        patch_renderer "$tmp"
        set -- "$root/ios/main.m" "$root/ios/VenuleViewController.m" "$root"/ios/Phone*.m "$tmp/metal_mac.m"
        for source in "$root"/framework/modules/*/ios/*.m; do
            name=${source%/ios/*}
            if [ -z "$stage" ] || grep -qx "${name##*/}" "$stage/modules"; then set -- "$@" "$source"; fi
        done
        if [ -n "$stage" ]; then set -- "$@" "$stage/LeftOut.m"; fi
        if [ "$mode" = dev ]; then set -- "$@" "$root/ios/VenuleDev.m"; fi
        if [ -n "$live" ]; then set -- "$@" "$root/ios/VenuleLive.m"; blood=-lcompression; fi
        for source in "$@"; do
            object="$tmp/$(basename "$source" .m).o"
            # shellcheck disable=SC2086
            xcrun --sdk "$sdk" clang $clang_args "-fdebug-prefix-map=$ui_package=ui" "-fdebug-prefix-map=$tmp=ui/mac" \
                -I "$out" -I "$root/ios" -I "$ui_package" -I "$ui_package/mac" -c "$source" -o "$object"
            objects="$objects $object"
        done
        xcrun --sdk "$sdk" clang -target "$target" -isysroot "$SDK" -c "$tmp/android_stub.c" -o "$tmp/android_stub.o"
        info_plist_src="$root/ios/Info.plist"
        if [ -n "$stage" ] && [ -f "$stage/Info.plist" ]; then info_plist_src="$stage/Info.plist"; fi
        # Native libraries and the app's own Swift, prepared by tools/cli/src/libraries_ios.ts.
        libraries=${VENULE_IOS_LIBRARIES:-}
        if [ -n "$libraries" ] && [ -f "$libraries/Info.plist" ]; then info_plist_src="$libraries/Info.plist"; fi
        # The Keychain only serves apps that say who they are. A device build says it in its signature; the
        # simulator reads it from the binary.
        entitlements=
        if [ "$mode" != device ]; then
            bundle_id=${VENULE_IOS_BUNDLE_ID:-$(plutil -extract CFBundleIdentifier raw -o - "$info_plist_src")}
            plutil -create xml1 "$tmp/simulator.plist"
            plutil -insert application-identifier -string "SIMULATOR.$bundle_id" "$tmp/simulator.plist"
            add_entitlements "$tmp/simulator.plist"
            # Apple's test store asks here, too, whether the app is being developed.
            if [ -n "$libraries" ] && [ -f "$libraries/app/Purchases.storekit" ]; then
                plutil -insert get-task-allow -bool true "$tmp/simulator.plist"
            fi
            entitlements="-Wl,-sectcreate,__TEXT,__entitlements,$tmp/simulator.plist"
        fi
        # Code and frameworks nothing uses would still be in the app. Code loaded later by `dev` may want them, and finds
        # the functions of the app it is loaded into by their names.
        unused="-Wl,-dead_strip,-dead_strip_dylibs"
        if [ "$mode" = dev ]; then unused=-Wl,-export_dynamic; fi
        # shellcheck disable=SC2086
        xcrun --sdk "$sdk" clang -target "$target" -isysroot "$SDK" $entitlements $unused \
            $objects "$tmp/android_stub.o" $blood ${libraries:+"@$libraries/link.txt"} $frameworks -o "$tmp/Venule"
        app="$out/Venule.app"
        rm -rf "$app"
        mkdir -p "$app"
        cp "$tmp/Venule" "$app/Venule"
        cp "$info_plist_src" "$app/Info.plist"
        # ios/main.m opens the app in a scene, which iOS only does when asked to.
        default_key "$app" UIApplicationSceneManifest -json '{"UIApplicationSupportsMultipleScenes":false}'
        # An app with a PrivacyInfo.xcprivacy of its own, for what it added to ios/, has to cover the host's too.
        if [ -f "$root/ios/PrivacyInfo.xcprivacy" ]; then
            cp "$root/ios/PrivacyInfo.xcprivacy" "$app/PrivacyInfo.xcprivacy"
        elif [ -n "$stage" ] && [ -f "$stage/PrivacyInfo.xcprivacy" ]; then
            cp "$stage/PrivacyInfo.xcprivacy" "$app/PrivacyInfo.xcprivacy"
        fi
        if [ -n "$stage" ] && [ -d "$stage/Assets.xcassets" ]; then
            compile_assets "$app" "$tmp" "$stage/Assets.xcassets"
        fi
        if [ -d "$root/assets" ]; then cp -R "$root/assets" "$app/assets"; fi
        if [ -n "$libraries" ]; then cp -R "$libraries/app/." "$app/"; fi
        # Apple's test store, which sells what this file has, only serves apps that may be debugged. Xcode signs its own so.
        if [ "$mode" != device ] && [ -f "$app/Purchases.storekit" ]; then
            plutil -create xml1 "$tmp/debug.plist"
            plutil -insert 'com\.apple\.security\.get-task-allow' -bool true "$tmp/debug.plist"
            debug=$tmp/debug.plist
        fi
        if [ -n "${VENULE_IOS_BUNDLE_ID:-}" ]; then
            plutil -replace CFBundleIdentifier -string "$VENULE_IOS_BUNDLE_ID" "$app/Info.plist"
        fi
        for extension in "$app"/PlugIns/*.appex; do
            [ -d "$extension" ] || continue
            name=$(basename "$extension" .appex)
            for key in CFBundleShortVersionString CFBundleVersion MinimumOSVersion; do
                plutil -replace "$key" -string "$(plutil -extract "$key" raw -o - "$app/Info.plist")" "$extension/Info.plist"
            done
            plutil -replace CFBundleExecutable -string "$name" "$extension/Info.plist"
            plutil -replace CFBundleName -string "$name" "$extension/Info.plist"
            plutil -replace CFBundleIdentifier -string "$(plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist").$name" "$extension/Info.plist"
            family=$(plutil -extract UIDeviceFamily json -o - "$app/Info.plist" 2>/dev/null || echo '[1]')
            plutil -replace UIDeviceFamily -json "$family" "$extension/Info.plist"
            if [ "$mode" = device ]; then (describe_build "$extension"); fi # Which sets `app`, too.
        done
        if [ -n "${VENULE_IOS_RELEASE:-}" ] || [ "$mode" = device ]; then
            rm -rf "$out/Venule.app.dSYM"
            quietly xcrun dsymutil "$app/Venule" -o "$out/Venule.app.dSYM"
            echo "dsym: $out/Venule.app.dSYM"
        fi
        if [ "$mode" = device ]; then
            # The dSYM has the names now. Signing comes last, over everything in the app.
            if [ -n "${VENULE_IOS_RELEASE:-}" ]; then quietly xcrun strip -S -x "$app/Venule"; fi
            describe_build "$app"
            sign_app "$app" "$tmp"
        fi
        if [ -n "${debug:-}" ]; then
            for part in "$app"/Frameworks/* "$app"/PlugIns/*; do [ ! -e "$part" ] || quietly codesign --force --sign - "$part"; done
            quietly codesign --force --sign - --entitlements "$debug" "$app"
        fi
        if [ "${VENULE_IOS_FORMAT:-app}" = ipa ]; then
            ipa_name=${VENULE_IOS_IPA_NAME:-Venule}
            ipa="$out/$ipa_name.ipa"
            rm -rf "$tmp/ipa" "$ipa"
            mkdir -p "$tmp/ipa/Payload"
            cp -R "$app" "$tmp/ipa/Payload/Venule.app"
            find "$tmp/ipa/Payload" -exec touch -h -t 200001010000 {} +
            (cd "$tmp/ipa" && find Payload | LC_ALL=C sort | zip -q -X -y "$ipa" -@)
            echo "ipa: $ipa"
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
