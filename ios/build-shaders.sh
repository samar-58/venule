#!/bin/sh
# Compiles the renderer's shaders for the iPhone and its simulator, so that apps don't do it as they open, which takes
# a phone more than a second. What it makes is kept in the repository, because it needs Xcode's Metal toolchain
# (`xcodebuild -downloadComponent MetalToolchain`), which people who build apps needn't have.
#
# usage: ios/build-shaders.sh <the pinned ui package>
# Run it when the ui package gets other shaders. Until then those apps compile them as they open: see ios/metal_mac.patch.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
source=${1:?usage: ios/build-shaders.sh <the pinned ui package>}/mac
tmp=$(mktemp -d "${TMPDIR:-/tmp}/venule-shaders.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
cat "$source/ui_types.metal.inc" "$source/shaders.metal.inc" > "$tmp/shaders.metal"

# As ui's own mac/build-metallib.sh does for the Mac. In letters, because everything the CLI gives an app is a text.
compile() {
    xcrun --sdk "$1" metal -std=metal3.1 "$2" -fmetal-math-mode=safe -Wall -Werror -c "$tmp/shaders.metal" -o "$tmp/$1.air"
    xcrun --sdk "$1" metallib "$tmp/$1.air" -o "$tmp/$1.metallib"
    base64 -b 120 -i "$tmp/$1.metallib" -o "$here/shaders.$1.base64"
}
compile iphoneos -mios-version-min=17.4 & device=$!
compile iphonesimulator -mios-simulator-version-min=17.4
wait "$device"

hash=$(shasum -a 256 "$tmp/shaders.metal" | cut -d' ' -f1)
cat > "$here/shaders.h" <<EOF
// Made by ios/build-shaders.sh. The hash is that of the source, which has to be the renderer's. ios/build.sh puts
// shaders.metallib beside it, for the phone or the simulator.
static const unsigned char ui_metallib_source_hash[] = "$(printf '%s' "$hash" | sed 's/../\\x&/g')";
static const unsigned char ui_metallib[] = {
#embed "shaders.metallib"
};
EOF
