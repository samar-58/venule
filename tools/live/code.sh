#!/bin/sh
# Compiles the app in this folder for `brain`, and has it take over. It is what `venule dev` loads into the simulator, and
# only says that it is for a Mac: both run the same instructions, and all the code wants from outside is in `brain`.
# usage: BLOOD_BIN=<compiler> code.sh <folder>
set -eu
out=$1 name=app-$(date +%s)
mkdir -p "$out"
ios/build.sh dev-code "$out" "$out/$name.sim"
vtool -set-build-version macos 14.0 26.0 -replace -output "$out/$name.dylib" "$out/$name.sim" 2>/dev/null
rm "$out/$name.sim"
codesign -f -s - "$out/$name.dylib" 2>/dev/null
echo "$name.dylib" > "$out/next" && mv "$out/next" "$out/current"
