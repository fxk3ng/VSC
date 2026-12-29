#pragma once

#include <memory>
#include <string>
#include <juce_audio_devices/juce_audio_devices.h>
#include "Graph.h"

//==============================================================================
// SoundDevice: a device of JUCE that is a filter in the graph of PipeWire. Its inputs are
// connected to a microphone or to what the apps play into the virtual device, its outputs to
// the loudspeakers or to the virtual device.
//
// All of them run in one cycle, from the clock of the output. So what the engine reads from
// the virtual device goes to the loudspeakers in the same cycle, and nothing has to be kept
// in step. The size of a block may change at any time, because PipeWire takes the smallest
// one that somebody asks for; the callback never gets more at once than what was announced.
//==============================================================================
namespace pipewire
{
    struct DeviceNames { juce::StringArray names; std::vector<std::string> uids; };
    DeviceNames deviceNames (bool input);                     // numbered if alike, as JUCE wants them

    std::unique_ptr<juce::AudioIODeviceType> createDeviceType();
}
