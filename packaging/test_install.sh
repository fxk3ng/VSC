#!/bin/bash
# Tests when the installer restarts the sound service of macOS. It runs copies of the
# scripts in a temporary folder, with made-up killall and pgrep. Nothing real is touched.
cd "$(dirname "$0")"; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; bad=0
D="$T/disk/Library/Audio/Plug-Ins/HAL/VSC.driver/Contents"
put() { mkdir -p "$D/MacOS"; echo "$RANDOM$RANDOM" > "$D/MacOS/VSC"; plutil -create xml1 "$D/Info.plist"; plutil -insert CFBundleShortVersionString -string "$1" "$D/Info.plist"; }   # never the same file twice: each build is signed anew
check() {   # name, version before ("" = none), version after, loaded (true/false), restart expected (0/1)
  rm -rf "$T/disk" "$T/s" "$T/log"; mkdir -p "$T/disk" "$T/s"; touch "$T/log"
  for s in preinstall postinstall; do
    sed -e "s#/usr/bin/killall#echo >> '$T/log' #" -e "s#/usr/bin/pgrep.*' \&\&#$4 \&\&#" "scripts-driver/$s" > "$T/s/$s"; chmod +x "$T/s/$s"
  done
  [ -z "$2" ] || put "$2"
  "$T/s/preinstall" x / "$T/disk"; a=$?; put "$3"; "$T/s/postinstall" x / "$T/disk"; b=$?
  if [ "$a$b" = 00 ] && [ "$(grep -c coreaudiod "$T/log")" = "$5" ]; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi
}
check 'first installation restarts it'       ''  1.0.0 true  1
check 'a changed driver restarts it'         1.0.0 1.0.1 true  1
check 'the same version, built and signed again, leaves it alone' 1.0.0 1.0.0 true 0
check 'the same driver, but it is not loaded' 1.0.0 1.0.0 false 1
exit $bad
