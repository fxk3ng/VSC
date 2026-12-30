#!/usr/bin/env bash
# Builds everything for a release into release/: installer, source code, browser
# extensions, the Android app and checksums. Needs Xcode, CMake and Node, but no Developer ID.
# The app is left out if there is no Android SDK. Who signs it: android/app/build.gradle.kts.
#
# With a Developer ID later, set these two and the result is signed:
#   VSC_SIGN_APP="Developer ID Application: ..."
#   VSC_SIGN_PKG="Developer ID Installer: ..."      (then notarise the .pkg)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"; OUT="$ROOT/release"; W="$OUT/work"
VERSION=$(sed -n 's/^project(VSCEngine VERSION \([0-9.]*\).*/\1/p' engine/CMakeLists.txt)
SIGN_APP="${VSC_SIGN_APP:--}"
mkdir -p "$W"

echo "== VSC $VERSION: web UI"
( cd webui && npm ci --silent && npm run build --silent )

echo "== engine (Apple silicon and Intel) and driver"
cmake -S engine -B "$W/engine" -DCMAKE_BUILD_TYPE=Release -DVSC_BUILD_TESTS=OFF -DVSC_DEV_WEBUI=OFF \
      -DCMAKE_OSX_ARCHITECTURES="arm64;x86_64" > "$W/engine.log"
cmake --build "$W/engine" --config Release -j "$(sysctl -n hw.perflevel0.physicalcpu 2>/dev/null || echo 4)" >> "$W/engine.log" 2>&1 \
  || { tail -30 "$W/engine.log"; exit 1; }
scripts/build_driver.sh "$W/driver" > "$W/driver.log" 2>&1 || { tail -30 "$W/driver.log"; exit 1; }

echo "== installer"
A="$W/root-app"; D="$W/root-driver"; rm -rf "$A" "$D"
mkdir -p "$A/Applications/Utilities" "$D/Library/Audio/Plug-Ins/HAL"
ditto "$W/engine/VSCEngine_artefacts/Release/VSC Engine.app" "$A/Applications/VSC Engine.app"
cp packaging/uninstall.sh "$A/Applications/Utilities/Uninstall VSC.command"; chmod 755 "$A/Applications/Utilities/Uninstall VSC.command"
ditto "$W/driver/VSC.driver" "$D/Library/Audio/Plug-Ins/HAL/VSC.driver"
strip -S "$D/Library/Audio/Plug-Ins/HAL/VSC.driver/Contents/MacOS/VSC" 2>/dev/null   # debug entries with paths of this Mac
cp driver/LICENSE "$D/Library/Audio/Plug-Ins/HAL/VSC.driver/Contents/Resources/LICENSE"
OPT=(); [ "$SIGN_APP" = - ] || OPT=(--options runtime --timestamp --entitlements packaging/entitlements.plist)
APP="$A/Applications/VSC Engine.app"
codesign --force ${OPT[@]+"${OPT[@]}"} --sign "$SIGN_APP" "$APP/Contents/MacOS/vsc-output-guard" "$APP/Contents/Helpers/vsc-plugin-check" "$APP"
codesign --force --sign "$SIGN_APP" "$D/Library/Audio/Plug-Ins/HAL/VSC.driver"
codesign --verify --strict "$APP"; codesign --verify --strict "$D/Library/Audio/Plug-Ins/HAL/VSC.driver"

# Always install to /Applications, never over a copy found somewhere else.
pkgbuild --analyze --root "$A" "$W/app.plist" > /dev/null
plutil -replace 0.BundleIsRelocatable -bool NO "$W/app.plist"
pkgbuild --quiet --root "$A" --component-plist "$W/app.plist" --scripts packaging/scripts-app \
         --identifier com.felix.vsc.pkg.app --version "$VERSION" --install-location / "$W/app.pkg"
pkgbuild --analyze --root "$D" "$W/driver.plist" > /dev/null
plutil -replace 0.BundleIsRelocatable -bool NO "$W/driver.plist"
pkgbuild --quiet --root "$D" --component-plist "$W/driver.plist" --scripts packaging/scripts-driver \
         --identifier com.felix.vsc.pkg.driver --version "$VERSION" --install-location / "$W/driver.pkg"
sed "s/@VERSION@/$VERSION/g" packaging/distribution.xml > "$W/distribution.xml"
cp LICENSE "$W/LICENSE.txt"; rm -rf "$W/resources"; cp -R packaging/resources "$W/resources"; mv "$W/LICENSE.txt" "$W/resources/"
PKG="$OUT/VSC-$VERSION.pkg"
SIGN=(); [ -z "${VSC_SIGN_PKG:-}" ] || SIGN=(--sign "$VSC_SIGN_PKG")
productbuild --quiet --distribution "$W/distribution.xml" --resources "$W/resources" --package-path "$W" ${SIGN[@]+"${SIGN[@]}"} "$PKG"

# pkgbuild prints "write: Permission denied" for a protected file attribute of
# macOS (com.apple.provenance). So check that every file arrived unchanged.
rm -rf "$W/check"; pkgutil --expand-full "$PKG" "$W/check"
diff -r "$A" "$W/check/app.pkg/Payload"; diff -r "$D" "$W/check/driver.pkg/Payload"
codesign --verify --deep --strict "$W/check/app.pkg/Payload/Applications/VSC Engine.app"
codesign --verify --strict "$W/check/driver.pkg/Payload/Library/Audio/Plug-Ins/HAL/VSC.driver"
if grep -rlaF "$HOME" "$W/check"; then echo "error: a path of this Mac is inside the installer"; exit 1; fi
echo "installer content checked"

echo "== source code and browser extensions"
git diff --quiet HEAD || echo "warning: there are uncommitted changes; the source archive holds the last commit"
git archive --format=tar.gz --prefix="VSC-$VERSION/" -o "$OUT/VSC-$VERSION-source.tar.gz" HEAD
for b in chrome firefox; do rm -f "$OUT/VSC-tab-control-$b-$VERSION.zip"; ( cd "$b-extension" && zip -qrX "$OUT/VSC-tab-control-$b-$VERSION.zip" . -x '.*' README.md ); done
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"; APK=""
if [ -d "$SDK" ]; then
  echo "== Android app"
  APK="VSC-Remote-$VERSION.apk"
  ( cd android && ANDROID_HOME="$SDK" ./gradlew ${GRADLE:-} -q :app:lintRelease :app:testDebugUnitTest :app:assembleRelease )
  cp android/app/build/outputs/apk/release/app-release.apk "$OUT/$APK"
  "$(ls -d "$SDK"/build-tools/* | tail -1)/apksigner" verify --print-certs "$OUT/$APK" | sed -n 's/^Signer #1 certificate DN: /signed by /p'
fi
( cd "$OUT" && shasum -a 256 VSC-*"$VERSION"*.{pkg,zip} VSC-"$VERSION"-source.tar.gz $APK > SHA256SUMS.txt && cat SHA256SUMS.txt )
