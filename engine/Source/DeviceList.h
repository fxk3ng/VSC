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

    // What the outputs of this device are, as set in Audio MIDI Setup ("Configure
    // Speakers"): one CoreAudio channel label for each channel, or nothing.
    std::vector<unsigned> speakerLabels (const juce::String& uid);

    // Earlier versions left aggregate devices behind when they crashed.
    void removeOldAggregates();
}
