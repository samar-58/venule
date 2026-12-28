#!/bin/zsh
# Plays what a finger does on a real iPhone, and says for each step how smooth it was.
#
# usage: DEVICE=<iPhone's id> tools/bench/twin/play.sh <path to .app> "wait 120|drag 200 700 300 12|wait 90|memory"
#
# Build the app with `VENULE_BENCH=1 venule build ios --device --release`. ios/VenuleBench.h has the steps.
#
# The SwiftUI twin has the same finger, in Finger.m. Run measure.sh first, which gives either app 1,000 entries, and then
# this with KEEP=1. To see when a frame of the twin is seen, it draws a dot with it, which costs it time as well: so its
# late frames and its delay are at most what is said here. DOT=0 leaves the dot out, for its real work and how busy it is.
#
# "delay" is from the refresh at which the finger moved until the frame it moved was seen.
set -u
B=${BUNDLE:-$(plutil -extract CFBundleIdentifier raw $1/Info.plist)} O=$(mktemp)
xcrun devicectl device info displays --device $DEVICE 2>&1 | grep -q "backlight is off" && { echo "The phone's screen is off. Nothing is drawn then."; exit 1; }
# Without what it remembers from the last time. KEEP=1 leaves that.
[ -n "${KEEP:-}" ] || xcrun devicectl device uninstall app --device $DEVICE $B > /dev/null 2>&1
xcrun devicectl device install app --device $DEVICE $1 > $O 2>&1 || { tail -5 $O; exit 1; }
xcrun devicectl device process launch --device $DEVICE --terminate-existing --console -e "{\"VENULE_BENCH_PLAY\":\"$2\",\"VENULE_BENCH_DOT\":\"${DOT:-1}\"}" $B > $O 2>&1 & p=$!
for t in $(seq ${SECONDS_AT_MOST:-120}); do sleep 1; grep -qE "PLAY done|PLAY stuck|^ERROR" $O && break; done; sleep 1
kill -INT $p 2>/dev/null; wait $p 2>/dev/null
python3 - $O <<'EOF'
import sys
frames, steps = [], []
for line in open(sys.argv[1], errors="replace"):
    part = line.split()
    if line.startswith("PLAY frame"): frames.append(tuple(map(float, part[2:])))
    elif line.startswith("PLAY step"): steps.append([float(part[2]), float(part[4]), " ".join(part[5:])])
    elif line.startswith("PLAY memory"): print(line.strip()[5:])
    elif line.startswith("PLAY saved"): print(line.strip()[5:])
if not frames: sys.exit(open(sys.argv[1], errors="replace").read()[-2000:])
at = lambda all, share: sorted(all)[min(len(all) - 1, int(len(all) * share))] if all else 0
print("%-34s %6s %6s %6s %6s   %5s %5s %5s   %s" % ("step", "frames", "work", "99%", "worst", "late", "most", "delay", "busy"))
for i, (start, worked, name) in enumerate(steps):
    end = steps[i + 1][0] if i + 1 < len(steps) else 1e18
    here = [f for f in frames if start <= f[0] < end]
    work = [done - waited for _, done, waited, _ in here]
    seen = sorted(f[3] for f in here if f[3])
    gaps = [b - a for a, b in zip(seen, seen[1:])]
    delay = [f[3] - f[0] for f in here if f[3]]
    usual = min((gap for gap in gaps if gap > 4), default=16.7)
    # Only gaps while it goes on drawing: a screen that is still has none to be late with.
    late = [gap for gap in gaps if usual * 1.5 < gap < 400]
    busy = "%3.0f%%" % ((steps[i + 1][1] - worked) / max(end - start, 1) * 100) if i + 1 < len(steps) and end - start > 200 else ""
    print("%-34s %6d %6.1f %6.1f %6.1f   %5d %5.0f %5.0f   %s" % (name[:34], len(here), at(work, .5), at(work, .99), max(work, default=0), len(late), max(late, default=0), at(delay, .5), busy))
EOF
