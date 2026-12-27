#!/usr/bin/env bash
# Build the VSC driver (forked BlackHole) with the identity of VSC applied
# via build flags. Requires FULL Xcode (xcodebuild), not just Command Line Tools.
#   sudo xcode-select -s /Applications/Xcode.app
#   sudo xcodebuild -license   # first run only
# usage: build_driver.sh [output folder]   (default: driver/build)
set -euo pipefail
cd "$(dirname "$0")/../driver"
OUT="${1:-$PWD/build}"

FACTORY_UUID_NEW="9EE47959-E897-438C-860F-89E47126AD47"
FACTORY_UUID_OLD="e395c745-4eea-4d94-bb92-46224221047c"

rm -rf "$OUT/VSC.driver"
xcodebuild \
  -project BlackHole.xcodeproj \
  -configuration Release \
  -target BlackHole \
  CONFIGURATION_BUILD_DIR="$OUT" \
  OBJROOT="$OUT/obj" SYMROOT="$OUT/sym" \
  MARKETING_VERSION=1.0.0 \
  PRODUCT_NAME=VSC \
  PRODUCT_BUNDLE_IDENTIFIER=com.felix.vsc.driver16ch \
  MACOSX_DEPLOYMENT_TARGET=14.4 \
  CODE_SIGN_IDENTITY="" \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGNING_ALLOWED=NO \
  DEVELOPMENT_TEAM="" \
  GCC_PREPROCESSOR_DEFINITIONS='$GCC_PREPROCESSOR_DEFINITIONS
    kNumber_Of_Channels=16
    kDriver_Name=\"VSC\"
    kPlugIn_BundleID=\"com.felix.vsc.driver16ch\"
    kManufacturer_Name=\"VSC\"'

# Regenerate the CFPlugInFactories UUID so it can't collide with BlackHole's
# (same post-build step BlackHole's own installer performs).
PLIST="$OUT/VSC.driver/Contents/Info.plist"
awk '{sub(/'"$FACTORY_UUID_OLD"'/,"'"$FACTORY_UUID_NEW"'")}1' "$PLIST" > "$OUT/Temp.plist"
mv "$OUT/Temp.plist" "$PLIST"

echo "Built: $OUT/VSC.driver"
echo "Identity check:"
/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$PLIST"
grep -o "$FACTORY_UUID_NEW" "$PLIST" >/dev/null && echo "  factory UUID regenerated OK"
