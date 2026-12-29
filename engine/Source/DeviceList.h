#pragma once

#include <juce_audio_devices/juce_audio_devices.h>
#include <vector>

//==============================================================================
// The devices a user can choose from, and how to open one of them in JUCE.
//==============================================================================
namespace devicelist
{
    struct DeviceInfo
    {
        juce::String name;
        juce::String uid;
        int outputChannels = 0;
        int inputChannels = 0;
        bool isAggregate = false;
        juce::StringArray channelNames;   // of the outputs; empty if the driver has none
    };

    // Real outputs / inputs: everything except the virtual device VSC runs on.
    std::vector<DeviceInfo> outputs();
    std::vector<DeviceInfo> inputs();

    // JUCE opens devices by name and numbers identical names ("Interface (2)").
    // This returns the name JUCE uses for exactly this device, or empty.
    juce::String juceName (const juce::String& uid, bool input);

    // Which loudspeaker is on which channel of this device, as set in Audio MIDI Setup
    // ("Configure Speakers") or given by PipeWire: one Upmix::Role for each channel, -1 for
    // one that is something else, or that a channel before it already is. Empty: nobody knows.
    std::vector<int> speakerRoles (const juce::String& uid);

    // The sound system of this computer for JUCE, which opens the devices.
    std::unique_ptr<juce::AudioIODeviceType> createType();
    struct Manager : juce::AudioDeviceManager
    {
        void createAudioDeviceTypes (juce::OwnedArray<juce::AudioIODeviceType>& list) override { list.add (createType().release()); }
    };

    // Earlier versions left aggregate devices behind when they crashed.
    void removeOldAggregates();
}
