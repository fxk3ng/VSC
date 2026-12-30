#!/usr/bin/env bash
# Collects the licence texts of everything inside the app into one file, which
# the app shows under Settings > Licences. Run it after changing a dependency.
# The same for the Android app.
# usage: collect_licenses.sh [engine build folder]
set -euo pipefail
cd "$(dirname "$0")/.."
DEPS="${1:-engine/build}/_deps"; J="$DEPS/juce-src"; M="$J/modules"; N=webui/node_modules
OUT=webui/public/licenses.txt
part() {   # title, file, [last line of the file to use]
  [ -f "$2" ] || { echo "missing: $2" >&2; exit 1; }
  printf '\n\n%s\n%s\n%s\n\n' "$(printf '=%.0s' {1..78})" "$1" "$(printf '=%.0s' {1..78})"
  if [ -n "${3:-}" ]; then sed -n "1,$3p" "$2"; else cat "$2"; fi | tr -d '\r'
}
{
cat <<'T'
VSC, sound control for macOS and Linux
Copyright (C) 2026 Felix Knauff

The engine and the web interface are free software: you can redistribute and/or
modify them under the terms of the GNU Affero General Public License, version 3
or later. They come WITHOUT ANY WARRANTY. The source code is at
https://github.com/fxk3ng/VSC and part of every release (VSC-<version>-source.tar.gz).

On macOS the sound device "VSC 16ch" is a separate program. It is a modified build of
BlackHole 0.7.1, Copyright (C) 2019-2026 Existential Audio Inc., under the GNU
General Public License, version 3. Only its name, identifiers and version
number were changed. VSC is not made, supported or endorsed by Existential Audio.

VST is a registered trademark of Steinberg Media Technologies GmbH. VSC is not made,
supported or endorsed by Steinberg.

This file contains the licence of VSC first, then those of the parts it uses.
T
part "VSC: GNU Affero General Public License, version 3" LICENSE
part "BlackHole 0.7.1 (sound device): GNU General Public License, version 3" driver/LICENSE
part "JUCE 8.0.4 (used under the AGPLv3)" "$J/LICENSE.md"
part "HarfBuzz (part of JUCE)" "$M/juce_graphics/fonts/harfbuzz/COPYING"
part "SheenBidi (part of JUCE)" "$M/juce_graphics/unicode/sheenbidi/LICENSE"
part "libpng (part of JUCE)" "$M/juce_graphics/image_formats/pnglib/LICENSE"
part "Independent JPEG Group's software (part of JUCE)" "$M/juce_graphics/image_formats/jpglib/README"
part "zlib (part of JUCE)" "$M/juce_core/zip/zlib/zlib.h" 29
V="$M/juce_audio_processors/format_types/VST3_SDK"
part "Steinberg VST3 SDK 3.7.12: interfaces and base (part of JUCE, used under the GPLv3, the text of which is above)" "$V/LICENSE.txt"
part "Steinberg VST3 SDK 3.7.12: helper classes (part of JUCE)" "$V/public.sdk/LICENSE.txt"
part "FLAC (part of JUCE)" "$M/juce_audio_formats/codecs/flac/Flac Licence.txt"
part "Ogg Vorbis (part of JUCE)" "$M/juce_audio_formats/codecs/oggvorbis/Ogg Vorbis Licence.txt"
part "PipeWire (headers, in VSC for Linux)" scripts/licenses/PipeWire.txt
part "cpp-httplib" "$DEPS/httplib-src/LICENSE"
part "React, React DOM, Scheduler" "$N/react/LICENSE"
part "Barlow Semi Condensed (font)" "$N/@fontsource/barlow-semi-condensed/LICENSE"
part "AutoEq (headphone corrections, github.com/jaakkopasanen/AutoEq). The measurements come from the people and sites named next to each headphone." scripts/licenses/AutoEq.txt
} > "$OUT.new"; mv "$OUT.new" "$OUT"
echo "$OUT: $(wc -l < "$OUT") lines"

OUT=android/app/src/main/assets/licenses.txt; mkdir -p "$(dirname "$OUT")"
{
cat <<'T'
VSC Remote, for Android
Copyright (C) 2026 Felix Knauff

VSC Remote is free software: you can redistribute and/or modify it under the
terms of the GNU Affero General Public License, version 3 or later. It comes
WITHOUT ANY WARRANTY. The source code is at https://github.com/fxk3ng/VSC, in
the folder android, and part of every release (VSC-<version>-source.tar.gz).

It contains AndroidX and Jetpack Compose, Copyright The Android Open Source
Project; Kotlin, kotlinx.coroutines and kotlinx.serialization, Copyright
JetBrains s.r.o. and contributors; ZXing, Copyright ZXing authors; and the
annotations of JSpecify, Copyright The JSpecify Authors. All of them are used
under the Apache License, version 2.0.

This file contains the licence of VSC first, then those of the parts.
T
part "VSC Remote: GNU Affero General Public License, version 3" LICENSE
part "AndroidX, Jetpack Compose, Kotlin, ZXing, JSpecify: Apache License, version 2.0" scripts/licenses/Apache-2.0.txt
part "Barlow Semi Condensed (font)" "$N/@fontsource/barlow-semi-condensed/LICENSE"
} > "$OUT.new"; mv "$OUT.new" "$OUT"
echo "$OUT: $(wc -l < "$OUT") lines"
