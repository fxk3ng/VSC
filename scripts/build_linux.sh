#!/usr/bin/env bash
# Builds the packages for Linux into release/: .deb, .rpm and .tar.gz, for the processor that
# this runs on. Run it on the oldest system that they are to work on: the program needs the glibc
# of the one that it was built with, or a later one. Releases are built in Debian 12.
#
#   Debian, Ubuntu: apt install g++ cmake ninja-build pkg-config git libpipewire-0.3-dev \
#     libasound2-dev libwebkit2gtk-4.1-dev libgtk-3-dev libfreetype-dev libfontconfig1-dev libx11-dev \
#     libxext-dev libxrandr-dev libxinerama-dev libxcursor-dev rpm file patch
#
# The web UI is built before that, on any system: cd webui && npm ci && npm run build
#
# usage: build_linux.sh [build folder] [folder for the packages] [more options for CMake]
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"; B="${1:-$ROOT/release/work/linux-$(uname -m)}"; OUT="${2:-$ROOT/release}"; shift $(( $# < 2 ? $# : 2 ))
VERSION=$(sed -n 's/^project(VSCEngine VERSION \([0-9.]*\).*/\1/p' engine/CMakeLists.txt)
[ -f webui/dist/index.html ] || { echo "error: build the web UI first: cd webui && npm ci && npm run build"; exit 1; }
mkdir -p "$B" "$OUT"

echo "== VSC $VERSION for $(uname -m)"
cmake -S engine -B "$B" -G Ninja -DCMAKE_BUILD_TYPE=Release -DVSC_BUILD_TESTS=OFF -DVSC_DEV_WEBUI=OFF "$@" > "$B/configure.log" 2>&1 || { tail -30 "$B/configure.log"; exit 1; }
cmake --build "$B" ${VSC_JOBS:+-j "$VSC_JOBS"} > "$B/build.log" 2>&1 || { grep -E "error|FAILED" "$B/build.log" | head -30; exit 1; }

echo "== packages"
rm -rf "$B/packages"
( cd "$B" && cpack -B "$B/packages" > "$B/package.log" 2>&1 ) || { tail -30 "$B/package.log" "$B"/packages/_CPack_Packages/*/*/*.err 2>/dev/null; exit 1; }
rm -rf "$B/check"; mkdir "$B/check"; tar -xzf "$B"/packages/*.tar.gz -C "$B/check"
if grep -rlaF -e "$HOME/" -e "$ROOT" -e "$B" "$B/check"; then echo "error: a path of this computer is inside the packages"; exit 1; fi
# The oldest system that it runs on.
echo "needs $(for f in "$B"/check/*/usr/lib/vsc/vsc-*; do objdump -T "$f"; done | grep -oE '(GLIBC|GLIBCXX)_[0-9.]+' | sort -Vu | awk -F_ '{v[$1]=$2} END {for (k in v) printf "%s %s  ", k, v[k]}')"
cp "$B"/packages/*.deb "$B"/packages/*.rpm "$B"/packages/*.tar.gz "$OUT/"
( cd "$B/packages" && sha256sum -- *.deb *.rpm *.tar.gz )
