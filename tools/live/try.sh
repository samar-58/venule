#!/bin/zsh
# Runs an app's code on this Mac and the rest of it on a real iPhone, and says how long the phone waits for each answer.
# The phone has to be unlocked, and paired with this Mac. Save new code with code.sh while it runs.
#
# usage: DEVICE=<iPhone's id> [BUNDLE=<bundle id>] tools/live/try.sh <Venule.app built with VENULE_IOS_LIVE=1> <brain> <folder of code.sh> <fonts>
#
# It goes the way Xcode does, over the cable if there is one. ADDRESS=<phone's address> goes over Wi-Fi.
set -eu
app=$1 brain=$2 code=$3 fonts=$4 bundle=${BUNDLE:-dev.venule.twin}
export VENULE_LIVE_TOKEN=$(openssl rand -hex 16)
xcrun devicectl device install app --device $DEVICE $app > /dev/null
xcrun devicectl device process launch --device $DEVICE --terminate-existing --console \
    -e "{\"VENULE_LIVE_TOKEN\":\"$VENULE_LIVE_TOKEN\",\"VENULE_LIVE_TIMES\":\"1\"}" $bundle &
trap 'kill $! 2>/dev/null' EXIT INT TERM
$brain ${ADDRESS:-iPhone.coredevice.local} $code $fonts
