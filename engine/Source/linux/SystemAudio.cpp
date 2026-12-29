#include "SystemAudio.h"
#include "Graph.h"
#include "Formats.h"

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <set>

using pipewire::Graph;
using pipewire::Node;

namespace
{
    bool isSink (const Node& n)   { const auto c = n.get ("media.class"); return c == "Audio/Sink" || c == "Audio/Duplex"; }
    bool isSource (const Node& n) { const auto c = n.get ("media.class"); return c.rfind ("Audio/Source", 0) == 0 || c == "Audio/Duplex"; }
    bool isDevice (const Node& n) { return (isSink (n) || isSource (n)) && ! n.uid().empty(); }
    int priority (const Node& n)  { return std::atoi (n.get ("priority.session").c_str()); }

    // What the channels of the virtual device are called. PipeWire mixes the sound of an app to
    // the loudspeakers that are there.
    //   Left and right only: the rest have numbers, and a film with six channels is mixed down
    //   to two, as on every stereo output.
    //   A loudspeaker for each: then all of them need a name, or it is taken for a device without
    //   any (WirePlumber: module-si-audio-adapter.c). The rest get some that no app plays on.
    //   What an app has for a loudspeaker that is missing goes to the others.
    std::vector<std::string> channelsFor (const std::array<int, 16>& roles, bool named)
    {
        static const char* const names[] = { "FL", "FR", "FC", "LFE", "SL", "SR", "RL", "RR", "TFL", "TFR", "TRL", "TRR", "TSL", "TSR", "FLW", "FRW", "RC", "TC", "TFC" };     // in the order of formats::names
        static_assert (std::size (names) == formats::numRoles);
        static const char* const spare[] = { "BC", "BLC", "BRC", "TFLC", "TFRC", "RLFE", "LFE2", "FLH", "FRH", "FCH", "RLC", "RRC", "LLFE", "FLC", "FRC", "TRC" };
        std::vector<std::string> v;
        std::set<int> had;                                    // two channels with the same: the second one has no name of its own
        size_t next = 0;
        for (int c = 0; c < Graph::deviceChannels; ++c)
        {
            const int role = c < (int) roles.size() ? roles[(size_t) c] : -1;
            if (! named) v.push_back (c < 2 ? names[c] : "AUX" + std::to_string (c));
            else         v.push_back (role >= 0 && had.insert (role).second ? names[role] : spare[next++]);
        }
        return v;
    }

    //---- the volume of the virtual device, which nobody else keeps -----------
    std::string volumeFile()
    {
        const char* config = std::getenv ("XDG_CONFIG_HOME");
        const char* home = std::getenv ("HOME");
        return (config != nullptr && config[0] == '/' ? std::string (config) : std::string (home != nullptr ? home : "") + "/.config") + "/VSC/device-volume";
    }
    Graph::Volume readVolume()
    {
        Graph::Volume v;
        std::ifstream f (volumeFile());
        int mute = 0;
        if (! (f >> mute)) return {};
        v.mute = mute != 0;
        for (float x; f >> x;) if (x >= 0 && x <= 10) v.channels.push_back (x);
        return v;
    }
    void writeVolume (const Graph::Volume& v)
    {
        const auto path = volumeFile(), next = path + ".new";
        { std::ofstream f (next); f << (v.mute ? 1 : 0); for (float x : v.channels) f << ' ' << x; f << '\n'; if (! f) return; }
        std::rename (next.c_str(), path.c_str());
    }

    std::vector<std::string> positions = channelsFor ({}, false);
    bool begun = false;
}

namespace systemaudio
{
    void begin()
    {
        if (begun) return;
        begun = true;
        Graph::get().connect();                               // if PipeWire is not there yet, the device is made as soon as it is
        static Graph::Volume kept = readVolume();
        if (! kept.channels.empty()) Graph::get().setDeviceVolume (kept);
        Graph::get().makeDevice (positions);
        static const auto keeper = Graph::get().listen ([]    // made after the graph and what is kept, so it is gone before them
        {
            const auto now = Graph::get().deviceVolume();
            if (now.channels.empty() || (now.mute == kept.mute && now.channels == kept.channels)) return;
            kept = now;
            writeVolume (kept);
        });
    }

    void setLoopbackChannels (const std::array<int, 16>& roles, bool named)
    {
        positions = channelsFor (roles, named);
        if (begun) Graph::get().makeDevice (positions);
    }

    DeviceId loopbackDevice()
    {
        const auto d = Graph::get().device();
        return d.empty() ? noDevice : d.front().serial;
    }
    std::string loopbackUid() { return loopbackDevice() != noDevice ? Graph::deviceUid : ""; }
    const char* loopbackMissing()
    {
        return "VSC cannot reach PipeWire, which it needs for sound on Linux. Check that PipeWire is installed and running.";
    }

    std::vector<DeviceId> devices()
    {
        Graph::get().connect();
        const auto loopback = loopbackDevice();
        std::vector<DeviceId> v;
        for (auto& n : Graph::get().nodes())
            if (isDevice (n) && (n.uid() != Graph::deviceUid || n.serial == loopback)) v.push_back (n.serial);
        return v;
    }

    std::string name (DeviceId d)        { const auto n = Graph::get().node (d); return n ? n->name() : std::string(); }
    std::string uid (DeviceId d)         { const auto n = Graph::get().node (d); return n ? n->uid() : std::string(); }
    bool isAggregate (DeviceId)          { return false; }
    double nominalRate (DeviceId)        { return Graph::get().rate(); }

    DeviceId deviceForUid (const std::string& u)
    {
        if (u.empty()) return noDevice;
        const auto n = Graph::get().nodeNamed (u);
        return n && isDevice (*n) ? n->serial : noDevice;
    }

    int channels (DeviceId d, bool input)
    {
        const auto n = Graph::get().node (d);
        if (! n) return 0;
        const bool ours = n->uid() == Graph::deviceUid;
        if (input ? ! isSource (*n) && ! ours : ! isSink (*n)) return 0;
        const int ready = (int) (input ? n->heard() : n->side (false)).size();
        return ready > 0 ? ready : std::atoi (n->get ("audio.channels").c_str());                 // not set up yet
    }

    std::string channelName (DeviceId d, int channel, bool input)
    {
        // In words where there are some, as on the back of a receiver.
        static const std::map<std::string, std::string> words {
            { "FL", "Front left" }, { "FR", "Front right" }, { "FC", "Centre" }, { "LFE", "Subwoofer" }, { "SL", "Side left" }, { "SR", "Side right" },
            { "RL", "Rear left" }, { "RR", "Rear right" }, { "RC", "Rear centre" }, { "TFL", "Top left" }, { "TFR", "Top right" },
            { "TRL", "Top back left" }, { "TRR", "Top back right" }, { "TSL", "Top middle left" }, { "TSR", "Top middle right" }, { "FLW", "Wide left" }, { "FRW", "Wide right" } };
        const auto n = Graph::get().node (d);
        if (! n) return {};
        const auto ports = input ? n->heard() : n->side (false);
        if (channel < 1 || channel > (int) ports.size()) return {};
        const auto w = words.find (ports[(size_t) channel - 1].channel);
        return w != words.end() ? w->second : std::string();
    }

    // The one that the system plays on. If that is VSC already, the best one of the others, as
    // the session manager sees it.
    std::string usualOutput()
    {
        const auto now = Graph::get().defaultOutput();
        if (! now.empty() && now != Graph::deviceUid) return now;
        std::string best;
        int most = -1;
        for (auto& n : Graph::get().nodes())
            if (isSink (n) && n.uid() != Graph::deviceUid && priority (n) > most) { most = priority (n); best = n.uid(); }
        return best;
    }

    DeviceId defaultOutput (bool)             { return deviceForUid (Graph::get().defaultOutput()); }
    bool setDefaultOutput (DeviceId d, bool)  { return Graph::get().setDefaultOutput (uid (d)); }

    bool microphoneInUseByOthers()
    {
        const auto nodes = Graph::get().nodes();
        std::set<uint32_t> microphones, listeners;
        for (auto& n : nodes)
        {
            if (isSource (n) && n.get ("node.virtual") != "true") microphones.insert (n.id);
            // Level meters of a mixer do not play anything back.
            if (n.is ("Stream/Input/Audio") && n.running && n.get ("stream.monitor") != "true") listeners.insert (n.id);
        }
        for (auto& l : Graph::get().links()) if (microphones.count (l.outNode) != 0 && listeners.count (l.inNode) != 0) return true;
        return false;
    }
}
