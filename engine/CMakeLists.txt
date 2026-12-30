cmake_minimum_required(VERSION 3.22)

# Minimum macOS the built app runs on. Without this CMake stamps the binary with
# the *host* OS version (e.g. 26.x), which then refuses to launch on older macOS.
# 14.4 is the first version with everything the per-app mixer needs (CoreAudio
# process taps).
if(APPLE AND NOT DEFINED CMAKE_OSX_DEPLOYMENT_TARGET)
    set(CMAKE_OSX_DEPLOYMENT_TARGET "14.4" CACHE STRING "Minimum macOS version" FORCE)
endif()

project(VSCEngine VERSION 1.5.0 LANGUAGES C CXX)
if(APPLE)
    enable_language(OBJC OBJCXX)
    set(VSC_SYSTEM mac)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(VSC_SYSTEM linux)
    include(GNUInstallDirs)
else()
    message(FATAL_ERROR "VSC runs on macOS and Linux")
endif()

# ---- License: this engine is AGPLv3 (JUCE used under its AGPLv3 option). ----

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
endif()

include(FetchContent)

# ---- JUCE 8 ----
FetchContent_Declare(
    juce
    GIT_REPOSITORY https://github.com/juce-framework/JUCE.git
    GIT_TAG        8.0.4
    GIT_SHALLOW    TRUE
)
FetchContent_MakeAvailable(juce)

# Patches for JUCE. Applied once; later runs find them in place.
#   Mac:   it handles device notifications on CoreAudio's thread and can crash when a device
#          is closed at that moment.
#   Linux: it looks for WebKit under names that only the packages for developers have, and the
#          process with the page goes on for ever, at full load, if the app ends the hard way.
if(APPLE)
    set(VSC_JUCE_PATCH "${CMAKE_CURRENT_SOURCE_DIR}/patches/juce-coreaudio-notifications.patch")
else()
    set(VSC_JUCE_PATCH "${CMAKE_CURRENT_SOURCE_DIR}/patches/juce-linux-webkit.patch")
endif()
execute_process(COMMAND git apply --reverse --check "${VSC_JUCE_PATCH}"
                WORKING_DIRECTORY "${juce_SOURCE_DIR}" RESULT_VARIABLE VSC_PATCH_MISSING OUTPUT_QUIET ERROR_QUIET)
if(VSC_PATCH_MISSING)
    execute_process(COMMAND git apply "${VSC_JUCE_PATCH}"
                    WORKING_DIRECTORY "${juce_SOURCE_DIR}" RESULT_VARIABLE VSC_PATCH_FAILED)
    if(VSC_PATCH_FAILED)
        message(FATAL_ERROR "Could not apply ${VSC_JUCE_PATCH} to JUCE")
    endif()
endif()
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${VSC_JUCE_PATCH}")

# ---- cpp-httplib (single-header, INTERFACE target httplib::httplib) ----
# Our control server is a plain localhost JSON API — no HTTPS/compression. Disable
# httplib's auto-detection of OpenSSL/zlib/brotli so it doesn't hard-link Homebrew
# dylibs (e.g. /opt/homebrew/opt/brotli), which are built for the host macOS and
# absent on a clean target machine — that would stop the app launching on Sequoia.
set(HTTPLIB_USE_OPENSSL_IF_AVAILABLE OFF CACHE BOOL "" FORCE)
set(HTTPLIB_USE_ZLIB_IF_AVAILABLE    OFF CACHE BOOL "" FORCE)
set(HTTPLIB_USE_BROTLI_IF_AVAILABLE  OFF CACHE BOOL "" FORCE)
FetchContent_Declare(
    httplib
    GIT_REPOSITORY https://github.com/yhirose/cpp-httplib.git
    GIT_TAG        v0.18.3
    GIT_SHALLOW    TRUE
)
FetchContent_MakeAvailable(httplib)

if(APPLE)
    set(VSC_PRODUCT "VSC Engine")
else()
    set(VSC_PRODUCT "vsc-engine")
endif()

juce_add_gui_app(VSCEngine
    PRODUCT_NAME "${VSC_PRODUCT}"
    NEEDS_WEB_BROWSER TRUE          # Linux: the headers of WebKitGTK. It is loaded while running, if it is there.
    BUNDLE_ID    com.felix.vsc.engine
    # App icon (JUCE generates the .icns and wires up CFBundleIconFile). Drawn in packaging/icon.
    # JUCE puts one size into it; VSCEngineFinalize brings the one with all of them.
    ICON_BIG "${CMAKE_CURRENT_SOURCE_DIR}/../VSCAppIcon.png"
    # Reading VSC 16ch is an audio INPUT, which macOS gates behind microphone
    # (TCC) permission. Without this the app gets a silent input stream when
    # launched from Finder. This declares usage so macOS prompts to grant access.
    MICROPHONE_PERMISSION_ENABLED TRUE
    MICROPHONE_PERMISSION_TEXT "VSC reads the sound of your Mac through its own virtual sound device, and a microphone if you choose one."
    # Per-app transport control (play/pause/next) drives scriptable players such
    # as Spotify and Music via Apple events, which macOS gates behind Automation
    # (TCC). Prompted lazily, on the first transport press for each target app.
    SEND_APPLE_EVENTS_PERMISSION_ENABLED TRUE
    SEND_APPLE_EVENTS_PERMISSION_TEXT "VSC uses this to play, pause and skip tracks in apps like Spotify and Music from the VSC mixer."
    # The window shows the web interface from this Mac's own http://localhost.
    PLIST_TO_MERGE "<plist><dict><key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict></dict></plist>"
)

juce_generate_juce_header(VSCEngine)

target_include_directories(VSCEngine PRIVATE Source)
target_sources(VSCEngine PRIVATE
    Source/Main.cpp
    Source/AudioEngine.cpp
    Source/InputEngine.cpp
    Source/MeasureTool.cpp
    Source/OutputGuard.cpp
    Source/Upmix.cpp
    Source/Formats.cpp
    Source/PluginHost.cpp
    Source/AppMixer.cpp
    Source/MultiBandEq.cpp
    Source/SpectrumAnalyzer.cpp
    Source/ControlServer.cpp
    Source/ControlJson.cpp
    Source/ControlSound.cpp
    Source/ControlSpeakers.cpp
    Source/ControlSource.cpp
    Source/ControlApps.cpp
    Source/ControlMeasure.cpp
    Source/ControlMidi.cpp
    Source/ControlSync.cpp
    Source/MidiDevices.cpp
)

# What differs from system to system, behind the same headers.
if(APPLE)
    target_sources(VSCEngine PRIVATE
        Source/mac/SystemAudio.cpp      # CoreAudio
        Source/mac/DeviceList.cpp
        Source/mac/ClockLock.cpp
        Source/mac/AppMixerWriter.cpp
        Source/mac/AppMixer.mm          # per-app mixer (CoreAudio process taps)
        Source/mac/MediaControl.mm      # per-app transport (AppleScript / media keys)
        Source/mac/NowPlaying.mm        # track metadata from player apps (AppleScript)
        Source/mac/Permissions.mm
        Source/mac/BrowserSetup.mm
        Source/mac/MenuBar.mm           # the icon in the menu bar and its panel
        Source/mac/AudioUnits.mm
    )
    # Objective-C++ with ARC. (AudioUnits.mm manages its memory itself.)
    set_source_files_properties(Source/mac/AppMixer.mm Source/mac/MediaControl.mm Source/mac/NowPlaying.mm Source/mac/Permissions.mm Source/mac/BrowserSetup.mm Source/mac/MenuBar.mm
                                PROPERTIES COMPILE_FLAGS "-fobjc-arc")
else()
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(PIPEWIRE REQUIRED IMPORTED_TARGET libpipewire-0.3>=0.3.65)
    pkg_check_modules(GIO REQUIRED IMPORTED_TARGET gio-2.0 gio-unix-2.0)
    target_sources(VSCEngine PRIVATE
        Source/linux/Graph.cpp          # what PipeWire has: devices, apps, connections
        Source/linux/SystemAudio.cpp
        Source/linux/DeviceList.cpp
        Source/linux/SoundDevice.cpp    # a PipeWire filter as an audio device for JUCE
        Source/linux/AppMixer.cpp       # per-app mixer (the volumes of the streams)
        Source/linux/Players.cpp        # per-app transport and track metadata (MPRIS)
        Source/linux/DesktopApps.cpp    # names and icons of apps, browsers, file manager
        Source/linux/MenuBar.cpp        # the icon beside the clock and its panel
        Source/linux/AudioUnits.cpp     # there are none
        Source/linux/Small.cpp          # what a Mac needs and Linux does not
    )
    target_link_libraries(VSCEngine PRIVATE PkgConfig::PIPEWIRE PkgConfig::GIO)
    # We talk to PipeWire ourselves, so ALSA is only for MIDI (DeviceList.cpp does not offer its sound devices).
    target_compile_definitions(VSCEngine PRIVATE JUCE_ALSA=1 JUCE_JACK=0)
endif()

# The web UI is copied into the app. This path is only a fallback for development;
# a release leaves it out, so that no path of the build machine ends up in the app.
option(VSC_DEV_WEBUI "Fall back to webui/dist in the source folder" ON)
if(VSC_DEV_WEBUI)
    target_compile_definitions(VSCEngine PRIVATE VSC_WEBUI_DIR="${CMAKE_CURRENT_SOURCE_DIR}/../webui/dist")
endif()
target_compile_definitions(VSCEngine PRIVATE
    JUCE_WEB_BROWSER=1
    JUCE_USE_CURL=0
    JUCE_PLUGINHOST_VST3=1          # no VST2: it needs an SDK that Steinberg no longer licenses
    JUCE_PLUGINHOST_AU=$<BOOL:${APPLE}>
    VSC_CONTROL_PORT=8777
    CPPHTTPLIB_LISTEN_BACKLOG=64    # the default of 5 drops connections when a page opens several at once
    VSC_VERSION="${PROJECT_VERSION}"
)

if(APPLE)
    set(VSC_AU_FRAMEWORKS "-framework AudioUnit" "-framework CoreAudioKit" "-framework AVFAudio")   # to host Audio Units
    set(VSC_AU_SOURCES Source/mac/AudioUnits.mm)
    # macOS merges C++ symbols of the same name between a program and what it loads. Many
    # plugins are made with JUCE, too, in another version: one that would use our code
    # with its own data crashes. So whatever loads plugins exports nothing.
    set(VSC_HIDE "-Wl,-no_exported_symbols")
else()
    set(VSC_AU_FRAMEWORKS "")
    set(VSC_AU_SOURCES Source/linux/AudioUnits.cpp)
    set(VSC_HIDE "-Wl,--exclude-libs,ALL,--as-needed")     # a program on Linux exports nothing unless asked to
endif()

target_link_libraries(VSCEngine PRIVATE
    ${VSC_AU_FRAMEWORKS}
    httplib::httplib
    juce::juce_audio_utils          # pulls audio_basics/devices/processors + gui
    juce::juce_dsp
    juce::juce_recommended_config_flags
    juce::juce_recommended_lto_flags
    juce::juce_recommended_warning_flags
)
if(APPLE)
    target_link_libraries(VSCEngine PRIVATE
        "-framework AVFoundation"       # microphone permission
        "-framework AppKit"             # NSRunningApplication / NSImage for app icons
        "-framework WebKit"             # the interface in the app window
    )
endif()

target_link_options(VSCEngine PRIVATE "${VSC_HIDE}")

set(VSC_WEBUI_DIST "${CMAKE_CURRENT_SOURCE_DIR}/../webui/dist")

# The per-app mixer taps other apps' audio, which macOS gates behind the
# "audio recording" (TCC) permission. JUCE has no plist flag for it, so inject
# NSAudioCaptureUsageDescription into the built Info.plist and re-ad-hoc-sign.
#
# This MUST run after VSCEngine and ALL of its post-build steps: JUCE copies the
# app icon (Icon.icns) and RecentFilesMenuTemplate.nib into the bundle as its own
# final post-build (it beats even a DEFERred POST_BUILD), so signing as a POST_BUILD
# on VSCEngine leaves those unsealed ("a sealed resource is missing or invalid").
# A separate ALL target that depends on VSCEngine is guaranteed to run last.
set(VSC_AUDIO_CAPTURE_MSG "VSC reads the sound of other apps to show their level and to set their volume.")
# Helper that puts the sound back as it was when the engine is gone.
if(APPLE)
    add_executable(vsc-output-guard Source/mac/OutputGuardMain.cpp Source/mac/SystemAudio.cpp)
    target_link_libraries(vsc-output-guard PRIVATE "-framework CoreAudio" "-framework CoreFoundation")
else()
    add_executable(vsc-output-guard Source/linux/OutputGuardMain.cpp)
    target_link_libraries(vsc-output-guard PRIVATE PkgConfig::PIPEWIRE)
endif()
target_include_directories(vsc-output-guard PRIVATE Source)

# Looks at plugins in a process of its own, so that a bad one cannot end the sound.
juce_add_console_app(vsc-plugin-check PRODUCT_NAME "vsc-plugin-check")
target_include_directories(vsc-plugin-check PRIVATE Source)
target_sources(vsc-plugin-check PRIVATE Source/PluginCheckMain.cpp ${VSC_AU_SOURCES})
target_compile_definitions(vsc-plugin-check PRIVATE JUCE_PLUGINHOST_VST3=1 JUCE_PLUGINHOST_AU=$<BOOL:${APPLE}> JUCE_USE_CURL=0 JUCE_WEB_BROWSER=0)
target_link_libraries(vsc-plugin-check PRIVATE ${VSC_AU_FRAMEWORKS} juce::juce_audio_processors juce::juce_recommended_config_flags
                      juce::juce_recommended_lto_flags juce::juce_recommended_warning_flags)
target_link_options(vsc-plugin-check PRIVATE "${VSC_HIDE}")

if(APPLE)
add_custom_target(VSCEngineFinalize ALL VERBATIM
    COMMAND ${CMAKE_COMMAND} -E copy $<TARGET_FILE:vsc-output-guard> "$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/MacOS/"
    COMMAND ${CMAKE_COMMAND} -E copy "${CMAKE_CURRENT_SOURCE_DIR}/../packaging/icon/VSC.icns" "$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/Resources/Icon.icns"
    COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/Helpers"
    COMMAND ${CMAKE_COMMAND} -E copy $<TARGET_FILE:vsc-plugin-check> "$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/Helpers/"
    # Bundle the built web UI into Contents/Resources/webui so the app is
    # self-contained on any machine — otherwise it only knows the dev-tree
    # absolute path (VSC_WEBUI_DIR), which is absent elsewhere and leaves the
    # control server with nothing to serve at "/".
    #
    # This lives here, not in a POST_BUILD on VSCEngine, because a POST_BUILD only
    # runs when the target actually relinks: rebuilding just the web UI then left
    # a STALE copy inside the app while webui/dist was current, and the app served
    # the old bundle. This target is ALL with no outputs, so it always runs — and
    # still lands before the codesign below, which must cover the copied files.
    COMMAND sh -c
    "SRC=\"${VSC_WEBUI_DIST}\"; DST=\"$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/Resources/webui\"; \
     if [ -f \"$SRC/index.html\" ]; then rm -rf \"$DST\"; mkdir -p \"$DST\"; cp -R \"$SRC/\" \"$DST/\"; \
     else echo 'VSCEngine: webui/dist not built — app will fall back to the dev path; run npm run build in webui/'; fi"
    # The browser extensions, for the "Install browser plugin" button. Firefox keeps
    # the add-on only if Mozilla has signed it: scripts/sign_firefox_addon.sh.
    COMMAND sh -c
    "SRC=\"${CMAKE_CURRENT_SOURCE_DIR}/..\"; DST=\"$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/Resources/extensions\"; \
     rm -rf \"$DST\"; mkdir -p \"$DST\"; \
     for b in chrome firefox; do mkdir \"$DST/$b\"; cp \"$SRC/$b-extension/\"*.js* \"$DST/$b/\"; done; \
     cp \"$SRC/firefox-extension/\"*.png \"$DST/firefox/\"; \
     if [ -f \"$SRC/signed/firefox.xpi\" ]; then cp \"$SRC/signed/firefox.xpi\" \"$DST/\"; fi"
    COMMAND sh -c
    "PLIST=\"$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/Info.plist\"; \
     /usr/libexec/PlistBuddy -c 'Set :NSAudioCaptureUsageDescription ${VSC_AUDIO_CAPTURE_MSG}' \"$PLIST\" 2>/dev/null \
       || /usr/libexec/PlistBuddy -c 'Add :NSAudioCaptureUsageDescription string ${VSC_AUDIO_CAPTURE_MSG}' \"$PLIST\"; \
     codesign --force --sign - \"$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/MacOS/vsc-output-guard\" \"$<TARGET_BUNDLE_CONTENT_DIR:VSCEngine>/Helpers/vsc-plugin-check\" \"$<TARGET_BUNDLE_DIR:VSCEngine>\"")
add_dependencies(VSCEngineFinalize VSCEngine vsc-output-guard vsc-plugin-check)
else()
    include(linux.cmake)
endif()

# ---- Offline tests: DSP without any audio device. Run with ctest. ----
option(VSC_BUILD_TESTS "Build the offline engine tests" ON)
if(VSC_BUILD_TESTS)
    enable_testing()
    add_executable(vsc_dsp_tests tests/dsp_tests.cpp Source/MultiBandEq.cpp Source/SpectrumAnalyzer.cpp Source/Upmix.cpp Source/Formats.cpp)
    target_compile_definitions(vsc_dsp_tests PRIVATE JUCE_STANDALONE_APPLICATION=1 JUCE_USE_CURL=0)
    target_link_libraries(vsc_dsp_tests PRIVATE juce::juce_dsp juce::juce_recommended_warning_flags)
    add_test(NAME dsp COMMAND vsc_dsp_tests)

    # A real VST3 effect that crashes, hangs or delays on demand, and what hosts it.
    juce_add_plugin(vsc_test_effect PRODUCT_NAME "VSC Test Effect" COMPANY_NAME "VSC" BUNDLE_ID com.felix.vsc.testeffect
        PLUGIN_MANUFACTURER_CODE Vscx PLUGIN_CODE Test FORMATS VST3 VST3_CATEGORIES Fx Dynamics VST3_AUTO_MANIFEST FALSE COPY_PLUGIN_AFTER_BUILD FALSE)
    target_sources(vsc_test_effect PRIVATE tests/plugin/TestEffect.cpp)
    target_compile_definitions(vsc_test_effect PUBLIC JUCE_USE_CURL=0 JUCE_WEB_BROWSER=0 JUCE_VST3_CAN_REPLACE_VST2=0)
    target_link_libraries(vsc_test_effect PRIVATE juce::juce_audio_processors PUBLIC juce::juce_recommended_config_flags)
    get_target_property(VSC_TEST_EFFECT vsc_test_effect_VST3 JUCE_PLUGIN_ARTEFACT_FILE)

    juce_add_console_app(vsc_plugin_tests)
    target_include_directories(vsc_plugin_tests PRIVATE Source)
    target_sources(vsc_plugin_tests PRIVATE tests/plugin_tests.cpp Source/PluginHost.cpp ${VSC_AU_SOURCES})
    target_compile_definitions(vsc_plugin_tests PRIVATE JUCE_PLUGINHOST_VST3=1 JUCE_PLUGINHOST_AU=$<BOOL:${APPLE}> JUCE_USE_CURL=0 JUCE_WEB_BROWSER=0 JUCE_MODAL_LOOPS_PERMITTED=1)
    target_link_libraries(vsc_plugin_tests PRIVATE ${VSC_AU_FRAMEWORKS} juce::juce_audio_processors juce::juce_recommended_config_flags juce::juce_recommended_warning_flags)
    target_link_options(vsc_plugin_tests PRIVATE "${VSC_HIDE}")
    add_dependencies(vsc_plugin_tests vsc_test_effect_VST3 vsc-plugin-check)
    get_filename_component(VSC_TEST_EFFECT_DIR "${VSC_TEST_EFFECT}" DIRECTORY)
    add_test(NAME plugin COMMAND vsc_plugin_tests "${VSC_TEST_EFFECT_DIR}" $<TARGET_FILE:vsc-plugin-check>)

    add_executable(vsc_server_tests tests/server_tests.cpp)
    add_test(NAME server COMMAND vsc_server_tests)

    # The real app without audio, on a port and in a settings folder of its own.
    find_package(Python3 COMPONENTS Interpreter)
    if(Python3_FOUND)
        if(APPLE)
            add_executable(vsc_quit_app tests/quit_app.m)
            target_link_libraries(vsc_quit_app PRIVATE "-framework AppKit")
            add_executable(vsc_windows tests/windows.m)
            set_source_files_properties(tests/windows.m PROPERTIES COMPILE_FLAGS "-fobjc-arc")
            target_link_libraries(vsc_windows PRIVATE "-framework AppKit")
            set(VSC_WINDOWS $<TARGET_FILE:vsc_windows>)
        else()
            add_executable(vsc_quit_app tests/quit_app.c)
        endif()
        add_executable(vsc_midi_device tests/midi_device.cpp)
        target_compile_definitions(vsc_midi_device PRIVATE JUCE_STANDALONE_APPLICATION=1 JUCE_USE_CURL=0 JUCE_JACK=0)
        target_link_libraries(vsc_midi_device PRIVATE juce::juce_audio_devices juce::juce_recommended_warning_flags)
        add_test(NAME server_integration
                 COMMAND Python3::Interpreter -I "${CMAKE_CURRENT_SOURCE_DIR}/tests/server_integration.py"
                         $<TARGET_FILE:VSCEngine> $<TARGET_FILE:vsc_quit_app> "${VSC_TEST_EFFECT}" $<TARGET_FILE:vsc_midi_device> ${VSC_WINDOWS})
    endif()
endif()
