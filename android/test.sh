#!/bin/sh
# The tests of the app: sh test.sh [serial of the phone or emulator]
# Without a phone, only those that need none. The app talks to the stand-in engine in webui/dev,
# by way of adb; the page has to be built before (npm run build in webui).
set -e
cd "$(dirname "$0")"
[ -n "$1" ] || exec ./gradlew :app:testDebugUnitTest
PAIR=0123456789abcdefABCDEF0123456789 node ../webui/dev/mock-engine.mjs ../webui/dist 8798 & engine=$!
trap 'kill $engine' EXIT
adb -s "$1" reverse tcp:8798 tcp:8798
ANDROID_SERIAL="$1" ./gradlew $GRADLE :app:testDebugUnitTest :app:connectedDebugAndroidTest
