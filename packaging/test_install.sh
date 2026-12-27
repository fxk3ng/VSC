#!/bin/bash
# Tests when the installer restarts the sound service of macOS. It runs copies of the
# scripts in a temporary folder, with made-up killall and pgrep. Nothing real is touched.
cd "$(dirname "$0")"; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; bad=0
D="$T/disk/Library/Audio/Plug-Ins/HAL/VSC.driver/Contents/MacOS"
check() {   # name, driver before ("" = none), driver after, loaded (true/false), restart expected (0/1)
  rm -rf "$T/disk" "$T/s" "$T/log"; mkdir -p "$D" "$T/s"; touch "$T/log"
  for s in preinstall postinstall; do
    sed -e "s#/usr/bin/killall#echo >> '$T/log' #" -e "s#/usr/bin/pgrep.*' \&\&#$4 \&\&#" "scripts-driver/$s" > "$T/s/$s"; chmod +x "$T/s/$s"
  done
  [ -z "$2" ] || echo "$2" > "$D/VSC"
  "$T/s/preinstall" x / "$T/disk"; a=$?; echo "$3" > "$D/VSC"; "$T/s/postinstall" x / "$T/disk"; b=$?
  if [ "$a$b" = 00 ] && [ "$(grep -c coreaudiod "$T/log")" = "$5" ]; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi
}
check 'first installation restarts it'       ''  new true  1
check 'a changed driver restarts it'         old new true  1
check 'the same driver leaves it alone'      new new true  0
check 'the same driver, but it is not loaded' new new false 1
exit $bad
