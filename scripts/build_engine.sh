#!/usr/bin/env bash
# Build the web UI, then configure + build the JUCE engine.
# Does NOT need full Xcode — CMake + Command Line Tools clang is enough.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1. Web UI -> webui/dist (served by the engine).
echo "== Building web UI =="
( cd webui && npm install && npm run build )

# 2. Engine (JUCE + cpp-httplib fetched on first configure; that step is slow).
echo "== Configuring engine =="
cmake -S engine -B engine/build -DCMAKE_BUILD_TYPE=Release

echo "== Building engine =="
cmake --build engine/build --config Release -j "$(sysctl -n hw.ncpu)"

echo "Done. App at: engine/build/VSCEngine_artefacts/Release/VSC Engine.app"
