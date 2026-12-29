#pragma once

#include <juce_audio_devices/juce_audio_devices.h>
#include <juce_audio_utils/juce_audio_utils.h>
#include "PeakMeter.h"
#include "EqRack.h"
#include "Router.h"
#include "ClockLock.h"
#include "DeviceList.h"
#include "OutputGuard.h"
#include "SpectrumAnalyzer.h"
#include "InputEngine.h"
#include "AppMixer.h"
#include "AppMixerWriter.h"
#include "BassManager.h"
#include "FeedbackGuard.h"
#include "MonitorStage.h"
#include "OutputPatch.h"
#include "MeasureTool.h"
#include "PluginHost.h"
#include "SignalPatch.h"
#include "SourceMix.h"
#include "SpeakerNoise.h"
#include "Upmix.h"
#include <functional>
#include <thread>

//==============================================================================
// The playback: what the apps send to the virtual device goes through the EQ, the
// room, upmix, crossover and wires to the output the user has chosen. Both devices are
// open at once, and ClockLock keeps them in step. A change of the output leaves the
// sound settings alone. The microphone has an engine of its own, InputEngine.
//==============================================================================
class AudioEngine : private juce::AudioIODeviceCallback,
                    private juce::ChangeListener,
                    private juce::Timer
{
public:
    AudioEngine();
    ~AudioEngine() override;

    // Start on a default output. Returns empty on success, else an error message
    // (non-fatal to the app; the engine keeps trying when devices change).
    juce::String start();

    // Use this output from now on and come back to it whenever it is connected.
    // If it cannot be opened, the previous one keeps playing.
    juce::String switchOutput (const juce::String& uid);
    // The same for a device that may not be connected right now (at launch).
    void restoreOutput (const juce::String& uid);

    // Audio format forwarded to the device setup (0 = device default). Applying
    // reopens the current output (and the input engine) with the new values.
    juce::String setAudioParams (double sampleRate, int bufferSize);
    double getReqSampleRate() const { return reqSampleRate.load(); }   // 0 = auto (for persistence)
    int    getReqBufferSize() const { return reqBufferSize.load(); }

    // What is open right now. Callable from any thread: the devices themselves
    // may only be touched on the message thread, which publishes this copy.
    struct DeviceState
    {
        juce::String status { "not started" }, outputUid, preferredOutputUid;
        double sampleRate = 0.0;
        int bufferSize = 0;
        std::vector<double> sampleRates;
        std::vector<int> bufferSizes;
    };
    DeviceState getDeviceState() const { std::lock_guard<std::mutex> lk (stateMtx); return state; }

    void stop();

    std::vector<devicelist::DeviceInfo> listOutputs();
    juce::String getCurrentOutputUid() const   { return getDeviceState().outputUid; }
    juce::String getPreferredOutputUid() const { return getDeviceState().preferredOutputUid; }
    // Fired (on the message thread) after the output device changed, from any cause:
    // chosen, unplugged or plugged in again. Empty UID: no output. ControlServer uses it to swap per-device profiles.
    std::function<void(const juce::String&)> onOutputChanged;
    // Channels of the output bus: those of the device, 2 if it plays on one pair, or those in the list of the plan.
    int getNumOutputChannels() const { return outputPatch.busChannels (currentPhysOutChannels.load()); }
    // Where the wires of the router lead to: the same, or a signal for each loudspeaker.
    int getNumRouterOutputs() const { const auto p = outputPatch.get(); return ! p.signals ? getNumOutputChannels() : p.layout == Upmix::two ? 2 : Upmix::shape (p.layout, p.sub).count; }

    // The channels of the open device to play on, and whether there is a signal for each
    // loudspeaker. From any thread; it fades and does not reopen anything. Silent until the
    // first call. chooseOutputPlan is asked, on the message thread, before another
    // device opens, so that nothing ever starts on the wrong channels.
    void setOutputPlan (const OutputPatch::Plan&);
    OutputPatch::Plan getOutputPlan() const { return outputPatch.get(); }
    std::function<OutputPatch::Plan(const juce::String& uid)> chooseOutputPlan;
    Upmix& getUpmix() { return upmix; }
    SignalPatch& getSignalPatch() { return signalPatch; }
    // How the channels of a source with a known format get to the signals; to be set in front of the plan
    // that it is made for. channels: what each of them carries (Formats.h), -1: nothing. The
    // microphone is kept from all that it plays.
    void setSourceMix (const SourceMix::Config&, const std::array<int, Router::kMaxIn>& channels);
    float getSourceDb() const { return sourceMix.getDb(); }          // what "same loudness" adds
    BassManager& getBass() { return bass; }                          // both belong to the plan
    SpeakerNoise& getNoise() { return noise; }

    juce::String getStatusText() const { return getDeviceState().status; }
    ClockLock::Status getClockStatus() const { return clockLock.getStatus(); }
    // Two stages, one after the other: what the headphones or loudspeakers need, or
    // just taste, and what the room does to the loudspeakers in it. The second one
    // stays when a preset or another correction is loaded into the first.
    EqRack& getEq() { return eq; }
    EqRack& getRoomEq() { return roomEq; }
    Router& getRouter() { return router; }

    // Input-processing engine (mic -> input EQ/mix -> VSC). Off until a physical
    // input device is chosen; see InputEngine.
    InputEngine& getInput() { return input; }

    // Per-application mixer (CoreAudio process taps). Monitoring only in Phase A.
    AppMixer& getAppMixer() { return appMixer; }
    FeedbackGuard& getFeedbackGuard() { return feedbackGuard; }
    MeasureTool& getMeasure() { return measure; }
    PluginHost& getPlugins() { return plugins; }

    // Output monitor controls (transient; not persisted). Mono fold, dim,
    // and mute applied at the final output stage.
    void setMonitorMono (bool b) { monitor.mono.store (b); }
    void setMonitorDim  (bool b) { monitor.dim.store (b); }
    void setMonitorMute (bool b) { monitor.mute.store (b); }
    bool getMonitorMono() const { return monitor.mono.load(); }
    bool getMonitorDim()  const { return monitor.dim.load(); }
    bool getMonitorMute() const { return monitor.mute.load(); }
    std::vector<float> getSpectrumIn() { return analyzerIn.getMagnitudesDb(); }
    std::vector<float> getSpectrumOutMono() { return analyzerOutMono.getMagnitudesDb(); }
    std::vector<float> getSpectrumOutL() { return analyzerOutL.getMagnitudesDb(); }
    std::vector<float> getSpectrumOutR() { return analyzerOutR.getMagnitudesDb(); }

    // Diagnostics: signal levels + callback activity (for the /api/levels probe).
    struct Levels { float inPeak; float outPeak; long callbacks; int numIn; int numOut; };
    Levels getLevels() const
    {
        return { inPeak.load(), outPeak.load(), callbackCount.load(), lastNumIn.load(), lastNumOut.load() };
    }

    // Per-channel meters: VSC input (pre-route) and output (post-EQ), peak w/ decay.
    struct Meters { std::array<float, Router::kMaxIn> inputs; std::array<float, OutputPatch::kMaxBus> outputs; std::array<float, Router::kMaxOut> signals; };
    Meters getMeters() const
    {
        Meters m;
        for (int i = 0; i < Router::kMaxIn;  ++i) m.inputs[(size_t) i]  = inMeter[(size_t) i].load (std::memory_order_relaxed);
        for (int o = 0; o < OutputPatch::kMaxBus; ++o) m.outputs[(size_t) o] = outMeter[(size_t) o].load (std::memory_order_relaxed);
        for (int o = 0; o < Router::kMaxOut; ++o) m.signals[(size_t) o] = signalMeter[(size_t) o].load (std::memory_order_relaxed);
        return m;
    }

    // The microphone is written into the same virtual device that the output plays.
    // So by default it may not use a channel that is wired to the output, no matter
    // what a preset or a saved state says: that would put it on the speakers.
    // Listening to it is a choice that ends with the session, and with every change
    // of the output or the microphone.
    void setMicMonitoring (bool on);
    bool isMicMonitoring() const { return micMonitoring.load(); }

private:
    void updateMicBlock (const Router::Config* coming = nullptr);
    void takePlan (const OutputPatch::Plan&);
    void nameChannels (bool named);                               // of the virtual device, after what they carry
    std::array<int, Router::kMaxIn> carried {};                   // guarded by micBlockMtx, like the next two
    SourceMix::Gains mixNow {}, mixBefore {};                     // what the source plays now, without a mix nothing, and what may still fade out
    bool mixed = false;
    std::atomic<bool> micMonitoring { false };
    std::mutex micBlockMtx;

    // juce::AudioIODeviceCallback
    void audioDeviceIOCallbackWithContext (const float* const* inputChannelData,
                                           int numInputChannels,
                                           float* const* outputChannelData,
                                           int numOutputChannels,
                                           int numSamples,
                                           const juce::AudioIODeviceCallbackContext& context) override;
    void audioDeviceAboutToStart (juce::AudioIODevice* device) override;
    void audioDeviceStopped() override;

    // juce::ChangeListener — device hot-plug / fallback handling (message thread).
    void changeListenerCallback (juce::ChangeBroadcaster* source) override;

    void timerCallback() override;
    void prepareAll (double sampleRate, int blockSize);           // while no callback runs
    void runTestSignal();
    std::thread testSignal;                                       // only with VSC_TEST_SIGNAL
    std::atomic<bool> stopTestSignal { false };

    // All of these on the message thread.
    void checkDevices();                                          // bring the open devices in line with what exists
    juce::String openOutput (juce::String uid, const OutputPatch::Plan* plan = nullptr);   // input = loopback, output = uid; empty uid = none
    void closeDevices();
    juce::String moveTo (const juce::String& uid);                // open, or stay where we are
    void publish();                                               // refresh DeviceState, report a changed output
    juce::String pickDefaultOutputUid();

    devicelist::Manager deviceManager;
    ClockLock clockLock;               // runs the virtual device at the output's speed
    OutputGuard outputGuard;           // gives the Mac its own output back when we are gone
    Router router;
    PluginSlot plugin;                 // before the EQ: what corrects the loudspeakers stays next to them
    EqRack eq, roomEq;
    InputEngine input;
    AppMixer appMixer;
    AppMixerWriter appWriter { appMixer };   // writes the per-app mix back into VSC
    MonitorStage monitor;              // mono / dim / mute
    FeedbackGuard feedbackGuard;       // output feedback/howl protection + limiter
    OutputPatch outputPatch;           // the channels of the device it all goes to
    SourceMix sourceMix;               // in the place of the router's wires, for a source with a format
    Upmix upmix;                       // left and right to more loudspeakers, after the plugin, before their EQ
    BassManager bass;                  // from the signals to the one for the subwoofers
    SignalPatch signalPatch;           // from the signals to the channels of the output
    SpeakerNoise noise;
    std::vector<float> front[Router::kMaxOut], signal[Router::kMaxOut];   // what goes into the upmix, and what comes out
    MeasureTool measure;               // sweeps for measuring loudspeakers
    double meterTau = PeakMeter::fallSeconds * 48000.0;   // meter fall time constant in samples
    SpectrumAnalyzer analyzerIn;       // pre-EQ (source, mono-summed)
    SpectrumAnalyzer analyzerOutMono;  // post-EQ, mono downmix
    SpectrumAnalyzer analyzerOutL;     // post-EQ, left channel
    SpectrumAnalyzer analyzerOutR;     // post-EQ, right channel

    juce::String currentPhysUid;          // open output, empty = none
    juce::String preferredUid;            // what the user chose, even if unplugged
    juce::String loopbackName;            // JUCE's name of the virtual device we opened
    juce::String reportedUid;             // last value given to onOutputChanged
    juce::uint32 lastFailure = 0;         // do not hammer a device that fails to open
    bool retry = false;
    std::atomic<int> currentPhysOutChannels { 2 };
    std::atomic<double> reqSampleRate { 0.0 };   // requested audio format (0 = device default)
    std::atomic<int>    reqBufferSize { 0 };
    mutable std::mutex stateMtx;
    DeviceState state;

    // Phase-1 safety: input is pinned to VSC; the callback refuses to route unless
    // the open input really is VSC (guards the brief window during a hot-plug).
    std::atomic<bool> routingSafe { false };
    bool reactingToChange = false;                  // message thread only: we are the change
    std::shared_ptr<int> aliveToken = std::make_shared<int> (0);
    bool started = false;                           // hot-plug handling active only after start()


    std::atomic<float> inPeak  { 0.0f };
    std::atomic<float> outPeak { 0.0f };
    std::atomic<long>  callbackCount { 0 };
    std::atomic<int>   lastNumIn  { -1 };
    std::atomic<int>   lastNumOut { -1 };
    std::atomic<float> inMeter  [Router::kMaxIn]  {};
    std::atomic<float> outMeter [OutputPatch::kMaxBus] {}, signalMeter [Router::kMaxOut] {};

    juce::String status { "not started" };     // message thread; others use getDeviceState()

    PluginHost plugins { plugin, input.getPlugin() };       // the last one here, so the first one to go
};
