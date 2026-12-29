#include "AppMixerWriter.h"
#include "SystemAudio.h"
#include "DeviceList.h"

void AppMixerWriter::keepRunning()
{
    const auto name = devicelist::juceName (juce::String (systemaudio::loopbackUid()), false);
    auto* d = dm.getCurrentAudioDevice();
    const bool ok = active && d != nullptr && d->isPlaying() && name == dm.getAudioDeviceSetup().outputDeviceName;
    const auto now = juce::Time::getMillisecondCounter();
    if (ok || (lastAttempt != 0 && now - lastAttempt < 3000)) { mixer.setWriterRunning (ok); return; }
    lastAttempt = now;
    stop();
    mixer.setWriterRunning (name.isNotEmpty() && start (name).isEmpty());
}

juce::String AppMixerWriter::start (const juce::String& loopbackName)
{
    if (dm.getAvailableDeviceTypes().isEmpty())
        dm.initialiseWithDefaultDevices (0, 256);
    for (auto* type : dm.getAvailableDeviceTypes())
        type->scanForDevices();

    auto setup = dm.getAudioDeviceSetup();
    setup.inputDeviceName  = {};             // output only
    setup.outputDeviceName = loopbackName;   // write the app mix back into VSC
    setup.useDefaultInputChannels  = false;
    setup.useDefaultOutputChannels = false;
    setup.inputChannels.clear();
    setup.outputChannels.clear(); setup.outputChannels.setRange (0, 64, true);

    const auto err = dm.setAudioDeviceSetup (setup, true);
    if (err.isNotEmpty())
    {
        juce::Logger::writeToLog ("AppMixerWriter: could not open VSC output: " + err);
        return err;
    }
    dm.addAudioCallback (this);
    active = true;
    juce::Logger::writeToLog ("AppMixerWriter: writing per-app mix into " + loopbackName);
    return {};
}

void AppMixerWriter::stop()
{
    if (! active) return;
    dm.removeAudioCallback (this);
    dm.closeAudioDevice();
    active = false;
}

void AppMixerWriter::audioDeviceIOCallbackWithContext (const float* const*, int,
                                                       float* const* outputChannelData,
                                                       int numOutputChannels,
                                                       int numSamples,
                                                       const juce::AudioIODeviceCallbackContext&)
{
    for (int ch = 0; ch < numOutputChannels; ++ch)
        if (outputChannelData[ch] != nullptr)
            juce::FloatVectorOperations::clear (outputChannelData[ch], numSamples);

    // Add the controlled apps' gain-adjusted audio to VSC out 1/2 (loops back to
    // VSC in 1/2, which the engine reads). No-op when nothing is being adjusted.
    if (numOutputChannels >= 2 && outputChannelData[0] != nullptr && outputChannelData[1] != nullptr)
        mixer.mixInto (outputChannelData[0], outputChannelData[1], numSamples);
}
