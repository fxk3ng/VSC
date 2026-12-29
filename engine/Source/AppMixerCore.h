#pragma once

#include "AppMixer.h"
#include "PeakMeter.h"
#include "TabLevels.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <map>
#include <mutex>
#include <set>

//==============================================================================
// What the app mixer does alike on every system: faders, what is saved of them, who turns
// down whom, meters. How the apps are found, heard and turned down is up to the system:
// mac/AppMixer.mm (process taps) and linux/AppMixer.cpp (the streams of PipeWire).
//==============================================================================
struct AppMixer::Impl
{
    struct Entry
    {
        virtual ~Entry() = default;

        // One app, potentially SEVERAL audio-producing processes (browsers render
        // audio in helper processes): one fader, one row in the mixer.
        int pid = 0;                                   // stable public id: on a Mac the owning app's pid
        std::string name, icon, bundleId;
        PeakMeter meter;                            // what the user sees
        std::atomic<float> energy { 0.0f };         // mean square, for the tabs of a browser (TabLevels.h)
        std::atomic<float> level { 0.0f };          // falls much faster: decides when a master is quiet
        std::atomic<double> heardAt { 0.0 };        // meterClock: last sound, or last time its output ran
        std::atomic<float> gain  { 1.0f };          // user fader
        std::atomic<float> duck  { 1.0f };          // ducking multiplier (1 = none)
        std::atomic<bool>  isTrigger { false };     // master: its audio ducks the slaves
        std::atomic<bool>  isExempt  { false };     // neither master nor slave
        std::atomic<bool>  controlled { false };

        // Audio thread: one block of the app as it goes into VSC, so after its gain. sum: of
        // the squares of both channels.
        void heard (float peak, float sum, int frames) noexcept
        {
            const double now = meterClock(), dt = std::clamp (now - lastBlock, 0.0, 0.25);
            lastBlock = now;
            meter.push (peak, now);
            if (peak > 1.0e-4f) heardAt.store (now, std::memory_order_relaxed);
            const float square = frames > 0 ? sum / (2.0f * (float) frames) : 0.0f, late = energy.load (std::memory_order_relaxed);
            average += (square - average) * (1.0f - std::exp ((float) -dt / tablevels::averageSeconds));
            if (average < 1.0e-10f) average = 0;
            energy.store (late + (average - late) * (1.0f - std::exp ((float) -dt / tablevels::reportSeconds)), std::memory_order_relaxed);
            const float held = level.load (std::memory_order_relaxed) * (float) std::exp (-dt / 0.066);
            level.store (std::max (peak, held > PeakMeter::nothing ? held : 0.0f), std::memory_order_relaxed);
        }

    private:
        float average = 0;                          // audio thread only: the energy, but not late
        double lastBlock = 0;                       // audio thread only
    };
    using Entries = std::vector<std::shared_ptr<Entry>>;

    static std::unique_ptr<Impl> create();          // the one of this system

    virtual ~Impl() = default;
    virtual void shutdown() = 0;
    virtual void applyControl (const std::shared_ptr<Entry>&) = 0;      // gain or duck has changed. Any thread
    virtual void setWriterRunning (bool) {}
    virtual void mixInto (float*, float*, int) noexcept {}

    bool available = false;
    std::mutex mtx;                                    // guards `entries` (snapshot for getApps)
    Entries entries;

    // The one table of app gains, keyed by bundle ID: loaded from disk, kept up to
    // date by every fader move, and what is saved. An app that starts later, or
    // again, gets its gain from here.
    std::mutex savedMtx;
    std::map<std::string, float> savedGains;

    // Cross-app ducking. Masters (triggers) duck every app that is not exempt
    // by `duckLin` while they produce audio (peak above `threshold`), held for
    // `holdMs` after they fall quiet so speech gaps do not pump. The gain change
    // is a smooth ramp, applied via each entry's `duck` multiplier.
    struct DuckConfig
    {
        bool  enabled   = false;
        float duckLin   = 0.1f;    // -20 dB
        float attackMs  = 80.0f;
        float releaseMs = 400.0f;
        float threshold = 0.02f;   // trigger "is making sound" peak level
        float holdMs    = 400.0f;
    };
    std::mutex duckMtx;
    DuckConfig duckCfg;
    std::set<std::string> triggerBundles, exemptBundles;
    struct Browser { double byTabUntil = 0, masterUntil = 0; };
    std::map<std::string, Browser> tabBrowsers;      // by bundle prefix
    double triggerActiveUntil = 0;   // these four under duckMtx

    // A new entry takes over what belongs to its app: the fader of the one before it (`prev`),
    // else what the app was left at, and its role. Returns whether it has a fader off 0 dB.
    bool begin (Entry&, const Entries& prev);

    bool duckTick();
    bool isDucking();
    void reportBrowser (const std::string& prefix, bool byTab, bool masterPlays);
    std::vector<App> getApps();
    std::string getIcon (uint32_t id);
    std::vector<std::pair<std::string, float>> getGainsByBundle();
    void setDuckConfig (const DuckSettings&);
    DuckSettings getDuckConfig();
    void applyGainsByBundle (const std::vector<std::pair<std::string, float>>&);
    void setSavedGains (const std::vector<std::pair<std::string, float>>&);
    void setGain (uint32_t id, float gain);

    // 0 .. +6 dB, the fader's range. Every gain passes through here, whether it
    // comes from the UI, a scene, a profile or an edited file.
    static float safeGain (float g) { return std::isfinite (g) ? std::min (2.0f, std::max (0.0f, g)) : 1.0f; }

    // Seconds of a clock that never jumps.
    static double seconds() { return meterClock(); }
};
