#!/usr/bin/env bash
# Ad-hoc sign and install the VSC driver into the ROOT HAL plug-in directory,
# then reload coreaudiod. Requires sudo (interactive password).
#
# NOTE: ad-hoc signing works on THIS machine only. Distributing to other Macs
# needs a Developer ID cert + notarization (out of scope for Slice 1).
set -euo pipefail
cd "$(dirname "$0")/.."

DRIVER="driver/build/VSC.driver"
DEST="/Library/Audio/Plug-Ins/HAL/VSC.driver"

if [ ! -d "$DRIVER" ]; then
  echo "error: $DRIVER not found. Run scripts/build_driver.sh first." >&2
  exit 1
fi

# 1. Ad-hoc sign (recent macOS refuses unsigned HAL plug-ins).
codesign --force --deep --sign - "$DRIVER"
codesign --verify --verbose "$DRIVER"

# 2. Install into ROOT /Library (not ~/Library).
sudo rm -rf "$DEST"
sudo cp -R "$DRIVER" "$DEST"
sudo chown -R root:wheel "$DEST"

# 3. Reload coreaudiod. `launchctl kickstart` of coreaudiod is SIP-protected on
# recent macOS ("Operation not permitted while System Integrity Protection is
# engaged"). killall is the SIP-safe reload — launchd relaunches coreaudiod
# automatically. (Do NOT disable SIP; AudioServerPlugin drivers don't need it.)
sudo killall coreaudiod

echo "Installed to $DEST and reloaded coreaudiod."
echo "Check: system_profiler SPAudioDataType | grep -A2 'VSC 16ch'"
echo "If it doesn't appear, check: log show --last 2m --predicate 'process == \"coreaudiod\"'"
