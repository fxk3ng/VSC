// Several pages at once: this Mac, a phone, a tablet. Each of them asks a few times a second
// what is different, and fetches only that.
#include "ControlServer.h"
#include "ControlJson.h"
#include <httplib.h>
#include <random>
#include <type_traits>

// A mark is a short number for everything that belongs to one part (FNV-1a). It is made of what the
// engine holds right now and not of a list of commands, so nothing that changes by itself is missed:
// another output with its own EQ, a preset, a scene. It also has how often a page changed the part, so
// that it never comes back to an earlier one: one page switches something on, another one off again, and
// the first one, which looked before and after, would take it for the same and go on showing "on".
namespace
{
    struct Mark
    {
        std::uint64_t h;
        void bytes (const void* p, size_t n) { for (auto* b = static_cast<const unsigned char*> (p); n-- > 0; ++b) h = (h ^ *b) * 1099511628211ull; }
        template <typename T> Mark& operator<< (const T& v)
        {
            static_assert (std::is_arithmetic_v<T>, "a struct may have gaps");
            bytes (&v, sizeof v); return *this;
        }
        Mark& operator<< (const std::string& s) { bytes (s.data(), s.size()); return *this << (char) 0; }
        Mark& operator<< (const juce::String& s) { return *this << s.toStdString(); }
        Mark& operator<< (const std::vector<std::string>& list) { for (auto& s : list) *this << s; return *this << list.size(); }
        Mark& operator<< (const std::vector<MultiBandEq::BandSetting>& bands)
        {
            for (auto& b : bands) *this << b.enabled << b.type << b.frequency << b.gainDb << b.q << b.lfoOn << b.lfoRateHz << b.lfoDepth << b.lfoShape;
            return *this << bands.size();
        }
        Mark& operator<< (EqRack& r)
        {
            *this << r.getGlobal() << r.getTrimDb() << r.isBypassed();
            for (int c = 0; c < EqRack::kMaxChannels; ++c) *this << r.getChannel (c);
            return *this;
        }
        Mark& operator<< (Router& r)
        {
            const auto c = r.getConfig();
            for (float g : c.inGain) *this << g;
            for (float g : c.outGain) *this << g;
            for (bool p : c.inPhase) *this << p;
            for (bool p : c.outPhase) *this << p;
            for (auto& row : c.wire) for (bool w : row) *this << w;
            return *this << c.master;
        }
    };
}

// Before the change itself, so that no mark of the new state has the old count.
void ControlServer::countChange (const std::string& path)
{
    auto is = [&path] (const char* start) { return path.rfind (start, 0) == 0; };
    const bool preset = is ("/api/presets/load");
    if (is ("/api/eq/in") || preset) ++counted.mic;
    if ((is ("/api/eq") && ! is ("/api/eq/in")) || is ("/api/listening") || is ("/api/output-device") || preset) ++counted.sound;
    if (is ("/api/routing/in") || preset) ++counted.routingIn;
    if ((is ("/api/routing") && ! is ("/api/routing/in")) || is ("/api/speakers") || preset) ++counted.routing;
    if (is ("/api/source") || preset) ++counted.source;
    if (is ("/api/monitor")) ++counted.monitor;
    if (is ("/api/settings")) ++counted.settings;
}

juce::String ControlServer::changesJson()
{
    static const auto start = 14695981039346656037ull ^ ((std::uint64_t) std::random_device{}() << 16);       // another one after every start: then all of it is news
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    auto& in = engine.getInput();
    auto& mixer = engine.getAppMixer();
    const auto device = engine.getDeviceState();
    const auto ducking = mixer.getDucking();

    juce::MemoryOutputStream out;
    auto part = [&out] (const char* name, const Mark& m) { out << (out.getDataSize() ? ",\"" : "{\"") << name << "\":\"" << juce::String::toHexString ((juce::int64) m.h) << '"'; };
    auto mark = [] { return Mark { start }; };

    part ("sound", mark() << counted.sound.load() << engine.getEq() << engine.getRoomEq() << currentPresetLabel << roomLabel << soundPlace() << engine.getNumOutputChannels());
    part ("mic", mark() << counted.mic.load() << in.getEq() << in.getNumInputChannels());
    part ("routing", mark() << counted.routing.load() << engine.getRouter() << engine.getNumRouterOutputs());
    part ("routingIn", mark() << counted.routingIn.load() << in.getRouter() << in.getNumInputChannels());
    part ("monitor", mark() << counted.monitor.load() << engine.getMonitorMono() << engine.getMonitorDim() << engine.getMonitorMute());
    part ("speakers", mark() << engine.getRouter() << planChanges.load() << soloRole << device.outputUid);     // the wires: left and right of 2.0 follow them

    part ("source", mark() << counted.source.load() << planChanges.load() << device.outputUid << juce::JSON::toString (sourceToVar(), true));

    auto output = mark() << device.outputUid << device.sampleRate << device.bufferSize << listeningTo << currentPresetLabel << planChanges.load();
    for (auto& k : kept) output << k.device << k.deviceName << k.channel << k.label;
    part ("output", output);

    auto input = mark() << in.getCurrentInputUid() << engine.isMicMonitoring();
    for (bool b : in.getRouter().getBlocked()) input << b;
    part ("input", input);

    auto apps = mark();
    for (auto& a : mixer.getApps()) apps << a.id << a.gain << a.inUse;
    part ("apps", apps);

    auto tabs = mark();
    {
        const std::lock_guard<std::mutex> tl (tabsMtx);
        for (auto& [name, b] : browsers)
        {
            tabs << name << b.connected();
            for (auto& t : b.tabs) tabs << t.id << t.title << t.audible << t.muted << t.playing << t.volume;
            for (auto& [id, role] : b.roles) tabs << id << (int) role;
        }
    }
    part ("tabs", tabs);

    auto rules = mark() << ducking.enabled << ducking.db << ducking.attackMs << ducking.releaseMs << ducking.triggers << ducking.exempt;
    part ("settings", Mark (rules) << autoProfiles << remoteAccess.load() << pairings << counted.settings.load());
    for (auto& [bundle, gain] : mixer.getGainsByBundle()) rules << bundle << gain;
    part ("scenes", rules << sceneChanges.load());

    auto plugins = mark();
    const auto p = engine.getPlugins().status();
    for (auto* chain : PluginHost::names)
        for (auto* what : { "id", "on", "loaded", "first", "count", "problem" }) plugins << p[chain][what].toString();
    part ("plugins", plugins << p["searching"].toString() << p["version"].toString());

    part ("midi", mark() << juce::JSON::toString (midiToVar(), true));
    part ("presets", mark() << presetChanges.load());
    part ("measurements", mark() << measurementChanges.load());
    out << '}';
    return out.toString();
}

void ControlServer::addSyncRoutes()
{
    server->Get ("/api/changes", [this] (const httplib::Request&, httplib::Response& res) { replyText (res, changesJson()); });
}
