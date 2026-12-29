#pragma once

#include <cstdint>
#include <array>
#include <string>
#include <vector>

//==============================================================================
// What the engine asks the sound system of the computer: CoreAudio on a Mac
// (mac/SystemAudio.cpp), PipeWire on Linux (linux/SystemAudio.cpp). No JUCE here,
// because the output guard uses it, too. All strings are UTF-8.
//==============================================================================
namespace systemaudio
{
    using DeviceId = uint32_t;                // an AudioObjectID, or the serial number of a PipeWire node
    constexpr DeviceId noDevice = 0;

    std::vector<DeviceId> devices();
    std::string name (DeviceId);
    std::string uid  (DeviceId);
    DeviceId deviceForUid (const std::string& uid);   // 0 if absent
    int  channels (DeviceId, bool input);
    std::string channelName (DeviceId, int channel, bool input);   // from 1; often empty
    bool isAggregate (DeviceId);
    double nominalRate (DeviceId);

    // Once, before anything is opened.
    //   Mac:   macOS keeps the Mac awake for every program with running audio, and ours never
    //          stops. This takes only this program out of that count: a player still keeps
    //          the Mac awake while it plays.
    //   Linux: makes the virtual device. It is there for as long as VSC runs.
    void begin();

    // The virtual device that apps play into; 0 if there is none.
    //   Mac:   "VSC 16ch" if its driver is installed, otherwise an installed BlackHole (16ch
    //          first, then the one with the most channels). Both are the same driver, so
    //          everything works alike.
    //   Linux: the one that VSC has made.
    DeviceId loopbackDevice();
    std::string   loopbackUid();
    const char* loopbackMissing();                // what to tell the user then

    // What the channels of the virtual device are for the apps: left and right only, or with `named`
    // a loudspeaker for each that carries something (roles of Formats.h, else -1). On a Mac there is
    // nothing to do: apps play their channels one after the other. PipeWire mixes to what is there, by name.
    void setLoopbackChannels (const std::array<int, 16>& roles, bool named);

    // Where to play as long as the user has not chosen anything. "" if the first one will do.
    std::string usualOutput();

    // System-wide default devices. `alerts` is the one for system sounds.
    DeviceId defaultOutput (bool alerts = false);
    bool setDefaultOutput (DeviceId, bool alerts = false);

    // True while another program records from a real (not virtual) input. Siri's
    // always-on listener does not count: it never plays anything back.
    bool microphoneInUseByOthers();
}
