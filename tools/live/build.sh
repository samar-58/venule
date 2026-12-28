#!/bin/sh
# Builds `brain`, and `pretend_phone` to try it with, into a folder.
# usage: tools/live/build.sh <ui package> <folder>
set -eu
ui=$1 out=$2 here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
flags="-std=c23 -fobjc-arc -O2 -Wall -Wextra -Werror -I$ui -I$ui/mac -I$here/../../ios"
links="-lcompression -framework Foundation -framework AppKit -framework Metal -framework QuartzCore -framework CoreText -framework CoreGraphics -framework ImageIO -framework UniformTypeIdentifiers -framework CoreVideo -framework IOSurface -Wl,-export_dynamic"
mkdir -p "$out"
[ -f "$out/metal.o" ] || clang -std=c23 -fobjc-arc -O2 -w -I"$ui" -I"$ui/mac" -c "$ui/mac/metal_mac.m" -o "$out/metal.o"
clang $flags "$here/brain.m" "$out/metal.o" $links -o "$out/brain" &
clang $flags "$here/pretend_phone.m" "$here/../../ios/VenuleLive.m" "$out/metal.o" $links -o "$out/remote" &
clang $flags -DHERE "$here/pretend_phone.m" "$here/here.m" "$out/metal.o" $links -o "$out/here" &
wait
