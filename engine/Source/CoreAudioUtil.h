#pragma once

#include <CoreAudio/CoreAudio.h>
#include <string>
#include <vector>

//==============================================================================
// Small CoreAudio helpers without JUCE, shared by the engine, the app mixer and
// the output guard helper. All strings are UTF-8.
//==============================================================================
namespace coreaudio
{
    std::vector<AudioObjectID> devices();
    std::string name (AudioObjectID);
    std::string uid  (AudioObjectID);
    AudioObjectID deviceForUid (const std::string& uid);   // 0 if absent
    int  channels (AudioObjectID, bool input);
    std::string channelName (AudioObjectID, int channel, bool input);   // from 1; often empty
    bool isAggregate (AudioObjectID);
    double nominalRate (AudioObjectID);

    // The virtual device that apps play into. "VSC 16ch" if its driver is
    // installed, otherwise an installed BlackHole (16ch first, then the one with
    // the most channels). Both are the same driver, so everything works alike.
    // Returns 0 if there is none.
    AudioObjectID loopbackDevice();
    std::string   loopbackUid();

    // System-wide default devices. `alerts` is the one for system sounds.
    AudioObjectID defaultOutput (bool alerts = false);
    bool setDefaultOutput (AudioObjectID, bool alerts = false);

    // macOS keeps the Mac awake for every program with running audio, and ours never
    // stops. This takes only this program out of that count: a player still keeps
    // the Mac awake while it plays.
    void allowSleep();

    // True while another program records from a real (not virtual) input. Siri's
    // always-on listener does not count: it never plays anything back.
    bool microphoneInUseByOthers();
}
