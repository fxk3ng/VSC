#!/bin/bash
# Tests uninstall.sh on copies in a temporary folder. Nothing real is touched.
cd "$(dirname "$0")"; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; bad=0
ok() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi; }
make() {   # folder, app identifier
  local r="$T/$1" h="$T/$1/Library/Audio/Plug-Ins/HAL"
  mkdir -p "$r/Applications/VSC Engine.app/Contents" "$r/Applications/Utilities" "$h/VSC.driver/Contents" "$h/BlackHole16ch.driver" "$r/home/Library/Application Support/VSC/presets" "$r/home/Library/WebKit/com.felix.vsc.engine" "$r/home/Library/WebKit/com.example.other"
  plutil -create xml1 "$r/Applications/VSC Engine.app/Contents/Info.plist"; plutil -insert CFBundleIdentifier -string "$2" "$r/Applications/VSC Engine.app/Contents/Info.plist"
  plutil -create xml1 "$h/VSC.driver/Contents/Info.plist"; plutil -insert CFBundleIdentifier -string com.felix.vsc.driver16ch "$h/VSC.driver/Contents/Info.plist"
  cp uninstall.sh "$r/Applications/Utilities/Uninstall VSC.command"; echo x > "$r/home/Library/Application Support/VSC/presets/a.json"
}
run() { printf "$2" | VSC_ROOT="$T/$1" "$T/$1/Applications/Utilities/Uninstall VSC.command" > "$T/$1.log" 2>&1; }
H=Library/Audio/Plug-Ins/HAL; P="home/Library/Application Support/VSC/presets/a.json"

make a com.felix.vsc.engine; run a 'n\n'
ok 'answering no removes nothing' '[ -d "$T/a/Applications/VSC Engine.app" ] && [ -d "$T/a/$H/VSC.driver" ]'
run a 'y\nn\n'; code=$?
ok 'removes app, driver and itself' '[ $code = 0 ] && [ ! -e "$T/a/Applications/VSC Engine.app" ] && [ ! -e "$T/a/$H/VSC.driver" ] && [ -z "$(ls "$T/a/Applications/Utilities")" ]'
ok 'keeps settings and other drivers' '[ -f "$T/a/$P" ] && [ -d "$T/a/home/Library/WebKit/com.felix.vsc.engine" ] && [ -d "$T/a/$H/BlackHole16ch.driver" ]'
make b com.felix.vsc.engine; run b 'y\ny\n'
ok 'deletes settings only when asked to' '[ ! -e "$T/b/$P" ] && [ "$(ls "$T/b/home/Library/WebKit")" = com.example.other ] && [ -d "$T/b/home/Library/Application Support" ]'
make c com.example.other; run c 'y\nn\n'; code=$?
ok 'leaves an app alone that is not VSC, and says so' '[ $code = 1 ] && [ -d "$T/c/Applications/VSC Engine.app" ] && grep -q "Left alone" "$T/c.log" && [ ! -e "$T/c/$H/VSC.driver" ]'
exit $bad
