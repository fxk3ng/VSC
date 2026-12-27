#pragma once

#include <vector>
#include <juce_audio_processors/juce_audio_processors.h>

// The Audio Units of this Mac, Apple's own ones included. macOS keeps a list of them,
// so nothing is loaded here, and hundreds of them take a moment only.
struct AudioUnitInfo
{
    juce::PluginDescription d;                                // what JUCE needs to load it
    juce::String file;                                        // the component it is in
    juce::int64 version = 0;
    bool runsHere = true;                                     // made for this kind of processor
    bool isExtension = false;                                 // version 3: an app extension
};

namespace audiounits
{
    constexpr const char* prefix = "AudioUnit:";              // of PluginDescription::fileOrIdentifier
    inline bool is (const juce::String& pathOrId) { return pathOrId.startsWith (prefix); }

    // Effects and instruments. In a test (VSC_TEST_PLUGINS) only those by Apple.
    std::vector<AudioUnitInfo> all();
}
