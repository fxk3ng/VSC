#pragma once

#include <juce_audio_devices/juce_audio_devices.h>
#include "ProcessTapManager.h"

//==============================================================================
// AppMixerWriter — opens VSC 16ch as an OUTPUT device and writes the per-app
// mixer's controlled-app audio into VSC channels 1/2. This puts gain-adjusted
// apps BACK INTO VSC (so VSC metering, DAW capture, and the normal VSC → engine →
// output path all see them). JUCE-managed, exactly like InputEngine writes the
// mic into VSC, so it coexists with the engine's VSC read without conflict.
//
// Runs continuously once started; writes silence when no app is being adjusted.
//==============================================================================
class AppMixerWriter : private juce::AudioIODeviceCallback
{
public:
    explicit AppMixerWriter (ProcessTapManager& m) : mixer (m) {}
    ~AppMixerWriter() override { stop(); }

    // Message thread, about once a second and after device changes: opens the
    // virtual device, and again if it was gone (driver restarted, coreaudiod
    // restarted). While there is no writer, no app may be muted for us.
    void keepRunning();
    void stop();

private:
    void audioDeviceIOCallbackWithContext (const float* const* inputChannelData,
                                           int numInputChannels,
                                           float* const* outputChannelData,
                                           int numOutputChannels,
                                           int numSamples,
                                           const juce::AudioIODeviceCallbackContext& context) override;
    void audioDeviceAboutToStart (juce::AudioIODevice*) override {}
    void audioDeviceStopped() override {}

    juce::String start (const juce::String& loopbackName);

    juce::AudioDeviceManager dm;
    juce::uint32 lastAttempt = 0;
    ProcessTapManager& mixer;
    bool active = false;
};
