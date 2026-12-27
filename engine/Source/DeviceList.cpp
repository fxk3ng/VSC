#include "DeviceList.h"
#include "CoreAudioUtil.h"
#include <AudioToolbox/AudioToolbox.h>

namespace
{
    constexpr const char* kOldAggregateUid = "com.felix.vsc.aggregate";
    juce::String str (const std::string& s) { return juce::String::fromUTF8 (s.c_str(), (int) s.size()); }

    std::vector<devicelist::DeviceInfo> list (bool input)
    {
        std::vector<devicelist::DeviceInfo> out;
        const auto loopback = coreaudio::loopbackDevice();
        for (auto id : coreaudio::devices())
        {
            if (id == loopback || coreaudio::channels (id, input) <= 0) continue;
            devicelist::DeviceInfo d;
            d.name = str (coreaudio::name (id));
            d.uid  = str (coreaudio::uid (id));
            if (d.uid.startsWith (kOldAggregateUid) || d.name.contains ("VSC 16ch")) continue;
            d.outputChannels = coreaudio::channels (id, false);
            d.inputChannels  = coreaudio::channels (id, true);
            d.isAggregate    = coreaudio::isAggregate (id);
            if (! input && d.outputChannels > 2)
                for (int c = 1; c <= d.outputChannels; ++c) d.channelNames.add (str (coreaudio::channelName (id, c, false)));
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
        for (auto id : coreaudio::devices())
        {
            if (coreaudio::channels (id, input) <= 0) continue;
            if (str (coreaudio::uid (id)) == uid) index = names.size();
            names.add (str (coreaudio::name (id)));
        }
        names.appendNumbersToDuplicates (false, true);
        return index >= 0 ? names[index] : juce::String();
    }

    std::vector<unsigned> speakerLabels (const juce::String& uid)
    {
        const auto device = coreaudio::deviceForUid (uid.toStdString());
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

    void removeOldAggregates()
    {
        for (auto id : coreaudio::devices())
            if (coreaudio::isAggregate (id) && str (coreaudio::uid (id)).startsWith (kOldAggregateUid))
                AudioHardwareDestroyAggregateDevice (id);
    }
}
