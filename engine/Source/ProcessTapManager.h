#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <string>
#include <utility>
#include <vector>

//==============================================================================
// ProcessTapManager - per-application audio via CoreAudio process taps
// (macOS 14.4+). Enumerates audio-producing apps, resolves name + icon, and taps
// each one for a live per-app meter.
//
// Per-app gain: an app is "controlled" only while its fader is off 0 dB. A
// controlled app is muted-when-tapped (removed from VSC) and its gain-adjusted
// audio is pushed into a ring buffer; the audio engine's output callback pulls
// that via mixInto() and adds it to the physical output. So per-app volume is
// applied at the output stage - no writing back into VSC, no device conflict.
//
// Requires the "audio recording" TCC permission (NSAudioCaptureUsageDescription).
// On < macOS 14.4 or without permission, isAvailable() is false / getApps() empty.
//==============================================================================
class ProcessTapManager
{
public:
    ProcessTapManager();
    ~ProcessTapManager();

    bool isAvailable() const;

    struct App
    {
        uint32_t id = 0;      // owning app's pid — stable while the app lives, even
                              // as its audio helper processes come and go
        int      pid = 0;
        std::string name;
        bool        hasIcon = false;   // the picture itself: getIcon()
        std::string bundleId; // for transport-control capability (see MediaControl)
        float    level = 0;   // current peak meter [0..1]
        float    gain = 1;    // linear; 1 = unity
        float    energy = 0;  // mean square of the last moments, for TabLevels.h
        float    passes = 1;  // gain, and turned down for a master
        bool     inUse = false;                          // it plays, or did a moment ago
        static constexpr double keepSeconds = 600;       // how long that moment lasts
    };

    void refresh();                       // no-op; enumeration runs on a worker
    std::vector<App> getApps();
    std::string getIcon (uint32_t id);    // PNG, empty if there is none
    void setGain (uint32_t id, float gain);

    // Per-app gains that outlive the app itself, keyed by bundle ID (a pid is
    // meaningless across sessions). setSavedGains() is applied to apps as they
    // appear, so a player launched later still comes up at its last setting.
    std::vector<std::pair<std::string, float>> getGainsByBundle();
    void setSavedGains (const std::vector<std::pair<std::string, float>>& gains);

    // Recall a scene's gains: set every listed app (by bundle ID) to its gain and
    // every OTHER app back to unity, running apps immediately and later ones as
    // they appear. Distinct from setSavedGains, which never overrides a fader the
    // user has already moved.
    void applyGainsByBundle (const std::vector<std::pair<std::string, float>>& gains);

    // Cross-app ducking. Every app has one role, stored by bundle ID:
    //   master  (triggers) while it produces audio, the slaves are turned down by `db`
    //   neither (exempt)   left alone
    //   slave              all others
    struct DuckSettings
    {
        bool enabled = false;
        float db = 20.0f;              // reduction amount, positive
        float attackMs = 80.0f, releaseMs = 400.0f, threshold = 0.02f;
        std::vector<std::string> triggers, exempt;   // bundle IDs
    };
    void setDucking (const DuckSettings& s);
    DuckSettings getDucking();

    // The audio of a browser is one stream, so roles of single tabs are carried out by
    // the browser extension. To be called at every sync of the extension; it expires.
    //   byTab         its tabs have roles of their own: leave the app as a whole alone
    //   masterPlays   one of its master tabs can be heard
    // `bundlePrefix` matches release channels too, e.g. com.google.Chrome.canary.
    void reportBrowser (const std::string& bundlePrefix, bool byTab, bool masterPlays);
    bool isDucking();                    // slaves are to be turned down right now

    // Whether mixInto() is being called. If not, no app is muted for the mixer.
    void setWriterRunning (bool on);

    // Tear down all taps deterministically. Call before the audio devices close
    // (AudioEngine::stop) so quitting while audio plays can't hang. Idempotent;
    // the destructor calls it too.
    void shutdown();

    // Called from the audio thread: add the summed gain-adjusted audio of all
    // controlled apps into the given stereo output (contiguous, stride 1).
    void mixInto (float* left, float* right, int numSamples) noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl;
};
