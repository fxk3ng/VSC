#include "TabLevels.h"
#include "ControlServer.h"
#include "BrowserSetup.h"
#include "CoreAudioUtil.h"
#include "Permissions.h"
#include "MediaControl.h"
#include "NowPlaying.h"
#include "HttpGuard.h"
#include "MessageThread.h"
#include <CoreAudioTypes/CoreAudioTypes.h>
#include <httplib.h>
#include <random>
#include <set>
#include <utility>

// Thrown by parseBody and answered with 400 by the server's exception handler.
struct BadRequest {};

static juce::var parseBody (const httplib::Request& req)
{
    juce::var v;
    if (req.body.size() > httpguard::maxJson || ! httpguard::jsonDepthOk (req.body)
        || juce::JSON::parse (juce::String::fromUTF8 (req.body.c_str(), (int) req.body.size()), v).failed())
        throw BadRequest();
    return v;
}

// httplib keeps a connection open after an answer, also when it has not read the
// body, and would then take the rest of that body for the next request. A website
// could hide a complete command there: only the request around it carries the
// Origin that gives it away. So every error ends the connection.
class GuardedServer : public httplib::Server
{
public:
    GuardedServer()
    {
        set_post_routing_handler ([] (const httplib::Request& req, httplib::Response& res)
        {
            const bool body = req.has_header ("Transfer-Encoding") || req.get_header_value_u64 ("Content-Length") > 0;
            if (res.status < 400 && ! (body && req.method != "POST")) return;
            endConnection = true;
            res.headers.erase ("Keep-Alive");
            res.headers.erase ("Connection");
            res.set_header ("Connection", "close");
        });
    }

private:
    // As in httplib::Server, except for endConnection.
    bool process_and_close_socket (socket_t sock) override
    {
        std::string remoteIp, localIp;
        int remotePort = 0, localPort = 0;
        httplib::detail::get_remote_ip_and_port (sock, remoteIp, remotePort);
        httplib::detail::get_local_ip_and_port (sock, localIp, localPort);
        const auto ok = httplib::detail::process_server_socket (svr_sock_, sock, keep_alive_max_count_, keep_alive_timeout_sec_,
            read_timeout_sec_, read_timeout_usec_, write_timeout_sec_, write_timeout_usec_,
            [&] (httplib::Stream& stream, bool last, bool& closed)
            {
                endConnection = false;
                const auto done = process_request (stream, remoteIp, remotePort, localIp, localPort, last, closed, nullptr);
                closed = closed || endConnection;
                return done;
            });
        httplib::detail::shutdown_socket (sock);
        httplib::detail::close_socket (sock);
        return ok;
    }

    static thread_local bool endConnection;                // a connection stays on its thread
};
thread_local bool GuardedServer::endConnection = false;

ControlServer::ControlServer (AudioEngine& engineIn, int portIn, juce::String webuiDirIn)
    : engine (engineIn), port (portIn), webuiDir (std::move (webuiDirIn))
{
}

ControlServer::~ControlServer()
{
    stop();
}

static ProcessTapManager::DuckSettings duckingFromVar (juce::DynamicObject& o)
{
    ProcessTapManager::DuckSettings ds;
    ds.enabled   = (bool) o.getProperty ("enabled");
    ds.db        = o.hasProperty ("db")        ? (float) (double) o.getProperty ("db")        : 20.0f;
    ds.attackMs  = o.hasProperty ("attackMs")  ? (float) (double) o.getProperty ("attackMs")  : 80.0f;
    ds.releaseMs = o.hasProperty ("releaseMs") ? (float) (double) o.getProperty ("releaseMs") : 400.0f;
    if (auto* t = o.getProperty ("triggers").getArray())
        for (auto& b : *t) ds.triggers.push_back (b.toString().toStdString());
    if (auto* x = o.getProperty ("exempt").getArray())      // absent before 1.0: none
        for (auto& b : *x) ds.exempt.push_back (b.toString().toStdString());
    return ds;
}

static juce::var duckingToVar (const ProcessTapManager::DuckSettings& d)
{
    auto list = [] (const std::vector<std::string>& v)
    {
        juce::Array<juce::var> a;
        for (auto& b : v) a.add (juce::String (b.c_str()));
        return a;
    };
    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("enabled", d.enabled);
    o->setProperty ("db", d.db);
    o->setProperty ("attackMs", d.attackMs);
    o->setProperty ("releaseMs", d.releaseMs);
    o->setProperty ("triggers", list (d.triggers));
    o->setProperty ("exempt", list (d.exempt));
    return juce::var (o.get());
}

// Browser as named by the extension -> start of its bundle ID.
static std::string browserBundle (const std::string& name)
{
    if (name == "firefox") return "org.mozilla.";           // the Developer Edition and Nightly differ
    for (auto& b : browsersetup::known()) if (b.key == name) return b.bundleId;
    return {};
}

static juce::var bandsToVar (const std::vector<MultiBandEq::BandSetting>& bands)
{
    juce::Array<juce::var> arr;
    int id = 0;
    for (const auto& b : bands)
    {
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("id",        id++);
        o->setProperty ("enabled",   b.enabled);
        o->setProperty ("type",      b.type);
        o->setProperty ("frequency", b.frequency);
        o->setProperty ("gainDb",    b.gainDb);
        o->setProperty ("q",         b.q);
        o->setProperty ("lfoOn",     b.lfoOn);
        o->setProperty ("lfoRateHz", b.lfoRateHz);
        o->setProperty ("lfoDepth",  b.lfoDepth);
        o->setProperty ("lfoShape",  b.lfoShape);
        arr.add (juce::var (o.get()));
    }
    return arr;
}

static std::vector<MultiBandEq::BandSetting> parseBandArray (const juce::var& v)
{
    std::vector<MultiBandEq::BandSetting> out;
    if (auto* a = v.getArray())
    {
        for (const auto& item : *a)
        {
            if (auto* o = item.getDynamicObject())
            {
                MultiBandEq::BandSetting b;
                b.enabled   = o->hasProperty ("enabled") ? (bool) o->getProperty ("enabled") : true;
                b.type      = juce::jlimit (0, 5, (int) (double) o->getProperty ("type"));
                b.frequency = juce::jlimit (20.0f, 20000.0f, (float) (double) o->getProperty ("frequency"));
                b.gainDb    = juce::jlimit (-24.0f, 24.0f, (float) (double) o->getProperty ("gainDb"));
                b.q         = juce::jlimit (0.1f, 18.0f, (float) (double) o->getProperty ("q"));
                b.lfoOn     = o->hasProperty ("lfoOn") ? (bool) o->getProperty ("lfoOn") : false;
                b.lfoRateHz = juce::jlimit (0.01f, 20.0f, o->hasProperty ("lfoRateHz") ? (float) (double) o->getProperty ("lfoRateHz") : 1.0f);
                b.lfoDepth  = juce::jlimit (0.0f, 4.0f,   o->hasProperty ("lfoDepth")  ? (float) (double) o->getProperty ("lfoDepth")  : 0.5f);
                b.lfoShape  = juce::jlimit (0, 1, (int) (double) o->getProperty ("lfoShape"));
                out.push_back (b);
            }
        }
    }
    return out;
}

static juce::var rackToVar (EqRack& rack, int numChannels)
{
    juce::Array<juce::var> chans;
    for (int c = 0; c < EqRack::kMaxChannels; ++c)
        chans.add (bandsToVar (rack.getChannel (c)));

    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    root->setProperty ("global",      bandsToVar (rack.getGlobal()));
    root->setProperty ("channels",    chans);
    root->setProperty ("numChannels", numChannels);
    root->setProperty ("trimDb",      rack.getTrimDb());
    return juce::var (root.get());
}
static juce::String rackToJson (EqRack& rack, int numChannels)
{
    return juce::JSON::toString (rackToVar (rack, numChannels));
}

//========================= Routing (mixer matrix) ============================
static juce::var routerToVar (Router& r, int numIn, int numOut)
{
    const auto c = r.getConfig();
    auto chanObj = [] (float gain, bool phase)
    {
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("gain", gain);
        o->setProperty ("phase", phase);
        return juce::var (o.get());
    };

    juce::Array<juce::var> inputs, outputs, matrix;
    for (int i = 0; i < Router::kMaxIn; ++i)
        inputs.add (chanObj (c.inGain[(size_t) i], c.inPhase[(size_t) i]));
    for (int o = 0; o < Router::kMaxLast; ++o)
        outputs.add (chanObj (c.outGain[(size_t) o], c.outPhase[(size_t) o]));
    for (int i = 0; i < Router::kMaxIn; ++i)
    {
        juce::Array<juce::var> row;
        for (int o = 0; o < Router::kMaxOut; ++o) row.add (c.wire[(size_t) i][(size_t) o]);
        matrix.add (row);
    }

    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    root->setProperty ("master",     c.master);
    root->setProperty ("numInputs",  numIn);
    root->setProperty ("numOutputs", numOut);
    root->setProperty ("inputs",     inputs);
    root->setProperty ("outputs",    outputs);
    root->setProperty ("matrix",     matrix);
    return juce::var (root.get());
}

static void applyRouter (Router& r, const juce::var& parsed)
{
    auto* o = parsed.getDynamicObject();
    if (o == nullptr) return;

    auto c = r.getConfig();   // start from current, override provided fields
    if (o->hasProperty ("master")) c.master = juce::jlimit (0.0f, 4.0f, (float) (double) o->getProperty ("master"));

    if (auto* ins = o->getProperty ("inputs").getArray())
        for (int i = 0; i < ins->size() && i < Router::kMaxIn; ++i)
            if (auto* io = (*ins)[i].getDynamicObject())
            {
                c.inGain[(size_t) i]  = juce::jlimit (0.0f, 4.0f, (float) (double) io->getProperty ("gain"));
                c.inPhase[(size_t) i] = (bool) io->getProperty ("phase");
            }
    if (auto* outs = o->getProperty ("outputs").getArray())
        for (int oo = 0; oo < outs->size() && oo < Router::kMaxLast; ++oo)
            if (auto* od = (*outs)[oo].getDynamicObject())
            {
                c.outGain[(size_t) oo]  = juce::jlimit (0.0f, 4.0f, (float) (double) od->getProperty ("gain"));
                c.outPhase[(size_t) oo] = (bool) od->getProperty ("phase");
            }
    if (auto* mat = o->getProperty ("matrix").getArray())
        for (int i = 0; i < mat->size() && i < Router::kMaxIn; ++i)
            if (auto* row = (*mat)[i].getArray())
                for (int oo = 0; oo < row->size() && oo < Router::kMaxOut; ++oo)
                    c.wire[(size_t) i][(size_t) oo] = (bool) (*row)[oo];

    r.setConfig (c);
}

// Apply a parsed rack. Accepts the new {global, channels:[...]} shape and the
// old {global, left, right} shape (left->ch0, right->ch1) so old presets load.
static void applyRack (EqRack& rack, const juce::var& parsed)
{
    auto* o = parsed.getDynamicObject();
    if (o == nullptr) return;

    rack.setGlobal (parseBandArray (o->getProperty ("global")));
    rack.setTrimDb ((float) (double) o->getProperty ("trimDb"));   // absent, as in old presets: 0

    if (o->hasProperty ("channels"))
    {
        auto chans = o->getProperty ("channels");
        auto* a = chans.getArray();
        const int provided = a != nullptr ? a->size() : 0;
        for (int c = 0; c < EqRack::kMaxChannels; ++c)
            rack.setChannel (c, c < provided ? parseBandArray ((*a)[c])
                                             : std::vector<MultiBandEq::BandSetting>{});
    }
    else   // legacy shape
    {
        rack.setChannel (0, parseBandArray (o->getProperty ("left")));
        rack.setChannel (1, parseBandArray (o->getProperty ("right")));
        for (int c = 2; c < EqRack::kMaxChannels; ++c)
            rack.setChannel (c, {});
    }
}

// A rack with its switch. Off comes before the new filters and on after them, so
// that nothing in between is heard. Without a switch, as in older files: on.
static void applySwitched (EqRack& rack, const juce::var& v)
{
    static const auto flat = juce::JSON::parse (R"({"global":[],"channels":[]})");
    const bool off = v.hasProperty ("on") && ! (bool) v.getProperty ("on", true);
    if (off) rack.setBypass (true);
    applyRack (rack, v.isObject() ? v : flat);
    rack.setBypass (off);
}

// Full persisted/preset state: { eq, routing, [audio] }. Accepts a legacy
// rack-only object. Audio format is saved only in the on-disk state (not presets).
// `room` only in the on-disk state: a preset must not bring along another room.
static juce::String fullStateJson (AudioEngine& e, bool includeAudio = true, const juce::var& room = {})
{
    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    auto rack = [includeAudio] (EqRack& r, int channels)
    {
        auto v = rackToVar (r, channels);
        if (includeAudio) v.getDynamicObject()->setProperty ("on", ! r.isBypassed());   // a preset is always heard
        return v;
    };
    root->setProperty ("eq",        rack (e.getEq(), e.getNumOutputChannels()));
    root->setProperty ("routing",   routerToVar (e.getRouter(), Router::kMaxIn, e.getNumRouterOutputs()));
    root->setProperty ("eqIn",      rack (e.getInput().getEq(), e.getInput().getNumInputChannels()));
    root->setProperty ("routingIn", routerToVar (e.getInput().getRouter(), Router::kMaxIn, Router::kMaxOut));

    if (room.isObject()) root->setProperty ("room", room);

    // Presets stay portable: devices and per-app gains belong to this machine and
    // this session, so they are saved with the state but never inside a preset.
    if (includeAudio)
    {
        juce::DynamicObject::Ptr d = new juce::DynamicObject();
        d->setProperty ("output", e.getPreferredOutputUid());
        d->setProperty ("input",  e.getInput().getPreferredInputUid());
        root->setProperty ("devices", juce::var (d.get()));

        // Keyed by bundle ID: a pid means nothing next time round. Only gains
        // that are actually off unity are worth storing.
        juce::DynamicObject::Ptr g = new juce::DynamicObject();
        for (auto& kv : e.getAppMixer().getGainsByBundle())
            if (std::fabs (kv.second - 1.0f) > 0.005f)
                g->setProperty (juce::Identifier (juce::String (kv.first.c_str())), kv.second);
        root->setProperty ("appGains", juce::var (g.get()));
    }
    if (includeAudio && (e.getReqSampleRate() > 0.0 || e.getReqBufferSize() > 0))
    {
        juce::DynamicObject::Ptr a = new juce::DynamicObject();
        a->setProperty ("sampleRate", e.getReqSampleRate());
        a->setProperty ("bufferSize", e.getReqBufferSize());
        root->setProperty ("audio", juce::var (a.get()));
    }
    return juce::JSON::toString (juce::var (root.get()));
}
// withDevices only at start: it waits for the message thread, see stateMtx.
static void applyFull (AudioEngine& e, const juce::var& parsed, bool withDevices = false)
{
    auto* o = parsed.getDynamicObject();
    if (o == nullptr) return;
    if (auto* a = o->getProperty ("audio").getDynamicObject(); a != nullptr && withDevices)
        e.setAudioParams ((double) a->getProperty ("sampleRate"), (int) a->getProperty ("bufferSize"));
    if (o->hasProperty ("eq"))
    {
        applySwitched (e.getEq(),   o->getProperty ("eq"));
        applyRouter (e.getRouter(), o->getProperty ("routing"));
        if (o->hasProperty ("eqIn"))      applySwitched (e.getInput().getEq(),   o->getProperty ("eqIn"));
        if (o->hasProperty ("routingIn")) applyRouter (e.getInput().getRouter(), o->getProperty ("routingIn"));
    }
    else   // legacy: the whole object is an EQ rack
    {
        applySwitched (e.getEq(), parsed);
    }
}

static juce::String outputsToJson (AudioEngine& engine)
{
    juce::Array<juce::var> devices;
    for (auto& d : engine.listOutputs())
    {
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("name",        d.name);
        o->setProperty ("uid",         d.uid);
        o->setProperty ("channels",    d.outputChannels);
        o->setProperty ("isAggregate", d.isAggregate);
        if (! d.channelNames.isEmpty()) o->setProperty ("channelNames", juce::var (d.channelNames));
        devices.add (juce::var (o.get()));
    }
    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    root->setProperty ("devices", devices);
    root->setProperty ("current", engine.getCurrentOutputUid());
    root->setProperty ("status",  engine.getStatusText());
    return juce::JSON::toString (juce::var (root.get()));
}

static juce::String inputsToJson (AudioEngine& engine)
{
    auto& in = engine.getInput();
    juce::Array<juce::var> devices;
    for (auto& d : in.listInputs())
    {
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("name",          d.name);
        o->setProperty ("uid",           d.uid);
        o->setProperty ("inputChannels", d.inputChannels);
        o->setProperty ("isAggregate",   d.isAggregate);
        devices.add (juce::var (o.get()));
    }
    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    root->setProperty ("devices", devices);
    root->setProperty ("current", in.getCurrentInputUid());
    root->setProperty ("active",  in.isActive());
    root->setProperty ("status",  in.getStatusText());
    return juce::JSON::toString (juce::var (root.get()));
}

void ControlServer::updateSettings (const std::function<void (juce::DynamicObject&)>& change)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    auto cur = config.loadSettings();       // always an object
    change (*cur.getDynamicObject());
    config.saveSettings (cur);
}

void ControlServer::newPairingToken()
{
    std::random_device rd;                  // the system CSPRNG on macOS
    std::string t;
    for (int i = 0; i < 16; ++i)
    {
        const unsigned v = rd() & 0xffu;
        t += "0123456789abcdef"[v >> 4];
        t += "0123456789abcdef"[v & 15u];
    }
    pairingToken = t;
    updateSettings ([&t] (juce::DynamicObject& o) { o.setProperty ("pairingToken", juce::String (t)); });
}

void ControlServer::saveDucking (const ProcessTapManager::DuckSettings& d)
{
    updateSettings ([&d] (juce::DynamicObject& o) { o.setProperty ("ducking", duckingToVar (d)); });
}

//------------------------------------------------------------------------------
// The browser plugin. It is copied out of the app into a folder that stays the same,
// because Chrome loads it from there at every start.
static juce::File bundledExtensions()
{
    return juce::File::getSpecialLocation (juce::File::currentApplicationFile).getChildFile ("Contents/Resources/extensions");
}
static juce::File pluginFolder (const ConfigStore& c, bool firefox)
{
    return c.getFolder().getChildFile ("Browser plugin").getChildFile (firefox ? "VSC Tab Control for Firefox" : "VSC Tab Control");
}
static bool copyPlugin (const ConfigStore& c, bool firefox)
{
    const auto from = bundledExtensions().getChildFile (firefox ? "firefox" : "chrome");
    return from.isDirectory() && from.copyDirectoryTo (pluginFolder (c, firefox));
}

juce::String ControlServer::pluginJson()
{
    const bool isSigned = bundledExtensions().getChildFile ("firefox.xpi").existsAsFile();
    juce::Array<juce::var> list;
    std::lock_guard<std::mutex> lk (tabsMtx);
    for (auto& b : browsersetup::known())
    {
        const auto it = browsers.find (b.key);
        const bool connected = it != browsers.end() && it->second.connected();
        if (! connected && ! browsersetup::isInstalled (b.bundleId)) continue;
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("browser", juce::String (b.key));
        o->setProperty ("name", juce::String (b.name));
        o->setProperty ("connected", connected);
        o->setProperty ("current", connected && it->second.protocol >= BrowserState::newest);
        o->setProperty ("stays", b.key != "firefox" || isSigned);      // also after a restart of the browser
        list.add (juce::var (o.get()));
    }
    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    root->setProperty ("browsers", list);
    return juce::JSON::toString (juce::var (root.get()));
}

// Call with tabsMtx held. Reports the master tabs to the mixer and returns the volume
// factor for every tab that is, or was, turned down. As long as no tab has a role of
// its own, the mixer handles the browser as a whole: faster, and measured by level.
juce::Array<juce::var> ControlServer::duckTabs (const std::string& name, BrowserState& st)
{
    juce::Array<juce::var> out;
    const auto bundle = browserBundle (name);
    if (bundle.empty() || st.protocol < 2) return out;

    auto& mixer = engine.getAppMixer();
    const auto cfg = mixer.getDucking();
    auto has = [&bundle] (const std::vector<std::string>& v)
               { return std::any_of (v.begin(), v.end(), [&] (auto& b) { return b.rfind (bundle, 0) == 0; }); };
    const Role own = has (cfg.triggers) ? Role::master : has (cfg.exempt) ? Role::none : Role::slave;
    auto roleOf = [&] (int id) { auto it = st.roles.find (id); return it != st.roles.end() ? it->second : own; };

    const bool byTab = ! st.roles.empty();
    bool plays = false, browserMuted = false;
    for (auto& g : mixer.getGainsByBundle()) browserMuted = browserMuted || (g.first.rfind (bundle, 0) == 0 && g.second < 0.0005f);
    for (auto& t : st.tabs)
        plays = plays || (roleOf (t.id) == Role::master && t.audible && ! t.muted && t.volume > 0.0005);
    mixer.reportBrowser (bundle, byTab, byTab && plays && ! browserMuted);

    const bool ducking = byTab && mixer.isDucking();
    const double gain = std::pow (10.0, -std::fabs (cfg.db) / 20.0);
    for (auto& t : st.tabs)
    {
        const bool down = ducking && roleOf (t.id) == Role::slave;
        if (down) st.ducked.insert (t.id);
        if (! st.ducked.count (t.id)) continue;
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("tabId", t.id);
        o->setProperty ("gain", down ? gain : 1.0);
        out.add (juce::var (o.get()));
    }
    return out;
}

// Call with tabsMtx held.
void ControlServer::takeTabs (BrowserState& st, const juce::Array<juce::var>& list)
{
    st.tabs.clear();
    for (auto& t : list)
        if (auto* to = t.getDynamicObject(); to != nullptr)
        {
            BrowserTab bt;
            bt.id      = (int) to->getProperty ("id");
            bt.title   = to->getProperty ("title").toString().toStdString();
            bt.url     = to->getProperty ("url").toString().toStdString();
            bt.audible = (bool) to->getProperty ("audible");
            bt.muted   = (bool) to->getProperty ("muted");
            bt.playing = (bool) to->getProperty ("playing");
            bt.volume  = (double) to->getProperty ("volume");
            bt.icon    = to->getProperty ("icon").toString().toStdString();
            if (auto* mo = to->getProperty ("meta").getDynamicObject())
            {
                bt.npTitle  = mo->getProperty ("title").toString().toStdString();
                bt.npArtist = mo->getProperty ("artist").toString().toStdString();
                bt.npAlbum  = mo->getProperty ("album").toString().toStdString();
                bt.npArt    = mo->getProperty ("art").toString().toStdString();
            }
            st.tabs.push_back (bt);
        }
}

// {"levels": {"<app id>": 0..1, "<browser>:<tab id>": 0..1, or null if nobody knows}}
std::string ControlServer::levelsJson()
{
    const double now = meterClock();
    levelsAskedAt.store (now);
    const auto apps = engine.getAppMixer().getApps();
    juce::MemoryOutputStream s;
    s << "{\"levels\":{";
    bool first = true;
    auto put = [&] (const juce::String& key, float v)
    {
        if (! std::exchange (first, false)) s << ',';
        s << '"' << key << "\":";
        if (v < 0) s << "null"; else s << juce::String (v, 5);
    };
    for (auto& a : apps) put (juce::String ((juce::int64) a.id), a.level);

    std::lock_guard<std::mutex> lk (tabsMtx);
    for (auto& kv : browsers)
    {
        auto& st = kv.second;
        const auto bundle = browserBundle (kv.first);
        if (bundle.empty() || ! st.connected()) continue;
        tablevels::Browser b;
        if (const auto a = std::find_if (apps.begin(), apps.end(), [&] (auto& x) { return x.bundleId.rfind (bundle, 0) == 0; }); a != apps.end())
            b = { true, a->level, a->energy, a->passes };
        std::vector<tablevels::Tab> tabs;
        for (auto& t : st.tabs)
        {
            tablevels::Tab x;
            x.heard = t.audible && ! t.muted && t.volume > 0.0005;
            if (const auto m = st.measured.find (t.id); m != st.measured.end() && now - m->second.at < 0.6)
                x = { x.heard, true, m->second.level.read (now), m->second.energy };
            tabs.push_back (x);
        }
        const auto levels = tablevels::of (b, tabs);
        for (size_t i = 0; i < tabs.size(); ++i) put (juce::String (kv.first) + ":" + juce::String (st.tabs[i].id), levels[i]);
    }
    s << "}}";
    return s.toString().toStdString();
}

void ControlServer::persistState()
{
    // Only mark it: a fader or EQ drag calls this dozens of times a second.
    { std::lock_guard<std::mutex> lk (saveMtx); saveDue = true; }
    saveCv.notify_all();
}

void ControlServer::writeNow()
{
    { std::lock_guard<std::mutex> lk (saveMtx); if (! saveDue) return; saveDue = false; }
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    config.saveState (fullStateJson (engine, true, roomToVar()));
    if (std::exchange (speakersDue, false)) saveSpeakers();
    if (autoProfiles) saveCurrentProfile();
}

void ControlServer::saveLoop()
{
    std::unique_lock<std::mutex> lk (saveMtx);
    while (! saveQuit)
    {
        saveCv.wait (lk, [this] { return saveQuit || saveDue; });
        if (saveQuit) break;
        saveCv.wait_for (lk, std::chrono::milliseconds (400), [this] { return saveQuit; });
        lk.unlock();
        writeNow();
        lk.lock();
    }
}

// The room stage: a rack that can be switched off and has a name.
juce::var ControlServer::roomToVar()
{
    auto v = rackToVar (engine.getRoomEq(), engine.getNumOutputChannels());
    v.getDynamicObject()->setProperty ("on", ! engine.getRoomEq().isBypassed());
    v.getDynamicObject()->setProperty ("label", roomLabel);
    return v;
}

void ControlServer::applyRoom (const juce::var& v)
{
    applySwitched (engine.getRoomEq(), v);
    roomLabel = v.getProperty ("label", {}).toString();
}

// Both stages, as they are kept for a device and for headphones and loudspeakers:
// the rack of the first one with the room inside. Without one there is no room.
// The plugin is the same for all of them, but whether it is on belongs to each.
juce::var ControlServer::soundToVar()
{
    auto v = rackToVar (engine.getEq(), engine.getNumOutputChannels());
    v.getDynamicObject()->setProperty ("on", ! engine.getEq().isBypassed());
    v.getDynamicObject()->setProperty ("room", roomToVar());
    if (const auto p = engine.getPlugins().switchToVar (PluginHost::playback); p.isObject()) v.getDynamicObject()->setProperty ("plugin", p);
    return v;
}

void ControlServer::applySound (const juce::var& v)
{
    applySwitched (engine.getEq(), v);
    applyRoom (v.getProperty ("room", {}));
    engine.getPlugins().applySwitch (PluginHost::playback, v.getProperty ("plugin", {}));
}

void ControlServer::saveProfileFor (const juce::String& uid)
{
    if (uid.isEmpty()) return;

    // A profile is this device's EQ curve, its off-unity per-app gains, and the
    // name of the preset/headphone that produced the EQ (for the UI indicator).
    juce::DynamicObject::Ptr prof = new juce::DynamicObject();
    prof->setProperty ("eq", soundToVar());
    prof->setProperty ("label", currentPresetLabel);
    juce::DynamicObject::Ptr g = new juce::DynamicObject();
    for (auto& kv : engine.getAppMixer().getGainsByBundle())
        if (std::fabs (kv.second - 1.0f) > 0.005f)
            g->setProperty (juce::Identifier (juce::String (kv.first.c_str())), kv.second);
    prof->setProperty ("appGains", juce::var (g.get()));

    auto all = config.loadProfiles();
    auto* o = all.getDynamicObject();
    if (o == nullptr) { o = new juce::DynamicObject(); all = juce::var (o); }
    o->setProperty (juce::Identifier (uid), juce::var (prof.get()));
    config.saveProfiles (all);
}

// Only the EQ and its name; the app volumes of that device stay as they were saved.
void ControlServer::saveProfileEq (const juce::String& uid, const juce::var& eq, const juce::String& label)
{
    if (uid.isEmpty()) return;
    auto all = config.loadProfiles();
    if (! all.isObject()) all = juce::var (new juce::DynamicObject());
    auto prof = all.getProperty (juce::Identifier (uid), {});
    if (! prof.isObject()) prof = juce::var (new juce::DynamicObject());
    prof.getDynamicObject()->setProperty ("eq", eq);
    prof.getDynamicObject()->setProperty ("label", label);
    all.getDynamicObject()->setProperty (juce::Identifier (uid), prof);
    config.saveProfiles (all);
}

// The device whose profile is applied right now, which is not always the device
// that is open: during a change the new one is open before its profile is loaded.
void ControlServer::saveCurrentProfile() { saveProfileFor (lastProfiledUid); }

bool ControlServer::hasProfile (const juce::String& uid)
{
    const auto all = config.loadProfiles();
    return all.getDynamicObject() != nullptr && all.getDynamicObject()->hasProperty (juce::Identifier (uid));
}

void ControlServer::applyProfileFor (const juce::String& uid)
{
    auto all = config.loadProfiles();
    auto* o = all.getDynamicObject();
    auto prof = (o != nullptr && ! uid.isEmpty()) ? o->getProperty (juce::Identifier (uid)) : juce::var();
    auto* po = prof.getDynamicObject();

    if (po == nullptr)
    {
        // No profile for this device: give it a clean slate (flat EQ) rather than
        // carrying the previous device's curve over — switching output must audibly
        // change the sound. Per-app gains are left alone (not part of "flat").
        applySound ({});
        currentPresetLabel = {};
        return;
    }

    if (po->hasProperty ("eq")) applySound (po->getProperty ("eq"));
    currentPresetLabel = po->getProperty ("label").toString();
    std::vector<std::pair<std::string, float>> gains;
    if (auto* g = po->getProperty ("appGains").getDynamicObject())
        for (auto& prop : g->getProperties())
            gains.emplace_back (prop.name.toString().toStdString(), (float) (double) prop.value);
    engine.getAppMixer().applyGainsByBundle (gains);
}

void ControlServer::handleOutputChanged (const juce::String& newUid)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    if (newUid == lastProfiledUid) return;
    if (std::exchange (soloRole, -1) >= 0) applyPlan (newUid);
    // Not after a temporary output, such as the one that takes over when the
    // headphones are unplugged: they stay where they were chosen.
    if (auto& now = kept[listeningTo]; ! changingListening && lastProfiledUid.isNotEmpty()
                                       && (now.device.isEmpty() || now.device == lastProfiledUid))
    {
        keepListening (lastProfiledUid);
        saveListening();
    }
    if (! autoProfiles)
    {
        lastProfiledUid = newUid;
        if (! changingListening) noteChosenOutput (newUid);
        return;
    }
    // The EQ hasn't changed yet (only the device did), so the outgoing device's
    // current EQ still reflects it — save it, then recall the arriving device's.
    saveProfileFor (lastProfiledUid);
    if (newUid.isNotEmpty()) applyProfileFor (newUid);   // no output at all: keep the EQ as it is
    lastProfiledUid = newUid;

    if (! changingListening) followOutput (newUid);
    persistState();
}

// An output that was chosen, and does not only stand in for one that is unplugged,
// belongs to what is in use from now on.
void ControlServer::noteChosenOutput (const juce::String& uid)
{
    auto& now = kept[listeningTo];
    if (uid.isEmpty() || uid == now.device || uid != engine.getPreferredOutputUid()) return;
    now.channel = engine.getOutputPlan().first;
    now.device = uid;
    now.deviceName = outputName (uid);
    saveListening();
}

// If the output of the loudspeakers was chosen or took over, it is the
// loudspeakers that play, and the button has to say so. Likewise for headphones.
void ControlServer::followOutput (const juce::String& uid)
{
    for (auto& k : kept)                  // its name, for when it is gone
        if (uid.isNotEmpty() && k.device == uid && k.deviceName.isEmpty()) k.deviceName = outputName (uid);
    const int other = kept[listeningTo].device == uid ? -1 : ownerOf (uid);
    if (other < 0) { noteChosenOutput (uid); return; }
    listeningBefore = std::exchange (listeningTo, other);
    applyPlan (uid);
    if (kept[other].eq.isObject()) applyKept (kept[other]);
    saveListening();
}

//==============================================================================
static const char* const listeningNames[] = { "headphones", "loudspeakers", "multichannel" };

juce::String ControlServer::outputName (const juce::String& uid)
{
    for (auto& d : engine.listOutputs()) if (d.uid == uid) return d.name;
    return {};
}

int ControlServer::ownerOf (const juce::String& uid)
{
    if (uid.isEmpty()) return -1;
    if (listeningBefore != listeningTo && kept[listeningBefore].device == uid) return listeningBefore;
    for (int i = 0; i < numListening; ++i) if (i != listeningTo && kept[i].device == uid) return i;
    return -1;
}

// The one in use decides if several play on this device.
int ControlServer::modeFor (const juce::String& uid)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    const int other = kept[listeningTo].device == uid ? -1 : ownerOf (uid);
    return other >= 0 ? other : listeningTo;
}

int ControlServer::outputPairFor (const juce::String& uid)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    const auto& k = kept[modeFor (uid)];
    return uid.isNotEmpty() && k.device == uid ? k.channel : 0;
}

//========================= Loudspeakers =======================================
static const char* const layoutNames[] = { "3", "4", "5", "7", "5+2", "2" };
static const char* const roleNames[]   = { "L", "R", "C", "Sub", "Ls", "Rs", "Lb", "Rb", "Tl", "Tr" };
static_assert (std::size (layoutNames) == Upmix::numLayouts && std::size (roleNames) == Upmix::numRoles);

static constexpr float kOffDb = -60.0f, kMostDb = 6.0f;      // levels of a signal, as far as the faders go
static constexpr float kFarthest = 2700.0f;                  // cm. A loudspeaker with a processor inside can seem that far away
static constexpr int   kSubIndex = BassManager::kSub;        // of the signals

static int roleFrom (const juce::var& v)
{
    for (int r = 0; r < Upmix::numRoles; ++r) if (v.toString() == roleNames[r]) return r;
    return -1;
}

static bool contains (const std::vector<int>& v, int x) { return std::find (v.begin(), v.end(), x) != v.end(); }

juce::String ControlServer::setupKey (const juce::String& uid) { return juce::String (listeningNames[modeFor (uid)]) + "|" + uid; }

ControlServer::SpeakerSetup ControlServer::setupFor (const juce::String& uid)
{
    const auto it = setups.find (setupKey (uid));
    auto u = it != setups.end() ? it->second : SpeakerSetup();
    if (modeFor (uid) != multichannel) { u.layout = Upmix::two; u.upmix = false; }
    else if (u.layout == Upmix::two) u.layout = Upmix::five;
    return u;
}

// The wires as set by hand. A signal without goes where Audio MIDI Setup has its
// loudspeaker, else to the next free channel. If there are not enough of them, it
// shares the first two: left, right, or both.
ControlServer::Wired ControlServer::wiredFor (const SpeakerSetup& u, const juce::String& uid, int outputs)
{
    Wired w;
    std::vector<int> roles, open;
    for (int r : Upmix::shape (u.layout, u.withSub).role) if (r >= 0) roles.push_back (r);

    std::set<int> taken;
    for (int r : roles)
    {
        auto& to = w.to[(size_t) r];
        const auto& own = u.wires[(size_t) r];
        if (u.own[(size_t) r]) for (int c : own) if (c >= 1 && c <= outputs) to.push_back (c);
        if (! u.own[(size_t) r] || (to.empty() && ! own.empty())) open.push_back (r);     // the second: none of its channels is there any more
        taken.insert (to.begin(), to.end());
    }
    const int first = juce::jmax (1, outputPairFor (uid)), second = juce::jmin (outputs, first + 1);
    if ((int) open.size() <= outputs - (int) taken.size())
    {
        auto take = [&] (int role, int channel)
        {
            if (w.to[(size_t) role].empty() && channel >= 1 && channel <= outputs && taken.insert (channel).second) w.to[(size_t) role] = { channel };
        };
        if (outputPairFor (uid) > 0) for (int r : open) if (r == Upmix::left || r == Upmix::right) take (r, r == Upmix::left ? first : second);
        static const std::vector<unsigned> labels[] = {
            { kAudioChannelLabel_Left }, { kAudioChannelLabel_Right }, { kAudioChannelLabel_Center }, { kAudioChannelLabel_LFEScreen },
            { kAudioChannelLabel_LeftSurround, kAudioChannelLabel_LeftSurroundDirect }, { kAudioChannelLabel_RightSurround, kAudioChannelLabel_RightSurroundDirect },
            { kAudioChannelLabel_RearSurroundLeft }, { kAudioChannelLabel_RearSurroundRight },
            { kAudioChannelLabel_VerticalHeightLeft, kAudioChannelLabel_LeftTopMiddle }, { kAudioChannelLabel_VerticalHeightRight, kAudioChannelLabel_RightTopMiddle } };
        const auto known = open.empty() ? std::vector<unsigned>() : devicelist::speakerLabels (uid);
        for (int r : open) for (auto label : labels[r]) for (size_t c = 0; c < known.size(); ++c) if (known[c] == label) take (r, (int) c + 1);
        for (int r : open) for (int c = 1; c <= outputs; ++c) take (r, c);
    }
    else
    {
        w.shared = true;
        for (int r : open)
            if (r == Upmix::centre)   w.to[(size_t) r] = { first, second };
            else if (r != Upmix::sub) w.to[(size_t) r] = { r == Upmix::left || r == Upmix::sideL || r == Upmix::backL || r == Upmix::topL ? first : second };
    }

    // The channels to play on. Their order says which EQ is whose, so it depends on the
    // wires only on a device with more than sixteen.
    w.outs = { first };
    if (second != first) w.outs.push_back (second);
    for (int c = 1; c <= outputs && (int) w.outs.size() < SignalPatch::kMax; ++c) if (c != first && c != second) w.outs.push_back (c);
    std::set<int> used;
    for (auto& to : w.to) used.insert (to.begin(), to.end());
    auto has = [&w] (int c) { return std::find (w.outs.begin(), w.outs.end(), c) != w.outs.end(); };
    for (int c : used)
        if (! has (c))
            for (size_t i = w.outs.size(); i-- > 2;)
                if (used.count (w.outs[i]) == 0) { w.outs[i] = c; break; }

    w.first.fill (-1);
    for (size_t i = 0; i < w.outs.size(); ++i)
        for (int r : roles)
            if (const auto& to = w.to[(size_t) r]; w.first[i] < 0 && std::find (to.begin(), to.end(), w.outs[i]) != to.end()) w.first[i] = r;
    return w;
}

static int outputsOf (AudioEngine& e, const juce::String& uid)
{
    for (auto& d : e.listOutputs()) if (d.uid == uid) return d.outputChannels;
    return 0;
}

// The signals in their order, as in the routing and the meters. null: nobody.
static juce::var busToVar (const Upmix::Shape& shape)
{
    juce::Array<juce::var> bus;
    for (int c = 0; c < shape.count; ++c) bus.add (shape.role[(size_t) c] >= 0 ? juce::var (roleNames[shape.role[(size_t) c]]) : juce::var());
    return bus;
}

// The channels of the output in the order of EQ and meters, and what each of them plays.
juce::var ControlServer::outsToVar (const Wired& w)
{
    juce::Array<juce::var> outs;
    for (int c : w.outs)
    {
        juce::Array<juce::var> plays;
        for (int r = 0; r < Upmix::numRoles; ++r) if (contains (w.to[(size_t) r], c)) plays.add (roleNames[r]);
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("channel", c);
        o->setProperty ("plays", plays);
        outs.add (juce::var (o.get()));
    }
    return outs;
}

// Without an upmix, a film may have channels for which there is no loudspeaker. The one
// next to it plays them, 3 dB down, as in the usual downmix (ITU-R BS.775).
static int standIn (int role)
{
    switch (role)
    {
        case Upmix::backL: return Upmix::sideL;
        case Upmix::backR: return Upmix::sideR;
        case Upmix::sideL: case Upmix::topL: return Upmix::left;
        case Upmix::sideR: case Upmix::topR: return Upmix::right;
        default: return role;
    }
}

OutputPatch::Plan ControlServer::planFor (const juce::String& uid)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    OutputPatch::Plan p;
    p.first = outputPairFor (uid);
    wiredNow = {}; patchNow = {};
    const int mode = modeFor (uid);
    if (uid.isEmpty() || mode == headphones) return p;
    const auto u = setupFor (uid);
    const int outputs = outputsOf (engine, uid);
    if (mode == loudspeakers ? ! u.withSub || outputs < 3 : outputs < 2) return p;

    const auto own = Upmix::shape (u.layout, u.withSub);
    const auto w = wiredNow = wiredFor (u, uid, outputs);
    p.signals = true;
    p.upmix = u.upmix;
    p.layout = u.upmix || mode == loudspeakers || u.layout == Upmix::height ? u.layout : (int) Upmix::seven;      // all that a film can have
    p.sub = u.withSub || (! u.upmix && mode == multichannel);
    p.split = ! w.to[Upmix::sub].empty();
    p.count = (int) w.outs.size();
    std::copy (w.outs.begin(), w.outs.end(), p.channel.begin());

    const auto shape = Upmix::shape (p.layout, p.sub);
    std::array<unsigned, SignalPatch::kSignals> wires {};
    std::array<float, SignalPatch::kSignals> level {};
    BassManager::Settings b;
    b.lfe = juce::Decibels::decibelsToGain (10.0f);
    int centre = -1, solo = -1;
    for (int c = 0; c < shape.count; ++c)
    {
        const int r = shape.role[(size_t) c];
        if (r < 0) continue;
        auto there = [&own] (int role) { return std::find (own.role.begin(), own.role.end(), role) != own.role.end(); };
        int by = r;                                          // whose loudspeaker plays it
        while (! there (by) && standIn (by) != by) by = standIn (by);
        auto to = w.to[(size_t) by];
        if (! there (by) && by == Upmix::centre)
        {
            to = w.to[Upmix::left];
            for (int x : w.to[Upmix::right]) if (! contains (to, x)) to.push_back (x);
            by = Upmix::left;
        }
        for (size_t o = 0; o < w.outs.size(); ++o) if (contains (to, w.outs[o])) wires[(size_t) c] |= 1u << o;
        const float gain = juce::Decibels::decibelsToGain (u.levelDb[(size_t) by], kOffDb);
        level[(size_t) c] = gain * (u.phase[(size_t) by] ? -1.0f : 1.0f) * (by != r && r != Upmix::centre ? 0.70710678f : 1.0f);
        if (r == Upmix::centre && there (r)) centre = c;
        if (r == soloRole) solo = c;
        const float own_ = u.cut[(size_t) by];
        b.cut[(size_t) c] = own_ >= 0.0f ? own_ : u.crossover;
        // What the upmix moves to the centre would otherwise change the bass by up to 3 dB: with
        // this, the subwoofer gets left and right as they were.
        b.weight[(size_t) c] = gain == 0.0f || to.empty() ? 0.0f : p.upmix && r == Upmix::centre ? 1.41421356f : 1.0f;
    }
    auto patch = SignalPatch::wire (wires, level, centre, solo, p.upmix);
    patch.plan = p;
    float farthest = 0;
    for (int r : w.first) if (r >= 0) farthest = juce::jmax (farthest, u.distance[(size_t) r]);
    for (size_t o = 0; o < w.outs.size(); ++o)               // the sound of the nearer loudspeakers waits
    {
        const int r = w.first[o];
        if (r < 0) continue;
        float ms = (farthest - u.distance[(size_t) r]) / 34.3f;
        if (const auto sub = u.subs.find (w.outs[o]); r == Upmix::sub && sub != u.subs.end())
        {
            ms += sub->second.delayMs;
            patch.gain[kSubIndex][o] *= juce::Decibels::decibelsToGain (sub->second.levelDb, kOffDb) * (sub->second.phase ? -1.0f : 1.0f);
        }
        patch.delayMs[o] = juce::jlimit (0.0f, SignalPatch::maxDelayMs, ms);
    }
    engine.getSignalPatch().set (patch);
    engine.getBass().set (b);
    patchNow = patch;
    if (! p.upmix) return p;

    Upmix::Settings s;
    s.centre = u.centre; s.surround = u.surround; s.crossover = u.crossover;
    s.bassInFront = ! p.split;
    // Delay and all-pass are for loudspeakers in other places. In the same one they would be a comb filter.
    // Alone, a signal is heard as its own loudspeaker would play it.
    auto share = [&w] (std::initializer_list<int> a, std::initializer_list<int> others)
    {
        for (int x : a) for (int y : others) for (int c : w.to[(size_t) x]) if (contains (w.to[(size_t) y], c)) return true;
        return false;
    };
    const std::initializer_list<int> front = { Upmix::left, Upmix::right, Upmix::centre }, sides = { Upmix::sideL, Upmix::sideR }, others = { Upmix::backL, Upmix::backR, Upmix::topL, Upmix::topR };
    if (solo < 0) { s.dry = { share (sides, front), share (others, front) }; s.joined = share (sides, others); }
    engine.getUpmix().set (s);
    return p;
}

void ControlServer::applyPlan (const juce::String& uid) { engine.setOutputPlan (planFor (uid)); }

juce::var ControlServer::speakersToVar()
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    const auto uid = engine.getCurrentOutputUid();
    const auto u = setupFor (uid);
    const auto shape = Upmix::shape (u.layout, u.withSub);
    const int outputs = outputsOf (engine, uid);
    const auto w = outputs > 0 ? wiredFor (u, uid, outputs) : Wired();
    const double rate = engine.getDeviceState().sampleRate;

    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("mode", listeningNames[modeFor (uid)]);
    o->setProperty ("upmix", u.upmix);
    o->setProperty ("layout", layoutNames[u.layout]);
    o->setProperty ("sub", u.withSub);
    o->setProperty ("centre", u.centre);
    o->setProperty ("surround", u.surround);
    o->setProperty ("crossover", u.crossover);
    o->setProperty ("solo", soloRole >= 0 ? juce::var (roleNames[soloRole]) : juce::var());
    o->setProperty ("outputs", outputs);
    o->setProperty ("shared", w.shared);
    o->setProperty ("custom", std::find (u.own.begin(), u.own.end(), true) != u.own.end());
    o->setProperty ("delayMs", 1000.0 * engine.getUpmix().getLatency() / (rate > 0 ? rate : 48000.0));
    juce::Array<juce::var> all, subs;
    for (int r = 0; r < Upmix::numRoles; ++r)
    {
        juce::DynamicObject::Ptr l = new juce::DynamicObject();
        l->setProperty ("role", roleNames[r]);
        juce::Array<juce::var> wires;
        for (int c : w.to[(size_t) r]) wires.add (c);
        l->setProperty ("wires", wires);
        l->setProperty ("level", u.levelDb[(size_t) r]);
        l->setProperty ("phase", u.phase[(size_t) r]);
        l->setProperty ("distance", u.distance[(size_t) r]);
        l->setProperty ("cut", u.cut[(size_t) r]);
        l->setProperty ("placed", std::find (w.first.begin(), w.first.end(), r) != w.first.end());     // its distance counts
        all.add (juce::var (l.get()));
    }
    for (int c : w.to[Upmix::sub])
    {
        const auto it = u.subs.find (c);
        const auto t = it != u.subs.end() ? it->second : SpeakerSetup::Sub();
        juce::DynamicObject::Ptr l = new juce::DynamicObject();
        l->setProperty ("channel", c);
        l->setProperty ("level", t.levelDb);
        l->setProperty ("delay", t.delayMs);
        l->setProperty ("phase", t.phase);
        l->setProperty ("back", t.back);
        subs.add (juce::var (l.get()));
    }
    o->setProperty ("speakers", all);
    o->setProperty ("subs", subs);
    const bool plays = engine.getOutputPlan().signals;       // else plain left and right
    o->setProperty ("bus", busToVar (plays ? shape : Upmix::Shape()));
    o->setProperty ("outs", outsToVar (plays ? w : Wired()));
    return juce::var (o.get());
}

// A number of a request, or what it was.
static float numberOr (const juce::var& from, const char* name, float was, float lo, float hi)
{
    const auto v = from.getProperty (name, {});
    const double d = v.isDouble() || v.isInt() || v.isInt64() ? (double) v : (double) was;
    return std::isfinite (d) ? juce::jlimit (lo, hi, (float) d) : was;
}
static float cutFrom (float hz) { return hz < 0.0f ? -1.0f : hz < 40.0f ? 0.0f : hz; }       // below 40 Hz: full range

juce::String ControlServer::changeSpeakers (const juce::var& body)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    const auto uid = engine.getCurrentOutputUid();
    if (uid.isEmpty()) return "No output is connected.";
    const int outputs = outputsOf (engine, uid), mode = modeFor (uid);
    if (mode == headphones) return "Headphones have no loudspeakers to set up.";
    auto u = setupFor (uid);

    if (body.hasProperty ("sub")) u.withSub = (bool) body.getProperty ("sub", false);
    if (mode == loudspeakers && u.withSub && outputs < 3) return "A subwoofer needs an output with at least three channels.";
    if (mode == multichannel)
    {
        if (body.hasProperty ("upmix")) u.upmix = (bool) body.getProperty ("upmix", false);
        if (const auto l = body.getProperty ("layout", {}); ! l.isVoid())
        {
            int which = -1;
            for (int i = 0; i < Upmix::two; ++i) if (l.toString() == layoutNames[i]) which = i;
            if (which < 0) return "Unknown layout.";
            u.layout = which;
        }
    }
    u.centre    = numberOr (body, "centre", u.centre, 0.0f, 1.0f);
    u.surround  = numberOr (body, "surround", u.surround, 0.0f, 2.0f);
    u.crossover = juce::jmax (0.0f, cutFrom (numberOr (body, "crossover", u.crossover, 0.0f, 200.0f)));

    juce::Array<juce::var> changed;
    if (const auto l = body.getProperty ("speaker", {}); l.isObject()) changed.add (l);
    if (auto* several = body.getProperty ("speakers", {}).getArray()) changed.addArray (*several);
    for (auto& l : changed)
    {
        const int role = roleFrom (l.getProperty ("role", {}));
        if (role < 0) return "Unknown loudspeaker.";
        const auto r = (size_t) role;
        u.levelDb[r]  = numberOr (l, "level", u.levelDb[r], kOffDb, kMostDb);
        u.distance[r] = numberOr (l, "distance", u.distance[r], 10.0f, kFarthest);
        u.cut[r]      = cutFrom (numberOr (l, "cut", u.cut[r], -1.0f, 200.0f));
        if (l.hasProperty ("phase")) u.phase[r] = (bool) l.getProperty ("phase", false);
    }
    if (auto* subs = body.getProperty ("subs", {}).getArray())
        for (auto& l : *subs)
        {
            const int c = (int) numberOr (l, "channel", 0.0f, 0.0f, 1024.0f);
            if (c < 1 || c > outputs) return "This output has no such channel.";
            auto& t = u.subs[c];
            t.levelDb = numberOr (l, "level", t.levelDb, kOffDb, kMostDb);
            t.delayMs = numberOr (l, "delay", t.delayMs, 0.0f, SignalPatch::maxDelayMs);
            if (l.hasProperty ("phase")) t.phase = (bool) l.getProperty ("phase", false);
            if (l.hasProperty ("back")) t.back = (bool) l.getProperty ("back", false);
        }

    if (body.hasProperty ("wires"))
    {
        const auto all = body.getProperty ("wires", {});
        if (! all.isObject()) u.own.fill (false);            // null: as it fits the output
        else for (auto& p : all.getDynamicObject()->getProperties())
        {
            const int r = roleFrom (p.name.toString());
            if (r < 0 || ! p.value.isArray()) return "Unknown signal.";
            std::set<int> to;
            for (auto& v : *p.value.getArray())
            {
                const int c = v.isInt() || v.isInt64() || v.isDouble() ? (int) v : 0;
                if (c < 1 || c > outputs) return "This output has no channel " + v.toString() + ".";
                to.insert (c);
            }
            u.own[(size_t) r] = true;
            u.wires[(size_t) r].assign (to.begin(), to.end());
        }
        const auto w = wiredFor (u, uid, outputs);
        for (auto& to : w.to) for (int c : to)
            if (! contains (w.outs, c)) return "VSC plays on sixteen channels at most, two of them for left and right.";
    }

    const auto shape = Upmix::shape (u.layout, u.withSub);
    if (body.hasProperty ("solo")) soloRole = roleFrom (body.getProperty ("solo", {}));
    if (std::find (shape.role.begin(), shape.role.end(), soloRole) == shape.role.end() || (mode == loudspeakers && ! u.withSub)) soloRole = -1;

    setups[setupKey (uid)] = u;
    speakersDue = true;
    applyPlan (uid);
    persistState();
    return {};
}

// `old`: from the time when there was only an upmix, for headphones or loudspeakers. It
// has a mode of its own now, and that is the one in use if the upmix was on.
void ControlServer::loadSpeakers (const juce::var& all, bool old)
{
    if (! all.isObject()) return;
    for (const bool ofHeadphones : { true, false })          // the loudspeakers' last: they win
        for (auto& p : all.getDynamicObject()->getProperties())
        {
            auto key = p.name.toString();
            const auto uid = key.fromFirstOccurrenceOf ("|", false, false);
            if (key.startsWith (listeningNames[headphones]) != ofHeadphones || uid.isEmpty()) continue;
            SpeakerSetup u;
            u.upmix = ! old ? (bool) p.value.getProperty ("upmix", true) : true;
            u.withSub = (bool) p.value.getProperty ("sub", false);
            for (int i = 0; i < Upmix::numLayouts; ++i) if (p.value.getProperty ("layout", {}).toString() == layoutNames[i]) u.layout = i;
            u.centre = numberOr (p.value, "centre", 1.0f, 0.0f, 1.0f);
            u.surround = numberOr (p.value, "surround", 1.0f, 0.0f, 2.0f);
            u.crossover = numberOr (p.value, "crossover", 80.0f, 0.0f, 200.0f);
            const auto speakers = p.value.getProperty ("speakers", {});
            for (int r = 0; r < Upmix::numRoles; ++r)
            {
                const auto l = speakers.getProperty (roleNames[r], {});
                auto& wires = u.wires[(size_t) r];
                auto add = [&wires] (const juce::var& v) { const int c = (int) v; if (c >= 1 && c <= 1024 && (int) wires.size() < OutputPatch::kMaxBus) wires.push_back (c); };
                if (auto* list = l.getProperty ("wires", {}).getArray()) { for (auto& v : *list) add (v); u.own[(size_t) r] = ! wires.empty() || list->isEmpty(); }
                else if (const auto one = l.getProperty ("channel", 0); (int) one > 0) { add (one); u.own[(size_t) r] = true; }      // the first version knew only one
                u.phase[(size_t) r] = (bool) l.getProperty ("phase", false);
                u.levelDb[(size_t) r] = numberOr (l, "level", u.levelDb[(size_t) r], kOffDb, kMostDb);
                u.distance[(size_t) r] = numberOr (l, "distance", 200.0f, 10.0f, kFarthest);
                u.cut[(size_t) r] = cutFrom (numberOr (l, "cut", -1.0f, -1.0f, 200.0f));
            }
            if (auto* subs = p.value.getProperty ("subs", {}).getArray())
                for (auto& l : *subs)
                    if (const int c = (int) numberOr (l, "channel", 0.0f, 0.0f, 1024.0f); c > 0)
                        u.subs[c] = { numberOr (l, "level", 0.0f, kOffDb, kMostDb), numberOr (l, "delay", 0.0f, 0.0f, SignalPatch::maxDelayMs),
                                      (bool) l.getProperty ("phase", false), (bool) l.getProperty ("back", false) };
            if (! old) { setups[key] = u; continue; }
            setups[juce::String (listeningNames[multichannel]) + "|" + uid] = u;
            if (ofHeadphones || ! (bool) p.value.getProperty ("on", false) || kept[loudspeakers].device != uid) continue;
            kept[multichannel] = kept[loudspeakers];
            if (listeningTo == loudspeakers) { listeningTo = multichannel; listeningBefore = loudspeakers; }
        }
}

void ControlServer::saveSpeakers()
{
    juce::DynamicObject::Ptr all = new juce::DynamicObject();
    for (auto& [key, u] : setups)
    {
        juce::DynamicObject::Ptr o = new juce::DynamicObject(), speakers = new juce::DynamicObject();
        o->setProperty ("upmix", u.upmix);
        o->setProperty ("layout", layoutNames[u.layout]);
        o->setProperty ("sub", u.withSub);
        o->setProperty ("centre", u.centre);
        o->setProperty ("surround", u.surround);
        o->setProperty ("crossover", u.crossover);
        for (int r = 0; r < Upmix::numRoles; ++r)
        {
            juce::DynamicObject::Ptr l = new juce::DynamicObject();
            if (u.own[(size_t) r])
            {
                juce::Array<juce::var> wires;
                for (int c : u.wires[(size_t) r]) wires.add (c);
                l->setProperty ("wires", wires);
            }
            l->setProperty ("phase", u.phase[(size_t) r]);
            l->setProperty ("level", u.levelDb[(size_t) r]);
            l->setProperty ("distance", u.distance[(size_t) r]);
            l->setProperty ("cut", u.cut[(size_t) r]);
            speakers->setProperty (roleNames[r], juce::var (l.get()));
        }
        juce::Array<juce::var> subs;
        for (auto& [channel, t] : u.subs)
        {
            juce::DynamicObject::Ptr l = new juce::DynamicObject();
            l->setProperty ("channel", channel); l->setProperty ("level", t.levelDb); l->setProperty ("delay", t.delayMs);
            l->setProperty ("phase", t.phase);   l->setProperty ("back", t.back);
            subs.add (juce::var (l.get()));
        }
        o->setProperty ("speakers", juce::var (speakers.get()));
        o->setProperty ("subs", subs);
        all->setProperty (juce::Identifier (key), juce::var (o.get()));
    }
    updateSettings ([&all] (juce::DynamicObject& o) { o.setProperty ("speakers", juce::var (all.get())); });
}

void ControlServer::keepListening (const juce::String& device)
{
    auto& k = kept[listeningTo];
    if (k.device != device) k.channel = 0;
    if (k.device != device || k.deviceName.isEmpty())
        if (const auto n = outputName (device); n.isNotEmpty() || k.device != device) k.deviceName = n;
    k.device = device;
    k.label = currentPresetLabel;
    k.eq = soundToVar();
}

void ControlServer::applyKept (const Kept& k)
{
    applySound (k.eq);
    currentPresetLabel = k.label;
}

void ControlServer::saveListening()
{
    updateSettings ([this] (juce::DynamicObject& o)
    {
        juce::DynamicObject::Ptr l = new juce::DynamicObject();
        l->setProperty ("now", listeningNames[listeningTo]);
        l->setProperty ("before", listeningNames[listeningBefore]);
        for (int i = 0; i < numListening; ++i)
        {
            juce::DynamicObject::Ptr k = new juce::DynamicObject();
            k->setProperty ("device", kept[i].device);
            k->setProperty ("deviceName", kept[i].deviceName);
            k->setProperty ("channel", kept[i].channel);
            k->setProperty ("label", kept[i].label);
            if (kept[i].eq.isObject()) k->setProperty ("eq", kept[i].eq);
            l->setProperty (listeningNames[i], juce::var (k.get()));
        }
        o.setProperty ("listening", juce::var (l.get()));
    });
}

juce::var ControlServer::listeningToVar()
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    juce::DynamicObject::Ptr l = new juce::DynamicObject();
    l->setProperty ("now", listeningNames[listeningTo]);
    for (int i = 0; i < numListening; ++i)
    {
        juce::DynamicObject::Ptr k = new juce::DynamicObject();
        k->setProperty ("device",     kept[i].device);
        k->setProperty ("deviceName", kept[i].deviceName);
        k->setProperty ("channel",    kept[i].channel);
        k->setProperty ("label",      i == listeningTo ? currentPresetLabel : kept[i].label);
        l->setProperty (listeningNames[i], juce::var (k.get()));
    }
    return juce::var (l.get());
}

juce::String ControlServer::switchListening (int to)
{
    const std::lock_guard<std::mutex> one (listeningMtx);
    const auto open = engine.getCurrentOutputUid();
    juce::String want;
    int from;
    Kept before, beforeTo;
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        from = listeningTo;
        if (to == from) return {};
        want = kept[to].device;
        if (want.isEmpty() && to == multichannel && outputName (kept[loudspeakers].device).isNotEmpty()) want = kept[loudspeakers].device;     // for the first time: most likely there
        if (want.isNotEmpty() && want != open && outputName (want).isEmpty())
            return (kept[to].deviceName.isNotEmpty() ? kept[to].deviceName : want)
                 + " is not connected. Connect it, or choose another output for " + (to == headphones ? "your headphones." : "your loudspeakers.");

        // The output that is open now belongs to the old mode, unless it only
        // stands in for one that is unplugged.
        before = kept[from];
        const bool standIn = before.device.isNotEmpty() && before.device != open && outputName (before.device).isEmpty();
        if (open.isEmpty() || (standIn && ! autoProfiles)) keepListening (before.device);
        else if (! standIn)                                keepListening (open);
        listeningBefore = from;
        listeningTo = to;
        soloRole = -1;
        beforeTo = kept[to];
        if (kept[to].device.isEmpty())            // for the first time. The engine asks whose loudspeakers it plays on
        {
            kept[to].device = want.isNotEmpty() ? want : open;
            kept[to].deviceName = outputName (kept[to].device);
        }
        changingListening = true;
    }
    const bool move = want.isNotEmpty() && want != open;
    const auto err = move ? engine.switchOutput (want) : juce::String();   // not under the lock, see stateMtx

    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    changingListening = false;
    if (err.isNotEmpty())                     // the previous output plays on, so its EQ does, too
    {
        applyKept (kept[from]);
        listeningTo = from;
        kept[from] = before;
        kept[to] = beforeTo;
        return err;
    }
    applyPlan (move ? want : open);   // the EQ changes while it is silent
    // Used for the first time: the settings of its output, or flat.
    if (kept[to].eq.isObject() || ! (move && autoProfiles)) applyKept (kept[to]);
    keepListening (move ? want : open);
    saveListening();
    persistState();
    return {};
}

juce::String ControlServer::moveListening (int which, const juce::String& uid, int channel, bool recall)
{
    const std::lock_guard<std::mutex> one (listeningMtx);
    juce::String name;
    int channels = 0;
    for (auto& d : engine.listOutputs()) if (d.uid == uid) { name = d.name; channels = d.outputChannels; }
    if (name.isEmpty()) return "This output is not connected.";
    if (channel > 0 && channel + 1 > channels)
        return name + " has no channels " + juce::String (channel) + "/" + juce::String (channel + 1) + ".";

    const auto open = engine.getCurrentOutputUid();
    Kept before;
    bool ownEq;
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto& k = kept[which];
        if (channel < 0) channel = uid == k.device ? k.channel : 0;
        // Not if two play on one device: its profile may be the EQ of the other one.
        const auto from = which == listeningTo ? open : k.device;
        ownEq = recall && autoProfiles && uid != from;
        for (int i = 0; i < numListening; ++i) if (i != which && kept[i].device.isNotEmpty() && (kept[i].device == uid || kept[i].device == from)) ownEq = false;
        if (which != listeningTo)
        {
            if (ownEq)
            {
                if (k.eq.isObject()) saveProfileEq (k.device, k.eq, k.label);
                const auto p = config.loadProfiles().getProperty (juce::Identifier (uid), {});
                k.eq = p.getProperty ("eq", {});
                k.label = p.getProperty ("label", {}).toString();
            }
            k.device = uid;
            k.deviceName = name;
            k.channel = channel;
            saveListening();
            return {};
        }
        keepListening (k.device);
        before = k;
        k.device = uid;                       // already now: the engine asks for the channels when it opens it
        k.deviceName = name;
        k.channel = channel;
        changingListening = true;
    }
    // Also if it is open already, but only standing in for one that is unplugged: now it is meant to stay.
    const auto err = uid != open || uid != engine.getPreferredOutputUid() ? engine.switchOutput (uid) : juce::String();

    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    changingListening = false;
    if (err.isNotEmpty()) kept[which] = before;
    applyPlan (err.isEmpty() ? uid : open);
    if (err.isNotEmpty() || ! ownEq) applyKept (kept[which]);
    if (err.isEmpty()) keepListening (uid);
    saveListening();
    persistState();
    return err;
}

bool ControlServer::start()
{
    // Load app settings (remote access). Default: localhost-only.
    if (auto s = config.loadSettings(); auto* o = s.getDynamicObject())
    {
        remoteAccess = (bool) o->getProperty ("remote");
        pairingToken = o->getProperty ("pairingToken").toString().toStdString();
        // Feedback protection defaults ON; only an explicit false disables it.
        if (o->hasProperty ("feedbackProtect"))
            engine.getFeedbackGuard().setEnabled ((bool) o->getProperty ("feedbackProtect"));
        if (o->hasProperty ("autoProfiles")) autoProfiles = (bool) o->getProperty ("autoProfiles");
        if (auto* l = o->getProperty ("listening").getDynamicObject())
        {
            auto which = [&l] (const char* name, int none)
            {
                for (int i = 0; i < numListening; ++i) if (l->getProperty (name).toString() == listeningNames[i]) return i;
                return none;
            };
            listeningTo = which ("now", headphones);
            listeningBefore = which ("before", listeningTo == headphones ? loudspeakers : headphones);
            for (int i = 0; i < numListening; ++i)
                if (auto* k = l->getProperty (listeningNames[i]).getDynamicObject())
                    kept[i] = { k->getProperty ("device").toString(), k->getProperty ("deviceName").toString(),
                                juce::jlimit (0, 1024, (int) k->getProperty ("channel")),
                                k->getProperty ("label").toString(), k->getProperty ("eq") };
        }
        const bool old = ! o->hasProperty ("speakers");
        loadSpeakers (o->getProperty (old ? "upmix" : "speakers"), old);
        if (auto* dj = o->getProperty ("ducking").getDynamicObject())
        {
            auto ds = duckingFromVar (*dj);
            engine.getAppMixer().setDucking (ds);
        }
    }

    if (pairingToken.size() != 32) newPairingToken();

    // A plugin that was installed from here gets the files of this version.
    for (bool firefox : { false, true })
        if (pluginFolder (config, firefox).isDirectory()) copyPlugin (config, firefox);

    // Which plugins were in use. They start after everything else, see Main.cpp.
    engine.getPlugins().open (config.getFolder(), juce::File::getSpecialLocation (juce::File::currentExecutableFile)
                                                      .getParentDirectory().getSiblingFile ("Helpers").getChildFile ("vsc-plugin-check"));

    // Asked before every opening, so before the first device is restored.
    engine.chooseOutputPlan = [this] (const juce::String& uid) { return planFor (uid); };

    // Restore the last session: EQ, routing, devices and per-app gains.
    juce::String stateOutput;
    if (auto state = config.loadState(); state.isNotEmpty())
    {
        auto parsed = juce::JSON::parse (state);
        applyFull (engine, parsed, true);
        applyRoom (parsed.getProperty ("room", {}));

        juce::String restored = "EQ + routing";
        if (auto* o = parsed.getDynamicObject())
        {
            // Devices first: switching one rebuilds the audio graph, and doing
            // that after the app gains were applied would disturb the taps.
            if (auto* d = o->getProperty ("devices").getDynamicObject())
            {
                const auto out = stateOutput = d->getProperty ("output").toString();
                const auto in  = d->getProperty ("input").toString();
                // A device that is not connected right now is used once it is back.
                if (out.isNotEmpty()) { engine.restoreOutput (out); restored << ", output"; }
                if (in.isNotEmpty())  { engine.getInput().restoreInput (in); restored << ", input"; }
            }

            if (auto* g = o->getProperty ("appGains").getDynamicObject())
            {
                std::vector<std::pair<std::string, float>> gains;
                for (auto& prop : g->getProperties())
                    gains.emplace_back (prop.name.toString().toStdString(),
                                        (float) (double) prop.value);
                if (! gains.empty())
                {
                    engine.getAppMixer().setSavedGains (gains);
                    restored << ", " << (int) gains.size() << " app gain(s)";
                }
            }
        }
        juce::Logger::writeToLog ("ControlServer: restored " + restored + " from disk");
    }

    // Per-device profiles follow ANY output change (manual or hot-plug) via this
    // single hook, so the logic lives in one place.
    engine.onOutputChanged = [this] (const juce::String& uid) { handleOutputChanged (uid); };
    lastProfiledUid = engine.getCurrentOutputUid();
    // Nothing open yet (permission pending, device unplugged): the EQ we have
    // belongs to the device it was saved with.
    if (lastProfiledUid.isEmpty()) lastProfiledUid = stateOutput;
    // The restored EQ belongs to the device it was saved with. Without a profile
    // applyProfileFor() starts flat, which is right for another device but would
    // wipe the EQ here if the device is the same, or if there is none at all.
    if (autoProfiles && lastProfiledUid.isNotEmpty()
        && (hasProfile (lastProfiledUid) || (stateOutput.isNotEmpty() && stateOutput != lastProfiledUid)))
        applyProfileFor (lastProfiledUid);
    if (autoProfiles) followOutput (lastProfiledUid);
    applyPlan (engine.getCurrentOutputUid());   // silent until now

    if (! saver.joinable()) saver = std::thread ([this] { saveLoop(); });
    return buildAndListen();
}

// (Re)create the httplib server, register all routes, and bind on the current
// address (localhost or LAN, per `remoteAccess`). Called from start() and again
// whenever the remote-access setting changes — it recreates the server so the
// bind address can change; persisted state is restored once in start(), not here.
void ControlServer::retryIfNotListening()
{
    if (! listening && juce::Time::getMillisecondCounter() - lastListenAttempt > 3000)
    {
        stopListening();
        buildAndListen();
    }
}

bool ControlServer::buildAndListen()
{
    lastListenAttempt = juce::Time::getMillisecondCounter();
    server = std::make_unique<GuardedServer>();

    // A pool thread is occupied for the whole lifetime of a keep-alive
    // connection, not just for one request. The browser extension alone holds
    // several (it syncs twice a second), each open UI tab holds more, and any
    // LAN client adds to that — the default here is only 8, which the extension
    // plus one UI can nearly exhaust, stalling requests. Idle threads are cheap;
    // give it real headroom.
    server->new_task_queue = [] { return new httplib::ThreadPool (32); };

    // --- Who may talk to us; the rules are in HttpGuard.h ---
    server->set_payload_max_length (httpguard::maxUpload);
    server->set_pre_routing_handler ([this] (const httplib::Request& req, httplib::Response& res)
    {
        using Handled = httplib::Server::HandlerResponse;
        std::string token;
        { const std::lock_guard<std::recursive_mutex> lk (stateMtx); token = pairingToken; }

        // Opening a pairing link: remember the token and drop it from the address bar.
        if (req.method == "GET" && req.path == "/" && req.has_param ("pair")
            && httpguard::tokenMatches (req.get_param_value ("pair"), token))
        {
            res.set_header ("Set-Cookie", "vsc_pair=" + token + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000");
            res.set_redirect ("/", 303);
            return Handled::Handled;
        }

        httpguard::Request r;
        r.method = req.method;  r.path = req.path;  r.remoteAddress = req.remote_addr;
        r.host = req.get_header_value ("Host");
        r.origin = req.get_header_value ("Origin");
        r.contentType = req.get_header_value ("Content-Type");
        r.token = httpguard::cookie (req.get_header_value ("Cookie"), "vsc_pair");
        r.taggedExtension = req.has_header ("X-VSC-Extension");
        r.length = req.get_header_value_u64 ("Content-Length");
        int status = httpguard::check (r, token);
        if (status == 0) return Handled::Unhandled;
        res.status = status;
        res.set_content (status == 401
            ? "This device is not paired. On the Mac, open VSC > Settings > Remote and use the pairing link shown there.\n"
            : "Request refused.\n", "text/plain");
        return Handled::Handled;
    });
    server->set_exception_handler ([] (const httplib::Request&, httplib::Response& res, std::exception_ptr e)
    {
        try { std::rethrow_exception (e); }
        catch (const BadRequest&) { res.status = 400; res.set_content ("{\"error\":\"invalid JSON\"}", "application/json"); }
        catch (...)               { res.status = 500; res.set_content ("{\"error\":\"internal error\"}", "application/json"); }
    });
    server->set_default_headers ({ { "X-Content-Type-Options", "nosniff" },
                                   { "X-Frame-Options", "DENY" },
                                   { "Cross-Origin-Resource-Policy", "same-origin" },
                                   { "Referrer-Policy", "no-referrer" } });

    // --- Static web UI ---
    if (juce::File (webuiDir).isDirectory())
    {
        if (! server->set_mount_point ("/", webuiDir.toStdString()))
            juce::Logger::writeToLog ("ControlServer: could not mount " + webuiDir);
    }
    else
    {
        juce::Logger::writeToLog ("ControlServer: webui dir missing (" + webuiDir
                                  + ") — API still available. Run `npm run build` in webui/.");
    }

    // --- EQ bands: {global, left, right} sections ---
    server->Get ("/api/eq", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto v = soundToVar();
        if (auto* o = v.getDynamicObject()) { o->setProperty ("bypass", engine.getEq().isBypassed());
                                              o->setProperty ("preset", currentPresetLabel); }
        res.set_content (juce::JSON::toString (v).toStdString(), "application/json");
    });

    server->Post ("/api/eq", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto& rack = engine.getEq();
        auto body = parseBody (req);
        if (body.hasProperty ("on")) applySwitched (rack, body); else applyRack (rack, body);
        if (body.hasProperty ("room")) applyRoom (body.getProperty ("room", {}));   // both at once, so no level in between is heard
        if (auto* bo = body.getDynamicObject())
            currentPresetLabel = bo->hasProperty ("label") ? bo->getProperty ("label").toString()
                                                           : juce::String();   // manual edit => custom
        persistState();   // persist EQ + routing together
        res.set_content (rackToJson (rack, engine.getNumOutputChannels()).toStdString(), "application/json");
    });

    // The switch of the first stage, for a quick before/after too. Body {on: bypassed}.
    // Kept with the EQ, so each output has its own.
    server->Post ("/api/eq/bypass", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("on"))
            { engine.getEq().setBypass ((bool) o->getProperty ("on")); persistState(); }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("bypass", engine.getEq().isBypassed());
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    // --- The second stage: the room ---
    server->Get ("/api/eq/room", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        res.set_content (juce::JSON::toString (roomToVar()).toStdString(), "application/json");
    });
    server->Post ("/api/eq/room", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        const auto body = parseBody (req);
        if (! body.isObject()) { res.status = 400; res.set_content ("{\"error\":\"expected a rack\"}", "application/json"); return; }
        applyRoom (body);
        persistState();
        res.set_content (juce::JSON::toString (roomToVar()).toStdString(), "application/json");
    });
    server->Post ("/api/eq/room/bypass", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        const auto body = parseBody (req);
        if (body.hasProperty ("on")) { engine.getRoomEq().setBypass ((bool) body.getProperty ("on", false)); persistState(); }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("bypass", engine.getRoomEq().isBypassed());
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    // --- Routing (mixer matrix) ---
    server->Get ("/api/routing", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        res.set_content (juce::JSON::toString (routerToVar (engine.getRouter(), Router::kMaxIn, engine.getNumRouterOutputs())).toStdString(), "application/json");
    });
    server->Post ("/api/routing", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        applyRouter (engine.getRouter(), parseBody (req));
        persistState();
        res.set_content (juce::JSON::toString (routerToVar (engine.getRouter(), Router::kMaxIn, engine.getNumRouterOutputs())).toStdString(), "application/json");
    });

    // --- Presets ---
    server->Get ("/api/presets", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        juce::Array<juce::var> names;
        for (auto& n : config.listPresets()) names.add (n);
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("presets", names);
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    // Save the current rack under a name.
    server->Post ("/api/presets/save", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const juce::String name = o != nullptr ? o->getProperty ("name").toString().trim() : juce::String();
        if (name.isEmpty()) { res.status = 400; res.set_content ("{\"error\":\"name required\"}", "application/json"); return; }
        config.savePreset (name, fullStateJson (engine, false));   // EQ + routing (no audio format)
        juce::Array<juce::var> names; for (auto& n : config.listPresets()) names.add (n);
        juce::DynamicObject::Ptr root = new juce::DynamicObject(); root->setProperty ("presets", names);
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    // Load a named preset; returns the resulting rack. With {only: "eq"} the routing and
    // the microphone stay as they are.
    server->Post ("/api/presets/load", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const juce::String name = o != nullptr ? o->getProperty ("name").toString() : juce::String();
        const juce::String json = config.loadPreset (name);
        if (json.isEmpty()) { res.status = 404; res.set_content ("{\"error\":\"preset not found\"}", "application/json"); return; }
        const auto preset = juce::JSON::parse (json);
        if (o->getProperty ("only").toString() == "eq")
            applySwitched (engine.getEq(), preset.getProperty ("eq", preset));
        else
            applyFull (engine, preset);   // EQ + routing (or legacy EQ-only)
        currentPresetLabel = name;   // reflect the loaded preset in the indicator
        persistState();
        // Return both so the UI can refresh EQ and routing.
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("eq",      rackToVar   (engine.getEq(),     engine.getNumOutputChannels()));
        root->setProperty ("routing", routerToVar (engine.getRouter(), Router::kMaxIn, engine.getNumRouterOutputs()));
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    server->Post ("/api/presets/delete", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        if (o != nullptr) config.deletePreset (o->getProperty ("name").toString());
        juce::Array<juce::var> names; for (auto& n : config.listPresets()) names.add (n);
        juce::DynamicObject::Ptr root = new juce::DynamicObject(); root->setProperty ("presets", names);
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    // --- Live spectrum: {in, out} arrays of dBFS, log-spaced 20 Hz–20 kHz ---
    server->Get ("/api/spectrum", [this] (const httplib::Request&, httplib::Response& res)
    {
        auto arr = [] (const std::vector<float>& db)
        {
            juce::MemoryOutputStream m;
            m << '[';
            for (size_t i = 0; i < db.size(); ++i) { if (i) m << ','; m << juce::String (db[i], 1); }
            m << ']';
            return m.toString();
        };
        const juce::String body = "{\"in\":"  + arr (engine.getSpectrumIn())
                                + ",\"outMono\":" + arr (engine.getSpectrumOutMono())
                                + ",\"outL\":" + arr (engine.getSpectrumOutL())
                                + ",\"outR\":" + arr (engine.getSpectrumOutR()) + "}";
        res.set_content (body.toStdString(), "application/json");
    });

    // Input-side spectrum: raw mic (pre-EQ) + processed (post-EQ), for the input EQ plot.
    server->Get ("/api/spectrum/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        auto arr = [] (const std::vector<float>& db)
        {
            juce::MemoryOutputStream m;
            m << '[';
            for (size_t i = 0; i < db.size(); ++i) { if (i) m << ','; m << juce::String (db[i], 1); }
            m << ']';
            return m.toString();
        };
        const juce::String body = "{\"in\":" + arr (engine.getInput().getSpectrumRaw())
                                + ",\"proc\":" + arr (engine.getInput().getSpectrumProc()) + "}";
        res.set_content (body.toStdString(), "application/json");
    });

    // --- Per-channel meters (routing view) ---
    server->Get ("/api/meters", [this] (const httplib::Request&, httplib::Response& res)
    {
        const auto m = engine.getMeters();
        const int nOut = engine.getNumOutputChannels();
        juce::MemoryOutputStream s;
        s << "{\"inputs\":[";
        for (int i = 0; i < Router::kMaxIn; ++i) { if (i) s << ','; s << juce::String (m.inputs[(size_t) i], 4); }
        s << "],\"outputs\":[";
        for (int o = 0; o < nOut && o < OutputPatch::kMaxBus; ++o) { if (o) s << ','; s << juce::String (m.outputs[(size_t) o], 4); }
        s << "],\"signals\":[";                                    // one for each loudspeaker, before crossover and wires
        for (int o = 0; o < Router::kMaxOut; ++o) { if (o) s << ','; s << juce::String (m.signals[(size_t) o], 4); }
        s << "]}";
        res.set_content (s.toString().toStdString(), "application/json");
    });

    // --- Diagnostics: signal levels + callback activity ---
    server->Get ("/api/levels", [this] (const httplib::Request&, httplib::Response& res)
    {
        auto l = engine.getLevels();
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("inPeak",    l.inPeak);
        o->setProperty ("outPeak",   l.outPeak);
        o->setProperty ("callbacks", (juce::int64) l.callbacks);
        o->setProperty ("vscIn0",    l.vscIn0);
        o->setProperty ("physOut0",  l.physOut0);
        o->setProperty ("numIn",     l.numIn);
        o->setProperty ("numOut",    l.numOut);
        res.set_content (juce::JSON::toString (juce::var (o.get())).toStdString(), "application/json");
    });

    // --- Output devices (Slice 1.5) ---
    server->Get ("/api/output-devices", [this] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (outputsToJson (engine).toStdString(), "application/json");
    });

    server->Post ("/api/output-device", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        auto* obj = parsed.getDynamicObject();
        if (obj == nullptr || ! obj->hasProperty ("uid"))
        {
            res.status = 400;
            res.set_content ("{\"error\":\"expected {uid}\"}", "application/json");
            return;
        }
        const juce::String uid = obj->getProperty ("uid").toString();
        const juce::String err = engine.switchOutput (uid);   // fires onOutputChanged -> profiles
        if (err.isNotEmpty()) { res.status = 500; applyPlan (engine.getCurrentOutputUid()); }
        else { const std::lock_guard<std::recursive_mutex> lk (stateMtx); persistState(); }
        res.set_content (outputsToJson (engine).toStdString(), "application/json");
    });

    // --- Input devices (input-processing engine) ---
    server->Get ("/api/input-devices", [this] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (inputsToJson (engine).toStdString(), "application/json");
    });
    server->Post ("/api/input-device", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        auto* obj = parsed.getDynamicObject();
        // Body {uid}; empty uid / "none" turns input processing off.
        const juce::String uid = (obj != nullptr && obj->hasProperty ("uid")) ? obj->getProperty ("uid").toString() : juce::String();
        if (uid != engine.getInput().getCurrentInputUid()) engine.setMicMonitoring (false);
        const juce::String err = engine.getInput().switchInput (uid);
        if (err.isNotEmpty()) res.status = 500;
        else persistState();   // come back to this device next launch
        res.set_content (inputsToJson (engine).toStdString(), "application/json");
    });

    // --- Audio format (sample rate + buffer size) ---
    auto audioSettingsJson = [this] ()
    {
        auto numArr = [] (auto&& vals)
        {
            juce::Array<juce::var> a;
            for (auto v : vals) a.add ((double) v);
            return a;
        };
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        const auto s = engine.getDeviceState();
        root->setProperty ("sampleRate",  s.sampleRate);
        root->setProperty ("bufferSize",  s.bufferSize);
        root->setProperty ("sampleRates", numArr (s.sampleRates));
        root->setProperty ("bufferSizes", numArr (s.bufferSizes));
        return juce::JSON::toString (juce::var (root.get()));
    };
    server->Get ("/api/audio-settings", [audioSettingsJson] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (audioSettingsJson().toStdString(), "application/json");
    });
    server->Post ("/api/audio-settings", [this, audioSettingsJson] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const double sr  = (o != nullptr && o->hasProperty ("sampleRate")) ? (double) o->getProperty ("sampleRate") : 0.0;
        const int    buf = (o != nullptr && o->hasProperty ("bufferSize")) ? (int)    o->getProperty ("bufferSize") : 0;
        const juce::String err = engine.setAudioParams (sr, buf);
        persistState();
        if (err.isNotEmpty()) res.status = 500;
        res.set_content (audioSettingsJson().toStdString(), "application/json");
    });

    // --- Input EQ (mic -> VSC), mirrors /api/eq ---
    server->Get ("/api/eq/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto v = rackToVar (engine.getInput().getEq(), engine.getInput().getNumInputChannels());
        if (auto* o = v.getDynamicObject()) o->setProperty ("bypass", engine.getInput().getEq().isBypassed());
        res.set_content (juce::JSON::toString (v).toStdString(), "application/json");
    });
    server->Post ("/api/eq/in", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        applyRack (engine.getInput().getEq(), parseBody (req));
        persistState();
        res.set_content (rackToJson (engine.getInput().getEq(), engine.getInput().getNumInputChannels()).toStdString(), "application/json");
    });
    server->Post ("/api/eq/in/bypass", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("on"))
            { engine.getInput().getEq().setBypass ((bool) o->getProperty ("on")); persistState(); }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("bypass", engine.getInput().getEq().isBypassed());
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    // --- Input routing (mic channels -> VSC channels), mirrors /api/routing ---
    server->Get ("/api/routing/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        res.set_content (juce::JSON::toString (routerToVar (engine.getInput().getRouter(),
            engine.getInput().getNumInputChannels(), Router::kMaxOut)).toStdString(), "application/json");
    });
    server->Post ("/api/routing/in", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        applyRouter (engine.getInput().getRouter(), parseBody (req));
        persistState();
        res.set_content (juce::JSON::toString (routerToVar (engine.getInput().getRouter(),
            engine.getInput().getNumInputChannels(), Router::kMaxOut)).toStdString(), "application/json");
    });

    // Whether the microphone may be heard on the output, and which virtual channels
    // are closed to it because the output plays them. Never saved: it is off again
    // after a restart and after a change of the output or the microphone.
    auto micMonitorJson = [this]
    {
        juce::Array<juce::var> blocked;
        for (bool b : engine.getInput().getRouter().getBlocked()) blocked.add (b);
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("on", engine.isMicMonitoring());
        o->setProperty ("blocked", blocked);
        return juce::JSON::toString (juce::var (o.get())).toStdString();
    };
    server->Get ("/api/mic-monitor", [micMonitorJson] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (micMonitorJson(), "application/json");
    });
    server->Post ("/api/mic-monitor", [this, micMonitorJson] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("on"))
            engine.setMicMonitoring ((bool) o->getProperty ("on"));
        res.set_content (micMonitorJson(), "application/json");
    });

    // --- A plugin in the playback and one in the recording. Every body names the chain:
    // {chain: "playback" | "recording"}. Those that change something answer with the state,
    // and with `error` if it did not work.
    server->Get ("/api/plugins", [this] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (juce::JSON::toString (engine.getPlugins().status(), true).toStdString(), "application/json");
    });
    server->Get ("/api/plugins/found", [this] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (juce::JSON::toString (engine.getPlugins().found(), true).toStdString(), "application/json");
    });
    // {again: true} also looks at those again that had a problem the last time.
    server->Post ("/api/plugins/search", [this] (const httplib::Request& req, httplib::Response& res)
    {
        engine.getPlugins().search ((bool) parseBody (req).getProperty ("again", false));
        res.set_content (juce::JSON::toString (engine.getPlugins().status(), true).toStdString(), "application/json");
    });
    auto forPlugin = [this] (const char* path, std::function<juce::String (PluginHost&, PluginHost::Chain, const juce::var&)> act)
    {
        server->Post (path, [this, act] (const httplib::Request& req, httplib::Response& res)
        {
            const auto body = parseBody (req);
            const auto name = body.getProperty ("chain", {}).toString();
            auto& p = engine.getPlugins();
            juce::String error = "Unknown chain";
            for (auto c : { PluginHost::playback, PluginHost::recording })
                if (name == PluginHost::names[c]) error = act (p, c, body);
            auto v = p.status();
            if (error.isEmpty()) persistState();              // the switch belongs to the output
            else { res.status = 400; v.getDynamicObject()->setProperty ("error", error); }
            res.set_content (juce::JSON::toString (v, true).toStdString(), "application/json");
        });
    };
    forPlugin ("/api/plugins/use",    [] (PluginHost& p, PluginHost::Chain c, const juce::var& b) { return p.use (c, b.getProperty ("id", {}).toString()); });
    forPlugin ("/api/plugins/undo",   [] (PluginHost& p, PluginHost::Chain c, const juce::var&)   { return p.undo (c); });
    forPlugin ("/api/plugins/window", [] (PluginHost& p, PluginHost::Chain c, const juce::var& b) { return p.showWindow (c, (bool) b.getProperty ("show", true)); });
    forPlugin ("/api/plugins/switch", [] (PluginHost& p, PluginHost::Chain c, const juce::var& b) { p.setOn (c, (bool) b.getProperty ("on", true)); return juce::String(); });
    forPlugin ("/api/plugins/channels", [] (PluginHost& p, PluginHost::Chain c, const juce::var& b)
        { p.setChannels (c, (int) b.getProperty ("first", 1) - 1, (int) b.getProperty ("count", 2)); return juce::String(); });

    // --- Input meters (physical in pre-process, VSC destination post) ---
    server->Get ("/api/meters/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        const auto m = engine.getInput().getMeters();
        const int nIn = engine.getInput().getNumInputChannels();
        juce::MemoryOutputStream s;
        s << "{\"inputs\":[";
        for (int i = 0; i < nIn && i < Router::kMaxIn; ++i) { if (i) s << ','; s << juce::String (m.inputs[(size_t) i], 4); }
        s << "],\"outputs\":[";
        for (int o = 0; o < Router::kMaxOut; ++o) { if (o) s << ','; s << juce::String (m.outputs[(size_t) o], 4); }
        s << "]}";
        res.set_content (s.toString().toStdString(), "application/json");
    });

    // --- Per-application mixer (CoreAudio process taps) ---
    server->Get ("/api/app-mixer", [this] (const httplib::Request&, httplib::Response& res)
    {
        auto& m = engine.getAppMixer();
        m.refresh();
        juce::Array<juce::var> apps;
        for (auto& a : m.getApps())
        {
            juce::DynamicObject::Ptr o = new juce::DynamicObject();
            o->setProperty ("id",    (juce::int64) a.id);
            o->setProperty ("pid",   a.pid);
            o->setProperty ("name",  juce::String::fromUTF8 (a.name.c_str()));
            o->setProperty ("bundleId", juce::String::fromUTF8 (a.bundleId.c_str()));
            // A link, not the picture: this answer is fetched several times a second.
            // It carries the app, so the picture at a given link never changes.
            o->setProperty ("icon", a.hasIcon ? "/api/app-mixer/icon?id=" + juce::String ((juce::int64) a.id)
                                                    + "&v=" + juce::String (juce::String (a.bundleId.c_str()).hashCode())
                                              : juce::String());
            o->setProperty ("level", a.level);
            o->setProperty ("inUse", a.inUse);
            o->setProperty ("gain",  a.gain);
            // What transport control this app supports, so the UI can show a
            // real button, a caveated one, or fall back to mute — never a dead
            // control. See MediaControl.h for what each tier costs.
            switch (MediaControl::capabilityFor (a.bundleId))
            {
                case MediaControl::Capability::Script:       o->setProperty ("transport", "full");      break;
                case MediaControl::Capability::PlayPause:    o->setProperty ("transport", "playpause"); break;
                case MediaControl::Capability::BrowserSetup: o->setProperty ("transport", "setup");     break;
                case MediaControl::Capability::BrowserExtension:
                                                             o->setProperty ("transport", "extension"); break;
                case MediaControl::Capability::MediaKey:     o->setProperty ("transport", "mediakey");  break;
                case MediaControl::Capability::None:         o->setProperty ("transport", "none");      break;
            }
            apps.add (juce::var (o.get()));
        }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("available", m.isAvailable());
        root->setProperty ("apps", apps);
        // Drives the "enable extra control" affordance for non-scriptable apps.
        root->setProperty ("accessibility", MediaControl::accessibilityTrusted());
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });
    // Only the levels: small, because it is asked for 25 times a second.
    server->Get ("/api/app-mixer/levels", [this] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (levelsJson(), "application/json");
    });
    server->Get ("/api/app-mixer/icon", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto png = engine.getAppMixer().getIcon ((uint32_t) std::strtoul (req.get_param_value ("id").c_str(), nullptr, 10));
        if (png.empty()) { res.status = 404; return; }
        res.set_header ("Cache-Control", "private, max-age=86400, immutable");
        res.set_content (png, "image/png");
    });
    server->Post ("/api/app-mixer/gain", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("id"))
        {
            engine.getAppMixer().setGain ((uint32_t) (juce::int64) o->getProperty ("id"),
                                          (float) (double) o->getProperty ("gain"));
            persistState();   // remember it for next launch
        }
        res.set_content ("{\"ok\":true}", "application/json");
    });

    // Transport control for one app. Dispatched asynchronously inside
    // MediaControl (a first-time Automation prompt would otherwise stall this
    // thread until the user answers), so "ok" means dispatched, not obeyed.
    server->Post ("/api/app-mixer/transport", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        bool ok = false;
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("id"))
        {
            const auto id  = (uint32_t) (juce::int64) o->getProperty ("id");
            const auto cmd = o->getProperty ("cmd").toString().toStdString();
            for (auto& a : engine.getAppMixer().getApps())
                if (a.id == id) { ok = MediaControl::send (a.bundleId, cmd); break; }
        }
        res.set_content (ok ? "{\"ok\":true}" : "{\"ok\":false}", "application/json");
    });

    // Ask for Accessibility so media keys stop being silently dropped. Shows the
    // system prompt offering to open System Settings; the grant itself is manual.
    server->Post ("/api/app-mixer/accessibility", [] (const httplib::Request&, httplib::Response& res)
    {
        MediaControl::requestAccessibility();
        res.set_content (MediaControl::accessibilityTrusted() ? "{\"ok\":true}" : "{\"ok\":false}",
                         "application/json");
    });

    //--------------------------------------------------------------------------
    // Browser extension bridge.
    //
    // CORS is deliberately NOT "*": the control API has no authentication, so a
    // wildcard would let any web page the user visits drive their audio (pages
    // can reach 127.0.0.1). Only extension origins are allowed, and a page
    // cannot forge an Origin header — the browser sets it.
    //
    // HttpGuard already let only extensions through: either the Origin says so,
    // or the request carries X-VSC-Extension, which a page cannot send without a
    // preflight that we never grant it. The header path exists because Firefox
    // does not reliably send an Origin for background requests made under a host
    // permission, which once silently 403'd the whole Firefox add-on.
    auto allowOrigin = [] (const httplib::Request& req, httplib::Response& res)
    {
        const auto origin = req.get_header_value ("Origin");
        if (! httpguard::isExtensionOrigin (origin)) return;
        res.set_header ("Access-Control-Allow-Origin", origin);
        res.set_header ("Access-Control-Allow-Headers", "Content-Type, X-VSC-Extension");
    };

    server->Options ("/api/browser/sync", [allowOrigin] (const httplib::Request& req, httplib::Response& res)
    {
        allowOrigin (req, res);
        res.set_header ("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.status = 204;
    });

    // The extension's heartbeat: tab list up, queued commands back down.
    server->Post ("/api/browser/sync", [this, allowOrigin] (const httplib::Request& req, httplib::Response& res)
    {
        allowOrigin (req, res);

        auto parsed = parseBody (req);
        std::vector<TabCommand> pending;
        juce::Array<juce::var> duck;
        bool resend = false, watched = false;
        int next = 100;
        {
            std::lock_guard<std::mutex> lk (tabsMtx);
            if (auto* o = parsed.getDynamicObject(); o != nullptr)
            {
                auto which = o->getProperty ("browser").toString().toStdString();
                if (which.empty()) which = "unknown";
                auto& st = browsers[which];
                const double now = meterClock();
                st.protocol = (int) o->getProperty ("protocol");
                st.lastSync = juce::Time::getMillisecondCounterHiRes();
                pending.swap (st.queue);
                const auto rev = o->getProperty ("rev").toString().toStdString();
                if (auto* list = o->getProperty ("tabs").getArray()) { takeTabs (st, *list); st.rev = rev; }
                else resend = st.rev != rev;                               // the engine was started again
                if (auto* open = o->getProperty ("open").getArray())       // all tabs, listed or not
                {
                    auto forget = [open] (auto& m) { for (auto it = m.begin(); it != m.end();) it = open->contains (it->first) ? std::next (it) : m.erase (it); };
                    forget (st.roles); forget (st.measured); forget (st.heardAt);
                }
                for (auto& t : st.tabs) if (t.audible && ! t.muted) st.heardAt[t.id] = now;
                if (auto* m = o->getProperty ("levels").getDynamicObject())
                    for (auto& p : m->getProperties())
                        if (auto* v = p.value.getArray(); v != nullptr && v->size() == 2)
                        {
                            const int id = p.name.toString().getIntValue();
                            const float level = (float) (double) (*v)[0], energy = (float) (double) (*v)[1];
                            if (! std::isfinite (level) || ! std::isfinite (energy)
                                || std::none_of (st.tabs.begin(), st.tabs.end(), [id] (auto& t) { return t.id == id; })) continue;
                            auto& x = st.measured[id];
                            x.level.push (std::clamp (level, 0.0f, 8.0f), now);
                            x.energy = std::clamp (energy, 0.0f, 64.0f);
                            x.at = now;
                        }
                // Quick while somebody looks or tabs turn each other down, else it need not be.
                watched = now - levelsAskedAt.load() < 3.0;
                next = watched ? (st.measured.empty() ? 100 : 50) : st.roles.empty() ? 500 : 100;
                duck = duckTabs (which, st);
            }
        }

        juce::Array<juce::var> cmds;
        for (auto& c : pending)
        {
            juce::DynamicObject::Ptr o = new juce::DynamicObject();
            o->setProperty ("tabId", c.tabId);
            o->setProperty ("cmd",   juce::String (c.cmd.c_str()));
            o->setProperty ("value", c.value);
            cmds.add (juce::var (o.get()));
        }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("commands", cmds);
        root->setProperty ("duck", duck);
        root->setProperty ("resend", resend);       // the tab list, please
        root->setProperty ("watched", watched);     // somebody looks at the meters
        root->setProperty ("next", next);           // ms until the next sync
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    // What the web UI reads. `connected` goes false when the extension stops
    // syncing, so the UI can say "install the add-on" instead of showing a
    // frozen tab list.
    server->Get ("/api/browser/tabs", [this] (const httplib::Request&, httplib::Response& res)
    {
        juce::Array<juce::var> out;
        {
            std::lock_guard<std::mutex> lk (tabsMtx);
            const double now = meterClock();
            for (auto& kv : browsers)
            {
                if (! kv.second.connected()) continue;      // that extension stopped syncing
                juce::Array<juce::var> arr;
                for (auto& t : kv.second.tabs)
                {
                    juce::DynamicObject::Ptr o = new juce::DynamicObject();
                    o->setProperty ("id",      t.id);
                    o->setProperty ("title",   juce::String::fromUTF8 (t.title.c_str()));
                    o->setProperty ("url",     juce::String::fromUTF8 (t.url.c_str()));
                    o->setProperty ("audible", t.audible);
                    o->setProperty ("muted",   t.muted);
                    o->setProperty ("playing", t.playing);
                    o->setProperty ("volume",  t.volume);
                    if (auto it = kv.second.roles.find (t.id); it != kv.second.roles.end())
                        o->setProperty ("role", it->second == Role::master ? "master" : it->second == Role::slave ? "slave" : "none");
                    const auto h = kv.second.heardAt.find (t.id);
                    o->setProperty ("inUse", h != kv.second.heardAt.end() && now - h->second < ProcessTapManager::App::keepSeconds);
                    // A link, as for apps: the pictures of a few tabs are 50 KB and more.
                    o->setProperty ("icon", t.icon.rfind ("data:image/", 0) != 0 ? juce::String()
                                                : "/api/browser/icon?browser=" + juce::String (kv.first) + "&id=" + juce::String (t.id)
                                                    + "&v=" + juce::String::toHexString (juce::String (t.icon.c_str()).hashCode64()));
                    if (! t.npTitle.empty() || ! t.npArtist.empty())
                    {
                        juce::DynamicObject::Ptr m = new juce::DynamicObject();
                        m->setProperty ("title",  juce::String::fromUTF8 (t.npTitle.c_str()));
                        m->setProperty ("artist", juce::String::fromUTF8 (t.npArtist.c_str()));
                        m->setProperty ("album",  juce::String::fromUTF8 (t.npAlbum.c_str()));
                        m->setProperty ("art",    juce::String::fromUTF8 (t.npArt.c_str()));
                        o->setProperty ("meta", juce::var (m.get()));
                    }
                    arr.add (juce::var (o.get()));
                }
                juce::DynamicObject::Ptr b = new juce::DynamicObject();
                b->setProperty ("browser", juce::String (kv.first.c_str()));
                b->setProperty ("tabs", arr);
                b->setProperty ("current", kv.second.protocol >= BrowserState::newest);
                b->setProperty ("roles", kv.second.protocol >= 2);
                out.add (juce::var (b.get()));
            }
        }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("browsers", out);
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    server->Get ("/api/browser/icon", [this] (const httplib::Request& req, httplib::Response& res)
    {
        std::string uri;
        {
            std::lock_guard<std::mutex> lk (tabsMtx);
            if (const auto b = browsers.find (req.get_param_value ("browser")); b != browsers.end())
                for (auto& t : b->second.tabs) if (std::to_string (t.id) == req.get_param_value ("id")) uri = t.icon;
        }
        const auto comma = uri.find (";base64,");
        juce::MemoryOutputStream png;
        if (uri.rfind ("data:image/", 0) != 0 || comma == std::string::npos || ! juce::Base64::convertFromBase64 (png, uri.c_str() + comma + 8))
            { res.status = 404; return; }
        // The picture comes from a website. An SVG may hold a script, which must not run
        // here if somebody opens the link itself.
        res.set_header ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        res.set_header ("Cache-Control", "private, max-age=86400, immutable");
        const auto type = uri.substr (5, comma - 5);
        const bool plain = type.find_first_not_of ("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/+.-") == std::string::npos;
        res.set_content ((const char*) png.getData(), png.getDataSize(), plain ? type : "image/png");
    });

    // Queued rather than executed: only the extension can touch a tab, and it
    // picks these up on its next sync.
    server->Post ("/api/browser/tab-command", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("tabId"))
        {
            TabCommand c;
            c.tabId = (int) o->getProperty ("tabId");
            c.cmd   = o->getProperty ("cmd").toString().toStdString();
            c.value = (double) o->getProperty ("value");
            // Tab ids are only unique within a browser, so the caller must say
            // which one — otherwise a Chrome id could hit a Firefox tab.
            auto which = o->getProperty ("browser").toString().toStdString();
            if (which.empty()) which = "unknown";
            std::lock_guard<std::mutex> lk (tabsMtx);
            // Without an extension nobody would pick it up, until one comes much later.
            if (const auto b = browsers.find (which); b != browsers.end() && b->second.connected()) b->second.queue.push_back (c);
        }
        res.set_content ("{\"ok\":true}", "application/json");
    });

    // {browser, tabId, role}: "master", "slave", "none", or "" for the browser's own.
    server->Post ("/api/browser/tab-role", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("tabId"))
        {
            const int id = (int) o->getProperty ("tabId");
            const auto role = o->getProperty ("role").toString();
            std::lock_guard<std::mutex> lk (tabsMtx);
            if (auto it = browsers.find (o->getProperty ("browser").toString().toStdString()); it != browsers.end())
            {
                if (role.isEmpty()) it->second.roles.erase (id);
                else it->second.roles[id] = role == "master" ? Role::master : role == "slave" ? Role::slave : Role::none;
            }
        }
        res.set_content ("{\"ok\":true}", "application/json");
    });

    server->Get ("/api/browser/plugin", [this] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (pluginJson().toStdString(), "application/json");
    });
    // {browser}: lays out the files and opens what the user needs for the last step.
    server->Post ("/api/browser/plugin/install", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto fail = [&res] (int status, const char* why)
        {
            res.status = status;
            res.set_content (std::string ("{\"error\":\"") + why + "\"}", "application/json");
        };
        if (! httpguard::isLoopbackAddress (req.remote_addr)) return fail (403, "Install the plugin on the Mac itself.");
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const auto key = o != nullptr ? o->getProperty ("browser").toString().toStdString() : std::string();
        const auto& all = browsersetup::known();
        const auto b = std::find_if (all.begin(), all.end(), [&key] (auto& x) { return x.key == key; });
        if (b == all.end()) return fail (400, "Unknown browser.");

        const bool firefox = key == "firefox", open = std::getenv ("VSC_TEST_NO_AUDIO") == nullptr;
        const auto xpi = bundledExtensions().getChildFile ("firefox.xpi");
        if (firefox && xpi.existsAsFile())
        {
            if (open) browsersetup::openIn (b->bundleId, xpi.getFullPathName().toStdString());
        }
        else
        {
            if (! copyPlugin (config, firefox)) return fail (500, "The plugin files could not be copied.");
            const auto folder = pluginFolder (config, firefox).getFullPathName().toStdString();
            if (open) browsersetup::showInFinder (folder);
            if (open && ! firefox) browsersetup::openIn (b->bundleId, "chrome://extensions");
        }
        res.set_content (pluginJson().toStdString(), "application/json");
    });

    // What the player apps are currently playing. Separate from /api/app-mixer
    // because it is only meaningful for a handful of apps and costs Apple events.
    server->Get ("/api/now-playing", [this] (const httplib::Request&, httplib::Response& res)
    {
        juce::Array<juce::var> arr;
        for (auto& a : engine.getAppMixer().getApps())
        {
            if (! NowPlaying::supports (a.bundleId)) continue;
            auto t = NowPlaying::get (a.bundleId);
            if (! t.valid) continue;

            juce::DynamicObject::Ptr o = new juce::DynamicObject();
            o->setProperty ("id",       (juce::int64) a.id);
            o->setProperty ("title",    juce::String::fromUTF8 (t.title.c_str()));
            o->setProperty ("artist",   juce::String::fromUTF8 (t.artist.c_str()));
            o->setProperty ("album",    juce::String::fromUTF8 (t.album.c_str()));
            // Embedded covers are served from their own endpoint, keyed by track,
            // so the browser fetches each one once and caches it. Inlining a few
            // hundred KB into a poll response several times a second is not on.
            o->setProperty ("art", t.artBytes.empty()
                ? juce::String::fromUTF8 (t.artUrl.c_str())
                : "/api/now-playing/art?id=" + juce::String ((juce::int64) a.id)
                  + "&v=" + juce::String (juce::String (t.trackId.c_str()).hashCode()));
            o->setProperty ("kind",     juce::String::fromUTF8 (t.kind.c_str()));
            o->setProperty ("playing",  t.playing);
            // 0 means "this app does not expose it" — Spotify never does.
            o->setProperty ("sampleRate", t.sampleRate);
            o->setProperty ("bitRate",    t.bitRate);
            o->setProperty ("duration",   t.durationSec);
            o->setProperty ("position",   t.positionSec);
            arr.add (juce::var (o.get()));
        }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("apps", arr);
        res.set_content (juce::JSON::toString (juce::var (root.get())).toStdString(), "application/json");
    });

    server->Get ("/api/now-playing/art", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto id = (uint32_t) std::strtoul (req.get_param_value ("id").c_str(), nullptr, 10);
        for (auto& a : engine.getAppMixer().getApps())
        {
            if (a.id != id) continue;
            auto t = NowPlaying::get (a.bundleId);
            if (t.artBytes.empty()) break;
            // The URL carries the track, so the image at a given URL never changes.
            res.set_header ("Cache-Control", "public, max-age=86400, immutable");
            res.set_content (t.artBytes, t.artMime.c_str());
            return;
        }
        res.status = 404;
    });

    // --- App settings: remote access (localhost-only vs LAN) ---
    auto settingsJson = [this] (const httplib::Request& req)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("remote", remoteAccess.load());
        o->setProperty ("port", port);
        o->setProperty ("version", VSC_VERSION);
        const auto ip = lanIPv4();
        o->setProperty ("ip", ip);

        // Pairing links are shown on this Mac only. Opening one stores the token
        // in a cookie on the other device.
        const bool local = httpguard::isLoopbackAddress (req.remote_addr);
        o->setProperty ("local", local);
        juce::Array<juce::var> urls;
        if (local && remoteAccess)
        {
            const juce::String tail = ":" + juce::String (port) + "/?pair=" + juce::String (pairingToken);
            if (ip.isNotEmpty()) urls.add ("http://" + ip + tail);
            const auto name = juce::SystemStats::getComputerName().upToFirstOccurrenceOf (".local", false, true);
            if (name.isNotEmpty()) urls.add ("http://" + name.toLowerCase() + ".local" + tail);
        }
        o->setProperty ("urls", urls);
        if (config.getRecoveryNote().isNotEmpty()) o->setProperty ("notice", config.getRecoveryNote());
        o->setProperty ("autoProfiles", autoProfiles);

        // Cross-app ducking config, so the UI can render and edit it.
        o->setProperty ("ducking", duckingToVar (engine.getAppMixer().getDucking()));
        return juce::var (o);
    };

    // What the first-run guide checks off.
    server->Get ("/api/setup", [this] (const httplib::Request&, httplib::Response& res)
    {
        const auto loopback = coreaudio::loopbackDevice();
        const auto mic = permissions::microphone();
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("device", juce::String::fromUTF8 (coreaudio::name (loopback).c_str()));   // "" = no driver
        o->setProperty ("microphone", mic == permissions::State::granted ? "granted"
                                    : mic == permissions::State::denied  ? "denied" : "undecided");
        o->setProperty ("selected", loopback != kAudioObjectUnknown && coreaudio::defaultOutput() == loopback);
        o->setProperty ("status", engine.getStatusText());
        res.set_content (juce::JSON::toString (juce::var (o.get())).toStdString(), "application/json");
    });

    server->Get ("/api/settings", [this, settingsJson] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        res.set_content (juce::JSON::toString (settingsJson (req)).toStdString(), "application/json");
    });

    // {remote: bool} and/or {newToken: true} (unpairs every device).
    server->Post ("/api/settings/remote", [this, settingsJson] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const bool local = httpguard::isLoopbackAddress (req.remote_addr);
        if (o != nullptr && local && (bool) o->getProperty ("newToken")) newPairingToken();
        if (o != nullptr && o->hasProperty ("remote"))
        {
            const bool want = (bool) o->getProperty ("remote");
            if (want && ! local) { res.status = 403; return; }
            if (want != remoteAccess)
            {
                remoteAccess = want;
                updateSettings ([want] (juce::DynamicObject& st) { st.setProperty ("remote", want); });
                // Rebind on the message thread: this handler runs on a server thread
                // and cannot join itself. The reply goes out first.
                juce::MessageManager::callAsync ([this] { stopListening(); buildAndListen(); });
            }
        }
        res.set_content (juce::JSON::toString (settingsJson (req)).toStdString(), "application/json");
    });

    // ---- Scenes: snapshot of per-app gains + ducking, recalled in one tap -----
    // A scene = { name, gains: { bundleId: linearGain }, ducking: {...} }. Kept
    // separate from Presets (which are EQ + routing) on purpose.
    auto scenesList = [this]
    {
        auto arr = config.loadScenes();

        // Current mixer state, so we can flag the scene it matches (if any). A
        // gain within ~0.17 dB of unity counts as unity on both sides.
        std::map<std::string, float> curGains;
        for (auto& kv : engine.getAppMixer().getGainsByBundle())
            if (std::fabs (kv.second - 1.0f) > 0.02f) curGains[kv.first] = kv.second;
        auto curDuck = engine.getAppMixer().getDucking();
        auto same = [] (const std::vector<std::string>& a, const std::vector<std::string>& b)
                    { return std::set<std::string> (a.begin(), a.end()) == std::set<std::string> (b.begin(), b.end()); };

        juce::Array<juce::var> names;
        juce::String active;
        if (auto* a = arr.getArray())
            for (auto& sc : *a)
            {
                auto* o = sc.getDynamicObject();
                if (o == nullptr) continue;
                names.add (o->getProperty ("name"));
                if (active.isNotEmpty()) continue;

                std::map<std::string, float> sg;
                if (auto* g = o->getProperty ("gains").getDynamicObject())
                    for (auto& prop : g->getProperties())
                    {
                        const float v = (float) (double) prop.value;
                        if (std::fabs (v - 1.0f) > 0.02f) sg[prop.name.toString().toStdString()] = v;
                    }
                bool match = sg.size() == curGains.size();
                if (match)
                    for (auto& kv : sg)
                    {
                        auto it = curGains.find (kv.first);
                        if (it == curGains.end() || std::fabs (it->second - kv.second) > 0.02f) { match = false; break; }
                    }
                if (match)
                    if (auto* dj = o->getProperty ("ducking").getDynamicObject())
                    {
                        const auto ds = duckingFromVar (*dj);
                        if (ds.enabled != curDuck.enabled) match = false;
                        if (ds.enabled && (! same (ds.triggers, curDuck.triggers) || ! same (ds.exempt, curDuck.exempt)
                                           || std::fabs (ds.db - curDuck.db) > 0.6f)) match = false;
                    }
                if (match) active = o->getProperty ("name").toString();
            }

        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("scenes", names);
        root->setProperty ("active", active);
        return juce::var (root.get());
    };

    server->Get ("/api/scenes", [this, scenesList] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        res.set_content (juce::JSON::toString (scenesList()).toStdString(), "application/json");
    });

    server->Post ("/api/scenes/save", [this, scenesList] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const juce::String name = (o != nullptr) ? o->getProperty ("name").toString().trim() : juce::String();
        if (name.isEmpty()) { res.status = 400; res.set_content ("{\"error\":\"name\"}", "application/json"); return; }

        juce::DynamicObject::Ptr gains = new juce::DynamicObject();
        for (auto& kv : engine.getAppMixer().getGainsByBundle())
            if (std::fabs (kv.second - 1.0f) > 0.005f)   // only apps actually moved
                gains->setProperty (juce::Identifier (juce::String (kv.first.c_str())), kv.second);

        juce::DynamicObject::Ptr scene = new juce::DynamicObject();
        scene->setProperty ("name", name);
        scene->setProperty ("gains", juce::var (gains.get()));
        scene->setProperty ("ducking", duckingToVar (engine.getAppMixer().getDucking()));

        juce::Array<juce::var> out;
        auto existing = config.loadScenes();
        if (auto* a = existing.getArray())
            for (auto& sc : *a)
                if (auto* so = sc.getDynamicObject(); so != nullptr && so->getProperty ("name").toString() != name)
                    out.add (sc);
        out.add (juce::var (scene.get()));
        config.saveScenes (out);
        res.set_content (juce::JSON::toString (scenesList()).toStdString(), "application/json");
    });

    server->Post ("/api/scenes/load", [this, scenesList] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const juce::String name = (o != nullptr) ? o->getProperty ("name").toString() : juce::String();

        auto all = config.loadScenes();
        if (auto* a = all.getArray())
            for (auto& sc : *a)
            {
                auto* so = sc.getDynamicObject();
                if (so == nullptr || so->getProperty ("name").toString() != name) continue;

                std::vector<std::pair<std::string, float>> gains;
                if (auto* g = so->getProperty ("gains").getDynamicObject())
                    for (auto& prop : g->getProperties())
                        gains.emplace_back (prop.name.toString().toStdString(), (float) (double) prop.value);
                engine.getAppMixer().applyGainsByBundle (gains);

                if (auto* dj = so->getProperty ("ducking").getDynamicObject())
                {
                    auto ds = duckingFromVar (*dj);
                    engine.getAppMixer().setDucking (ds);
                    saveDucking (ds);   // scene's ducking becomes the live persisted config
                }
                break;
            }
        res.set_content (scenesList().getDynamicObject() ? juce::JSON::toString (scenesList()).toStdString() : "{}", "application/json");
    });

    server->Post ("/api/scenes/delete", [this, scenesList] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const juce::String name = (o != nullptr) ? o->getProperty ("name").toString() : juce::String();
        juce::Array<juce::var> out;
        auto existing = config.loadScenes();
        if (auto* a = existing.getArray())
            for (auto& sc : *a)
                if (auto* so = sc.getDynamicObject(); so != nullptr && so->getProperty ("name").toString() != name)
                    out.add (sc);
        config.saveScenes (out);
        res.set_content (juce::JSON::toString (scenesList()).toStdString(), "application/json");
    });

    server->Get ("/api/output-profile", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("device", engine.getCurrentOutputUid());
        o->setProperty ("preset", currentPresetLabel);
        o->setProperty ("autoProfiles", autoProfiles);
        o->setProperty ("listening", listeningToVar());
        const auto plan = engine.getOutputPlan();
        const auto u = setupFor (engine.getCurrentOutputUid());
        o->setProperty ("bus", busToVar (plan.signals ? Upmix::shape (u.layout, u.withSub) : Upmix::Shape()));      // empty: plain left and right
        o->setProperty ("upmix", plan.upmix);
        o->setProperty ("outs", outsToVar (wiredNow));
        res.set_content (juce::JSON::toString (juce::var (o.get())).toStdString(), "application/json");
    });

    // {mode}: use the headphones, two loudspeakers or more of them from now on.
    // {mode, device}: only say which output belongs to it.
    server->Post ("/api/listening", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        auto* b = parsed.getDynamicObject();
        const auto mode = b != nullptr ? b->getProperty ("mode").toString() : juce::String();
        int which = -1;
        for (int i = 0; i < numListening; ++i) if (mode == listeningNames[i]) which = i;
        if (which < 0) { res.status = 400; res.set_content ("{\"error\":\"expected {mode}\"}", "application/json"); return; }
        const auto err = b->hasProperty ("device")
            ? moveListening (which, b->getProperty ("device").toString(),
                             b->hasProperty ("channel") ? juce::jlimit (0, 1024, (int) b->getProperty ("channel")) : -1,
                             (bool) b->getProperty ("recall"))
            : switchListening (which);
        if (err.isNotEmpty()) res.status = 409;
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        if (err.isNotEmpty()) o->setProperty ("error", err);
        const auto device = engine.getCurrentOutputUid();
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        o->setProperty ("device", device);
        o->setProperty ("preset", currentPresetLabel);
        o->setProperty ("listening", listeningToVar());
        o->setProperty ("eq", soundToVar());
        res.set_content (juce::JSON::toString (juce::var (o.get())).toStdString(), "application/json");
    });

    // Measuring loudspeakers: see MeasureTool.h. It switches a microphone on and
    // hands out what it heard, so only on the Mac itself.
    auto onThisMac = [] (const httplib::Request& req, httplib::Response& res)
    {
        if (httpguard::isLoopbackAddress (req.remote_addr)) return true;
        res.status = 403;
        res.set_content ("{\"error\":\"Measure on the Mac itself.\"}", "application/json");
        return false;
    };
    auto measureJson = [this] (const juce::String& error = {})
    {
        const auto s = engine.getMeasure().getStatus();
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("state", s.state);       o->setProperty ("error", error.isNotEmpty() ? error : s.error);
        o->setProperty ("id", s.id);             o->setProperty ("progress", s.progress);
        o->setProperty ("inRate", s.inRate);     o->setProperty ("outRate", s.outRate);
        o->setProperty ("ratio", s.ratio);       o->setProperty ("f1", s.f1);
        o->setProperty ("f2", s.f2);             o->setProperty ("seconds", s.seconds);
        o->setProperty ("samples", s.samples);   o->setProperty ("levelDb", s.levelDb);
        o->setProperty ("thenAt", s.starts.size() > 1 ? s.starts[1] : 0.0);
        juce::Array<juce::var> starts;
        for (double t : s.starts) starts.add (t);
        o->setProperty ("starts", starts);
        return juce::JSON::toString (juce::var (o.get()), false, 12).toStdString();
    };
    server->Get ("/api/measure", [onThisMac, measureJson] (const httplib::Request& req, httplib::Response& res)
    {
        if (onThisMac (req, res)) res.set_content (measureJson(), "application/json");
    });
    // {mic, micChannel, channel (-1 = both), then (another channel, after it), levelDb, seconds, throughEq}
    // Instead of channel and then: channels, a list of them, or signals, a list of roles. Those
    // go through crossover, delays, wires and EQ, to check the whole.
    server->Post ("/api/measure/start", [this, onThisMac, measureJson] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        auto parsed = parseBody (req);
        auto* b = parsed.getDynamicObject();
        if (b == nullptr || ! b->hasProperty ("mic")) { res.status = 400; res.set_content ("{\"error\":\"expected {mic}\"}", "application/json"); return; }
        MeasureTool::Request r;
        auto number = [b] (const char* name, double none) { return b->hasProperty (name) ? (double) b->getProperty (name) : none; };
        r.mic = b->getProperty ("mic").toString();
        r.micChannel = (int) number ("micChannel", 0);
        r.channels = { (int) number ("channel", -1) };
        if (const int then = (int) number ("then", -1); then != -1) r.channels.push_back (then);
        const int most = engine.getNumOutputChannels();
        if (auto* list = b->getProperty ("channels").getArray()) { r.channels.clear(); for (auto& v : *list) r.channels.push_back ((int) v); }
        if (auto* list = b->getProperty ("signals").getArray())
        {
            const auto plan = engine.getOutputPlan();
            const auto shape = Upmix::shape (plan.layout, plan.sub);
            r.channels.clear();
            for (auto& v : *list)
            {
                const auto at = std::find (shape.role.begin(), shape.role.end(), roleFrom (v));
                r.channels.push_back (plan.signals && roleFrom (v) >= 0 && at != shape.role.end() ? (int) (at - shape.role.begin()) : 1000);
            }
            r.throughAll = true;
        }
        r.levelDb = (float) juce::jlimit (-80.0, (double) MeasureTool::maxLevelDb, number ("levelDb", r.levelDb));
        r.seconds = number ("seconds", r.seconds);
        r.throughEq = r.throughAll || (bool) b->getProperty ("throughEq");
        const auto err = engine.getMeasure().start (r, engine.getDeviceState().sampleRate, most);
        if (err.isNotEmpty()) res.status = 409;
        res.set_content (measureJson (err), "application/json");
    });
    server->Post ("/api/measure/cancel", [this, onThisMac, measureJson] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        engine.getMeasure().cancel();
        res.set_content (measureJson(), "application/json");
    });
    // The last recording: 32 bit float, little endian, one channel.
    server->Get ("/api/measure/recording", [this, onThisMac] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        const auto x = engine.getMeasure().getRecording();
        if (x.empty()) { res.status = 404; res.set_content ("{\"error\":\"no recording\"}", "application/json"); return; }
        res.set_content (reinterpret_cast<const char*> (x.data()), x.size() * sizeof (float), "application/octet-stream");
    });

    // Stored measurements, see MeasurementStore.h. What was measured is only looked
    // at here, so this works from paired devices, too.
    auto answer = [] (httplib::Response& res, int status, const juce::var& v)
    {
        res.status = status;
        res.set_content (juce::JSON::toString (v).toStdString(), "application/json");
    };
    auto problem = [answer] (httplib::Response& res, int status, const char* text)
    {
        auto* o = new juce::DynamicObject(); o->setProperty ("error", text);
        answer (res, status, juce::var (o));
    };
    auto named = [answer] (httplib::Response& res, const juce::String& name)     // it can differ from what was asked for
    {
        auto* o = new juce::DynamicObject(); o->setProperty ("name", name);
        answer (res, 200, juce::var (o));
    };
    auto asked = [] (const httplib::Request& req) { return MeasurementStore::cleanName (juce::String::fromUTF8 (req.get_param_value ("name").c_str())); };
    server->Get ("/api/measurements", [this, answer] (const httplib::Request&, httplib::Response& res)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("items", measurements.list());
        o->setProperty ("curves", measurements.curves());
        o->setProperty ("rooms", measurements.rooms());
        answer (res, 200, juce::var (o));
    });
    server->Get ("/api/measurements/file", [this, asked, problem] (const httplib::Request& req, httplib::Response& res)
    {
        juce::MemoryBlock data;
        const auto name = asked (req);
        if (name.isEmpty() || ! measurements.load (name, data)) return problem (res, 404, "This measurement is not there any more.");
        res.set_content (static_cast<const char*> (data.getData()), data.getSize(), "application/octet-stream");
    });
    // ?name=...&replace=1. Without replace, a name that exists is refused.
    server->Post ("/api/measurements/file", [this, asked, problem, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto name = asked (req);
        if (name.isEmpty()) return problem (res, 400, "The measurement needs a name.");
        if (! MeasurementStore::isValid (req.body.data(), req.body.size())) return problem (res, 400, "This is not a VSC measurement, or it is damaged.");
        if (measurements.exists (name) && ! req.has_param ("replace")) return problem (res, 409, "There is a measurement with this name already.");
        if (! measurements.save (name, req.body.data(), req.body.size())) return problem (res, 500, "The measurement could not be stored.");
        named (res, name);
    });
    server->Post ("/api/measurements/info", [this, problem, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto b = parseBody (req);
        const auto name = MeasurementStore::cleanName (b.getProperty ("name", {}).toString());
        if (b.getProperty ("info", {}).getDynamicObject() == nullptr) return problem (res, 400, "expected {name, info}");
        if (name.isEmpty() || ! measurements.setInfo (name, b.getProperty ("info", {}))) return problem (res, 404, "This measurement is not there any more.");
        named (res, name);
    });
    server->Post ("/api/measurements/rename", [this, problem, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto b = parseBody (req);
        const auto from = MeasurementStore::cleanName (b.getProperty ("name", {}).toString()), to = MeasurementStore::cleanName (b.getProperty ("to", {}).toString());
        if (to.isEmpty()) return problem (res, 400, "The measurement needs a name.");
        if (from.isEmpty() || ! measurements.exists (from)) return problem (res, 404, "This measurement is not there any more.");
        if (from != to && ! measurements.rename (from, to)) return problem (res, 409, "There is a measurement with this name already.");
        named (res, to);
    });
    server->Post ("/api/measurements/delete", [this, problem, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto name = MeasurementStore::cleanName (parseBody (req).getProperty ("name", {}).toString());
        if (name.isEmpty() || ! measurements.remove (name)) return problem (res, 404, "This measurement is not there any more.");
        named (res, name);
    });
    server->Post ("/api/measurements/show", [this, onThisMac, problem, named] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        const auto name = MeasurementStore::cleanName (parseBody (req).getProperty ("name", {}).toString());
        if (name.isEmpty() || ! measurements.exists (name)) return problem (res, 404, "This measurement is not there any more.");
        const auto file = measurements.file (name);
        if (std::getenv ("VSC_TEST_NO_AUDIO") == nullptr) juce::MessageManager::callAsync ([file] { file.revealToUser(); });
        named (res, name);
    });
    // {output, room}: the room and the places of loudspeakers and seat, for this output. Without a room it is forgotten.
    server->Post ("/api/measurements/room", [this, answer, problem] (const httplib::Request& req, httplib::Response& res)
    {
        const auto b = parseBody (req);
        const auto output = b.getProperty ("output", {}).toString();
        if (output.isEmpty()) return problem (res, 400, "expected {output, room}");
        if (! measurements.saveRoom (output, b.getProperty ("room", {}))) return problem (res, 500, "The room could not be stored.");
        answer (res, 200, measurements.rooms());
    });
    server->Post ("/api/measurements/curves", [this, answer, problem] (const httplib::Request& req, httplib::Response& res)
    {
        const auto v = parseBody (req).getProperty ("curves", {});
        if (! v.isArray()) return problem (res, 400, "expected {curves: [...]}");
        if (! measurements.saveCurves (v)) return problem (res, 500, "The curves could not be stored.");
        answer (res, 200, measurements.curves());
    });

    // Output monitor controls: mono / dim / mute. Transient (not persisted).
    auto monitorJson = [this]
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("mono", engine.getMonitorMono());
        o->setProperty ("dim",  engine.getMonitorDim());
        o->setProperty ("mute", engine.getMonitorMute());
        return juce::var (o);
    };
    server->Get ("/api/monitor", [this, monitorJson] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        res.set_content (juce::JSON::toString (monitorJson()).toStdString(), "application/json");
    });
    server->Post ("/api/monitor", [this, monitorJson] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject())
        {
            if (o->hasProperty ("mono")) engine.setMonitorMono ((bool) o->getProperty ("mono"));
            if (o->hasProperty ("dim"))  engine.setMonitorDim  ((bool) o->getProperty ("dim"));
            if (o->hasProperty ("mute")) engine.setMonitorMute ((bool) o->getProperty ("mute"));
        }
        res.set_content (juce::JSON::toString (monitorJson()).toStdString(), "application/json");
    });

    // The loudspeakers at the output that is open. POST any part of what GET returns,
    // {speaker: {role, level, phase, distance, cut}} for one of them, or {wires: {role: [channels]}};
    // null instead of the object: wired as it fits the output.
    server->Get ("/api/speakers", [this] (const httplib::Request&, httplib::Response& res)
    {
        res.set_content (juce::JSON::toString (speakersToVar()).toStdString(), "application/json");
    });
    server->Post ("/api/speakers", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto body = parseBody (req);
        const auto error = body.isObject() ? changeSpeakers (body) : juce::String ("expected an object");
        auto v = speakersToVar();
        if (error.isNotEmpty()) { res.status = 400; v.getDynamicObject()->setProperty ("error", error); }
        res.set_content (juce::JSON::toString (v).toStdString(), "application/json");
    });
    // {role}, for one of several subwoofers also {channel}: a short noise, to find out which one it is.
    server->Post ("/api/speakers/noise", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto body = parseBody (req);
        const int r = roleFrom (body.getProperty ("role", {})), channel = (int) numberOr (body, "channel", 0.0f, 0.0f, 1024.0f);
        auto refuse = [&res] (const char* text) { res.status = 409; res.set_content (std::string ("{\"error\":\"") + text + "\"}", "application/json"); };
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        const auto uid = engine.getCurrentOutputUid();
        const auto u = setupFor (uid);
        const auto shape = Upmix::shape (u.layout, u.withSub);
        const auto at = std::find (shape.role.begin(), shape.role.end(), r);
        if (! engine.getOutputPlan().signals || r < 0 || at == shape.role.end()) return refuse ("This loudspeaker is not in use.");
        if (wiredNow.to[(size_t) r].empty() || (channel > 0 && ! contains (wiredNow.to[(size_t) r], channel))) return refuse ("It is not connected to an output.");
        if (soloRole >= 0 && soloRole != r) { soloRole = -1; applyPlan (uid); }
        std::array<float, SpeakerNoise::kMax> gains {};
        for (size_t o = 0; o < wiredNow.outs.size(); ++o)
            if (channel == 0 || wiredNow.outs[o] == channel) gains[o] = std::fabs (patchNow.gain[(size_t) (at - shape.role.begin())][o]);
        engine.getNoise().play (gains, r == Upmix::sub);
        res.set_content ("{}", "application/json");
    });

    server->Get ("/api/feedback", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto& fg = engine.getFeedbackGuard();
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("enabled", fg.isEnabled());
        o->setProperty ("active", fg.isActive());
        o->setProperty ("frequency", fg.getFrequency());
        o->setProperty ("reductionDb", fg.getReductionDb());
        res.set_content (juce::JSON::toString (juce::var (o.get())).toStdString(), "application/json");
    });

    server->Post ("/api/feedback", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("enabled"))
        {
            const bool en = (bool) o->getProperty ("enabled");
            engine.getFeedbackGuard().setEnabled (en);
            updateSettings ([o] (juce::DynamicObject& st) { st.setProperty ("feedbackProtect", (bool) o->getProperty ("enabled")); });
        }
        auto& fg = engine.getFeedbackGuard();
        juce::DynamicObject::Ptr o2 = new juce::DynamicObject();
        o2->setProperty ("enabled", fg.isEnabled());
        o2->setProperty ("active", fg.isActive());
        res.set_content (juce::JSON::toString (juce::var (o2.get())).toStdString(), "application/json");
    });

    server->Post ("/api/settings/autoprofiles", [this, settingsJson] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("enabled"))
        {
            autoProfiles = (bool) o->getProperty ("enabled");
            updateSettings ([o] (juce::DynamicObject& st) { st.setProperty ("autoProfiles", (bool) o->getProperty ("enabled")); });
            if (autoProfiles) saveCurrentProfile();   // adopt current as this device's profile
        }
        res.set_content (juce::JSON::toString (settingsJson (req)).toStdString(), "application/json");
    });

    server->Post ("/api/settings/ducking", [this, settingsJson] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject())
        {
            auto ds = duckingFromVar (*o);
            engine.getAppMixer().setDucking (ds);
            saveDucking (ds);
        }
        res.set_content (juce::JSON::toString (settingsJson (req)).toStdString(), "application/json");
    });

    if (! server->bind_to_port (bindAddress(), port))
    {
        juce::Logger::writeToLog ("ControlServer: could not bind " + juce::String (bindAddress())
                                  + ":" + juce::String (port));
        server.reset();
        return false;
    }

    listenThread = std::thread ([this] { server->listen_after_bind(); });
    listening = true;
    juce::Logger::writeToLog ("ControlServer: listening on " + juce::String (bindAddress())
        + ":" + juce::String (port)
        + (remoteAccess ? " (LAN: http://" + lanIPv4() + ":" + juce::String (port) + ")" : " (localhost only)"));
    return true;
}

// Best LAN-facing IPv4 address of this host (for showing the LAN URL), or empty.
// Skips loopback (127.0.0.0/8 — this Mac can have several) and link-local
// (169.254/16), and prefers a private-range address over anything else.
juce::String ControlServer::lanIPv4()
{
    juce::String fallback;
    for (auto& ip : juce::IPAddress::getAllAddresses (false))   // false = IPv4 only
    {
        if (ip.isNull()) continue;
        const int a = ip.address[0], b = ip.address[1];
        if (a == 127) continue;                          // loopback 127.0.0.0/8
        if (a == 169 && b == 254) continue;              // link-local 169.254/16
        const bool priv = (a == 192 && b == 168) || (a == 10) || (a == 172 && b >= 16 && b <= 31);
        if (priv) return ip.toString();                  // real home/office LAN — prefer this
        if (fallback.isEmpty()) fallback = ip.toString();
    }
    return fallback;
}

void ControlServer::stopListening()
{
    // Requests that wait for the message thread give up while it waits for them.
    const messagethread::ScopedClosing closing;
    // httplib ignores stop() until its loop runs, and join() would then wait
    // forever. That happened when the app quit right after the server restarted.
    for (int ms = 0; listening && ! server->is_running() && ms < 2000; ++ms)
        juce::Thread::sleep (1);
    listening = false;
    if (server != nullptr)
        server->stop();
    if (listenThread.joinable())
        listenThread.join();
    server.reset();
}

void ControlServer::stop()
{
    stopListening();
    { std::lock_guard<std::mutex> lk (saveMtx); saveQuit = true; }
    saveCv.notify_all();
    if (saver.joinable()) saver.join();
    writeNow();                             // anything still pending
    engine.onOutputChanged = nullptr;
    engine.chooseOutputPlan = nullptr;
}
