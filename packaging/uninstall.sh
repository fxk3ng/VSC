#!/bin/bash
# Removes VSC: the app, its sound device and, if you want, your settings.
# BlackHole and every other sound device stay.
#
# For tests: VSC_ROOT=<folder> works on a copy in that folder, without sudo and
# without touching any running program.
R="${VSC_ROOT:-}"
APP="$R/Applications/VSC Engine.app"
DRIVER="$R/Library/Audio/Plug-Ins/HAL/VSC.driver"
LIB="${VSC_ROOT:+$R/home}"; LIB="${LIB:-$HOME}/Library"
SETTINGS="$LIB/Application Support/VSC"
SELF="$R/Applications/Utilities/Uninstall VSC.command"
as_root() { if [ -n "$R" ]; then "$@"; else sudo "$@"; fi; }
id_of() { /usr/bin/plutil -extract CFBundleIdentifier raw "$1/Contents/Info.plist" 2>/dev/null; }

echo "This removes VSC Engine and the sound device VSC 16ch."
echo "Sound stops for a moment. Other sound devices are not changed."
read -r -p "Remove VSC now? [y/N] " a; case "$a" in [yY]*) ;; *) echo "Nothing was removed."; exit 0;; esac
read -r -p "Also delete your presets, scenes and settings? [y/N] " wipe

if [ -z "$R" ]; then
    sudo -v || { echo "Nothing was removed."; exit 1; }
    running() { /usr/bin/pgrep -f '/VSC Engine.app/Contents/MacOS/VSC Engine$' > /dev/null; }
    if running; then
        echo "Closing VSC..."
        /usr/bin/osascript -e 'quit app id "com.felix.vsc.engine"' > /dev/null 2>&1
        for _ in $(/usr/bin/seq 40); do running || break; sleep 0.25; done
        running && { echo "VSC Engine is still running. Quit it, then start this again."; exit 1; }
    fi
fi

failed=0
remove() {   # path, expected identifier
    [ -e "$1" ] || return 0
    if [ "$(id_of "$1")" != "$2" ]; then echo "Left alone, because it is not part of VSC: $1"; failed=1; return 1; fi
    if as_root /bin/rm -rf "$1"; then echo "Removed: $1"; else echo "Could not remove: $1"; failed=1; return 1; fi
}
remove "$APP" com.felix.vsc.engine
if [ -e "$DRIVER" ] && remove "$DRIVER" com.felix.vsc.driver16ch && [ -z "$R" ]; then sudo /usr/bin/killall coreaudiod; fi
case "$wipe" in [yY]*) [ -d "$SETTINGS" ] && /bin/rm -rf "$SETTINGS" && echo "Removed: $SETTINGS"
                       # What macOS stored for the interface in the app window
                       for d in WebKit Caches HTTPStorages; do /bin/rm -rf "$LIB/$d/com.felix.vsc.engine"; done;;
                *) [ -d "$SETTINGS" ] && echo "Your settings stay in: $SETTINGS";; esac
if [ -z "$R" ]; then for p in app driver; do sudo /usr/sbin/pkgutil --forget "com.felix.vsc.pkg.$p" > /dev/null 2>&1; done; fi
[ "$failed" = 0 ] && [ -e "$SELF" ] && as_root /bin/rm -f "$SELF"
[ "$failed" = 0 ] && echo "VSC is removed." || echo "Finished, but not everything could be removed."
exit "$failed"
