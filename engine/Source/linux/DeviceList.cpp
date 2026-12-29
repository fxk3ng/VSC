#include "DeviceList.h"
#include "Graph.h"
#include "SoundDevice.h"
#include "SystemAudio.h"
#include "Upmix.h"

namespace
{
    juce::String str (const std::string& s) { return juce::String::fromUTF8 (s.c_str(), (int) s.size()); }

    std::vector<devicelist::DeviceInfo> list (bool input)
    {
        std::vector<devicelist::DeviceInfo> out;
        for (auto id : systemaudio::devices())
        {
            if (systemaudio::uid (id) == pipewire::Graph::deviceUid || systemaudio::channels (id, input) <= 0) continue;
            devicelist::DeviceInfo d;
            d.name = str (systemaudio::name (id));
            d.uid  = str (systemaudio::uid (id));
            d.outputChannels = systemaudio::channels (id, false);
            d.inputChannels  = systemaudio::channels (id, true);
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
        const auto all = pipewire::deviceNames (input);
        for (size_t i = 0; i < all.uids.size(); ++i) if (str (all.uids[i]) == uid) return all.names[(int) i];
        return {};
    }

    std::vector<int> speakerRoles (const juce::String& uid)
    {
        static const std::vector<const char*> labels[] = {                     // in the order of Upmix::Role; the first one there counts
            { "FL" }, { "FR" }, { "FC" }, { "LFE" }, { "SL", "RL" }, { "SR", "RR" }, { "RL" }, { "RR" }, { "TFL", "TSL" }, { "TFR", "TSR" },
            { "TRL" }, { "TRR" }, { "TSL" }, { "TSR" }, { "FLW" }, { "FRW" } };
        static_assert (std::size (labels) == Upmix::numRoles);
        const auto node = pipewire::Graph::get().nodeNamed (uid.toStdString());
        if (! node) return {};
        const auto ports = node->side (false);
        std::vector<int> roles (ports.size(), -1);
        bool any = false;
        for (size_t r = 0; r < std::size (labels); ++r)
            [&]
            {
                for (auto* label : labels[r])
                    for (size_t c = 0; c < ports.size(); ++c)
                        if (roles[c] < 0 && ports[c].channel == label) { roles[c] = (int) r; any = true; return; }
            }();
        return any ? roles : std::vector<int>();
    }

    std::unique_ptr<juce::AudioIODeviceType> createType() { return pipewire::createDeviceType(); }
    void removeOldAggregates() {}
}
