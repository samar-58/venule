#!/bin/sh
set -eu

# BLOOD_CC shim for the Android build. Blood 0.0.19 emits scalar rotates as
# `@llvm.fshl.iN` / `@llvm.fshr.iN` calls without declaring them. Newer Clangs
# accept that; NDK r27 ships Clang 18, which rejects the module. Append only the
# missing declarations, then run the real NDK compiler.
#
# Blood 0.0.20 declares scalar rotates itself (anomalyco/blood#43), which makes
# this a plain passthrough. Delete it when the toolchain pin moves past 0.0.19.

cc=${BLOOD_MOBILE_NDK_CC:?BLOOD_MOBILE_NDK_CC must name the Android NDK clang}
scratch=""
count=0
trap '[ -z "$scratch" ] || rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

missing_declarations() {
    awk '
        {
            rest = $0
            while (match(rest, /@llvm\.fsh[lr]\.i[0-9]+\(/)) {
                name = substr(rest, RSTART, RLENGTH - 1)
                if ($1 == "declare") declared[name] = 1
                else if (!(name in called)) { called[name] = 1; order[++total] = name }
                rest = substr(rest, RSTART + RLENGTH)
            }
        }
        END {
            for (i = 1; i <= total; i++) {
                name = order[i]
                if (name in declared) continue
                type = name
                sub(/^.*\./, "", type)
                printf "declare %s %s(%s, %s, %s) nounwind readnone\n", type, name, type, type, type
            }
        }
    ' "$1"
}

for arg in "$@"; do
    shift
    case "$arg" in
        *.ll)
            if [ -f "$arg" ]; then
                missing=$(missing_declarations "$arg")
                if [ -n "$missing" ]; then
                    # Blood owns its IR files, so compile a patched copy.
                    [ -n "$scratch" ] || scratch=$(mktemp -d "${TMPDIR:-/tmp}/blood-ndk-cc.XXXXXX")
                    count=$((count + 1))
                    patched="$scratch/$count-$(basename "$arg")"
                    { cat "$arg"; printf '\n%s\n' "$missing"; } > "$patched"
                    arg=$patched
                fi
            fi
            ;;
    esac
    set -- "$@" "$arg"
done

[ -n "$scratch" ] || exec "$cc" "$@"
"$cc" "$@"
