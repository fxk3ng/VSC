#include "DeviceList.h"
#include "SystemAudio.h"
#include "Upmix.h"
#include <CoreAudio/CoreAudio.h>
#include <AudioToolbox/AudioToolbox.h>

namespace
{
    // One CoreAudio channel label for each channel, or nothing.
    std::vector<unsigned> speakerLabels (const juce::String& uid);

    constexpr const char* kOldAggregateUid = "com.felix.vsc.aggregate";
    juce::String str (const std::string& s) { return juce::String::fromUTF8 (s.c_str(), (int) s.size()); }

    std::vector<devicelist::DeviceInfo> list (bool input)
    {
        std::vector<devicelist::DeviceInfo> out;
        const auto loopback = systemaudio::loopbackDevice();
        for (auto id : systemaudio::devices())
        {
            if (id == loopback || systemaudio::channels (id, input) <= 0) continue;
            devicelist::DeviceInfo d;
            d.name = str (systemaudio::name (id));
            d.uid  = str (systemaudio::uid (id));
            if (d.uid.startsWith (kOldAggregateUid) || d.name.contains ("VSC 16ch")) continue;
            d.outputChannels = systemaudio::channels (id, false);
            d.inputChannels  = systemaudio::channels (id, true);
            d.isAggregate    = systemaudio::isAggregate (id);
            if (! input && d.outputChannels > 2)
                for (int c = 1; c <= d.outputChannels; ++c) d.channelNames.add (str (systemaudio::channelName (id, c, false)));
            out.push_back (std::move (d));
        }
        return out;
    }
}

namespace devicelist
{
    std::vector<DeviceInfo> outputs() { return list (false); }
    std::vector<DeviceInfo> inputs()  { return list (true); }

    juce::String juceName (const juce::String& uid, bool input)
    {
        // Same order and same numbering as JUCE's CoreAudioIODeviceType::scanForDevices.
        juce::StringArray names;
        int index = -1;
        for (auto id : systemaudio::devices())
        {
            if (systemaudio::channels (id, input) <= 0) continue;
            if (str (systemaudio::uid (id)) == uid) index = names.size();
            names.add (str (systemaudio::name (id)));
        }
        names.appendNumbersToDuplicates (false, true);
        return index >= 0 ? names[index] : juce::String();
    }

    std::vector<int> speakerRoles (const juce::String& uid)
    {
        static const std::vector<unsigned> labels[] = {                       // in the order of Upmix::Role; the first one there counts
            { kAudioChannelLabel_Left }, { kAudioChannelLabel_Right }, { kAudioChannelLabel_Center }, { kAudioChannelLabel_LFEScreen },
            { kAudioChannelLabel_LeftSurround, kAudioChannelLabel_LeftSurroundDirect }, { kAudioChannelLabel_RightSurround, kAudioChannelLabel_RightSurroundDirect },
            { kAudioChannelLabel_RearSurroundLeft }, { kAudioChannelLabel_RearSurroundRight },
            { kAudioChannelLabel_VerticalHeightLeft, kAudioChannelLabel_LeftTopMiddle }, { kAudioChannelLabel_VerticalHeightRight, kAudioChannelLabel_RightTopMiddle },
            { kAudioChannelLabel_TopBackLeft, kAudioChannelLabel_LeftTopRear }, { kAudioChannelLabel_TopBackRight, kAudioChannelLabel_RightTopRear },
            { kAudioChannelLabel_LeftTopMiddle }, { kAudioChannelLabel_RightTopMiddle }, { kAudioChannelLabel_LeftWide }, { kAudioChannelLabel_RightWide } };
        static_assert (std::size (labels) == Upmix::numRoles);
        const auto known = speakerLabels (uid);
        std::vector<int> roles (known.size(), -1);
        for (size_t r = 0; r < std::size (labels); ++r)
            [&] { for (auto label : labels[r]) for (size_t c = 0; c < known.size(); ++c) if (roles[c] < 0 && known[c] == label) { roles[c] = (int) r; return; } }();
        return roles;
    }

    std::unique_ptr<juce::AudioIODeviceType> createType()
    {
        return std::unique_ptr<juce::AudioIODeviceType> (juce::AudioIODeviceType::createAudioIODeviceType_CoreAudio());
    }

    void removeOldAggregates()
    {
        for (auto id : systemaudio::devices())
            if (systemaudio::isAggregate (id) && str (systemaudio::uid (id)).startsWith (kOldAggregateUid))
                AudioHardwareDestroyAggregateDevice (id);
    }
}

namespace
{
    std::vector<unsigned> speakerLabels (const juce::String& uid)
    {
        const auto device = systemaudio::deviceForUid (uid.toStdString());
        const AudioObjectPropertyAddress a { kAudioDevicePropertyPreferredChannelLayout, kAudioObjectPropertyScopeOutput, kAudioObjectPropertyElementMain };
        UInt32 size = 0;
        if (device == 0 || AudioObjectGetPropertyDataSize (device, &a, 0, nullptr, &size) != noErr || size < sizeof (AudioChannelLayout)) return {};
        std::vector<char> data (size);
        if (AudioObjectGetPropertyData (device, &a, 0, nullptr, &size, data.data()) != noErr) return {};
        auto* l = reinterpret_cast<const AudioChannelLayout*> (data.data());
        if (l->mChannelLayoutTag != kAudioChannelLayoutTag_UseChannelDescriptions)        // a short name for a known one: spell it out
        {
            const bool bits = l->mChannelLayoutTag == kAudioChannelLayoutTag_UseChannelBitmap;
            const auto what = bits ? kAudioFormatProperty_ChannelLayoutForBitmap : kAudioFormatProperty_ChannelLayoutForTag;
            const UInt32 key = bits ? (UInt32) l->mChannelBitmap : l->mChannelLayoutTag;
            if (AudioFormatGetPropertyInfo (what, sizeof (key), &key, &size) != noErr || size < sizeof (AudioChannelLayout)) return {};
            std::vector<char> full (size);
            if (AudioFormatGetProperty (what, sizeof (key), &key, &size, full.data()) != noErr) return {};
            data.swap (full);
            l = reinterpret_cast<const AudioChannelLayout*> (data.data());
        }
        std::vector<unsigned> labels;
        const size_t room = (data.size() - offsetof (AudioChannelLayout, mChannelDescriptions)) / sizeof (AudioChannelDescription);
        for (size_t i = 0; i < std::min ((size_t) l->mNumberChannelDescriptions, room); ++i) labels.push_back (l->mChannelDescriptions[i].mChannelLabel);
        return labels;
    }
}
