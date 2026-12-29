#pragma once

#include <array>
#include <atomic>
#include <juce_audio_devices/juce_audio_devices.h>
#include "PeakMeter.h"
#include "EqRack.h"
#include "Router.h"
#include "DeviceList.h"
#include <mutex>
#include "SpectrumAnalyzer.h"
#include "PluginSlot.h"

//==============================================================================
// InputEngine — the optional input-processing path. It opens a chosen physical
// input device (mic / interface) as the INPUT and VSC 16ch as the OUTPUT, then
// runs:  mic in -> input EQ -> plugin -> input mixer -> VSC out.  Writing to VSC's output
// channels injects the processed signal into VSC's loopback, so any DAW/app
// recording "VSC 16ch" captures it. This is a second, independent
// AudioDeviceManager + callback from the output AudioEngine; VSC is shared
// (the loopback driver allows multiple clients).
//
// Off by default: no input device selected → the engine is torn down and does
// nothing. The default mixer injects the mic onto VSC channels 3/4 so it is
// DAW-recordable but NOT monitored by the output path (which defaults to VSC
// 1/2). Whatever is wired here, channels that the output plays stay closed to the
// microphone unless the user asks to hear it: AudioEngine::setMicMonitoring().
//==============================================================================
class InputEngine : private juce::AudioIODeviceCallback,
                    private juce::ChangeListener
{
public:
    static constexpr int kMaxOut = 8;                    // channels of VSC that the microphone can go to

    InputEngine();
    ~InputEngine() override;

    std::vector<devicelist::DeviceInfo> listInputs() { return devicelist::inputs(); }

    // Start / switch to a physical input UID. Empty (or not found) tears the
    // engine down (input processing off). Returns empty on success else a message.
    // The choice is remembered: if the device is unplugged, it resumes when it is back.
    juce::String switchInput (const juce::String& inputUid);
    void restoreInput (const juce::String& inputUid);   // same, for a device that may be missing now
    void stop();

    // Message thread:
    void checkDevice();                                 // stop if unplugged, resume if back
    void reopen();                                      // apply a new audio format

    // Callable from any thread.
    juce::String getCurrentInputUid() const   { std::lock_guard<std::mutex> lk (stateMtx); return pubUid; }
    juce::String getPreferredInputUid() const { std::lock_guard<std::mutex> lk (stateMtx); return pubPreferred; }
    juce::String getStatusText() const        { std::lock_guard<std::mutex> lk (stateMtx); return pubStatus; }
    // Audio format forwarded from AudioEngine (0 = default); applied on next open.
    void setAudioParams (double sampleRate, int bufferSize) { reqSampleRate = sampleRate; reqBufferSize = bufferSize; }
    int  getNumInputChannels() const { return physInChannels.load(); }
    bool isActive() const { return active.load(); }

    EqRack& getEq()     { return eqIn; }
    Router& getRouter() { return routerIn; }
    PluginSlot& getPlugin() { return plugin; }

    // Mono spectra for the input EQ plot: raw mic (pre-EQ) and processed (post-EQ).
    std::vector<float> getSpectrumRaw() { return analyzerRaw.getMagnitudesDb(); }
    std::vector<float> getSpectrumProc() { return analyzerProc.getMagnitudesDb(); }

    // Per-channel meters: physical input (pre-process) + VSC destination (post).
    struct Meters { std::array<float, Router::kMaxIn> inputs; std::array<float, kMaxOut> outputs; };
    Meters getMeters() const
    {
        Meters m;
        for (int i = 0; i < Router::kMaxIn;  ++i) m.inputs[(size_t) i]  = inMeter[(size_t) i].load (std::memory_order_relaxed);
        for (int o = 0; o < kMaxOut; ++o) m.outputs[(size_t) o] = outMeter[(size_t) o].load (std::memory_order_relaxed);
        return m;
    }

private:
    void audioDeviceIOCallbackWithContext (const float* const* inputChannelData,
                                           int numInputChannels,
                                           float* const* outputChannelData,
                                           int numOutputChannels,
                                           int numSamples,
                                           const juce::AudioIODeviceCallbackContext& context) override;
    void audioDeviceAboutToStart (juce::AudioIODevice* device) override;
    void audioDeviceStopped() override;
    void changeListenerCallback (juce::ChangeBroadcaster* source) override;

    juce::String openInput (juce::String inputUid);
    void publish();

    devicelist::Manager dm;
    EqRack eqIn;
    PluginSlot plugin;                  // after the EQ: what corrects the microphone stays next to it
    Router routerIn;
    juce::AudioBuffer<float> scratch;   // writable copy of the mic input for EQ
    SpectrumAnalyzer analyzerRaw;       // mic, pre-EQ
    SpectrumAnalyzer analyzerProc;      // mic, post-EQ (what feeds the mixer)

    juce::String currentInputUid;
    juce::String chosenInputName;      // device name we asked JUCE to open as input
    juce::String preferredUid;         // what the user chose, even if unplugged
    juce::uint32 lastFailure = 0;
    std::atomic<int> physInChannels { 0 };
    std::atomic<bool> active { false };
    double reqSampleRate = 0.0;        // audio format from AudioEngine (0 = default)
    int    reqBufferSize = 0;

    double meterTau = PeakMeter::fallSeconds * 48000.0;   // meter fall time constant in samples
    std::atomic<bool> routingSafe { false };
    std::atomic<float> inMeter  [Router::kMaxIn]  {};
    std::atomic<float> outMeter [kMaxOut] {};

    juce::String status { "input: off" };        // message thread
    mutable std::mutex stateMtx;
    juce::String pubUid, pubPreferred, pubStatus { "input: off" };
};
