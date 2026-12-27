#!/bin/zsh
# How soon the Journal and its SwiftUI twin show their entries on a real iPhone, in milliseconds since the app started.
#
# usage: DEVICE=<iPhone's id> tools/bench/twin/measure.sh <name>=<path to .app> [<name>=<path to .app>]
#
# Build both with the same bundle id, so that they need only one of the three places a free account has on a phone:
# the twin with `xcodegen` and Xcode, and the Journal with `venule build ios --device --release` and that id as
# `bundle_id` in its venule.toml. The phone has to be unlocked.
#
# "drawn" is when the app was done with its part, and "seen" when the phone had it on the screen. iOS plays its own
# animation in between. "installed" is the first start after installing, with no entries and nothing prepared yet.
set -u
B=${BUNDLE:-dev.venule.twin} O=$(mktemp -d) RUNS=${RUNS:-8} HOLD="Library/Application Support/venule-db"

device() { local what=$1; shift; xcrun devicectl device ${=what} --device $DEVICE "$@" }
start() { # <where its report goes>
    # Not through `device`, because then the signal below wouldn't reach it.
    xcrun devicectl device process launch --device $DEVICE --terminate-existing --console -e '{"VENULE_BENCH_SHOWN":"1"}' $B > $1 2>&1 & local p=$!
    for t in $(seq 40); do sleep 0.2; grep -qE "SHOWN|ERROR" $1 && break; done
    sleep 0.8; kill -INT $p 2>/dev/null; wait $p 2>/dev/null
}
give() { device "copy to" --domain-type appDataContainer --domain-identifier $B --source $1 --destination "$HOLD/$2" > /dev/null 2>&1 }

: > $O/empty
sqlite3 $O/journal.sqlite "CREATE TABLE entries (id INTEGER PRIMARY KEY, written_ms INTEGER, text TEXT, photo TEXT, place TEXT);
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
  INSERT INTO entries SELECT i, 1798300000000 - i * 86400000, 'Walked along the river with my sister, for the ' || i || 'th time, and it rained until late.', '', '' FROM n;"

for app in "$@"; do
    name=${app%%=*}; mkdir $O/$name
    device "uninstall app" $B > /dev/null 2>&1
    device "install app" ${app#*=} > $O/$name/log 2>&1 || { tail -5 $O/$name/log; exit 1; }
    start $O/$name/installed # It also makes the folder, which would belong to somebody else if the copy did.
    give $O/empty journal.sqlite-wal; give $O/journal.sqlite journal.sqlite
    for i in $(seq $RUNS); do start $O/$name/run$i; done
done
python3 - $O <<'EOF'
import glob, os, statistics, sys

def read(file):
    drawn = seen = None
    for line in open(file, errors="replace"):
        part = line.split()
        if line.startswith("VENULE_BENCH_MARK") and part[2:] in (["rows", "drawn"], ["frame", "drawn"]):
            drawn = int(part[1]) // 1000
        if line.startswith("VENULE_BENCH_SHOWN") and seen is None and (part[2] == "rows" or int(part[2]) > 2):
            seen = int(part[1]) // 1000
    return drawn, seen

for folder in sorted(glob.glob(sys.argv[1] + "/*/")):
    print(os.path.basename(folder[:-1]), "installed: drawn %s, seen %s" % read(folder + "installed"))
    runs = [read(file) for file in glob.glob(folder + "run*")]
    for what, times in zip(("drawn", "seen"), zip(*runs)):
        times = sorted(time for time in times if time is not None)
        if times: print("   ", what, "median", round(statistics.median(times)), "of", times)
EOF
