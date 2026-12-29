#include "ControlJson.h"
#include "HttpGuard.h"
#include <httplib.h>

juce::var parseBody (const httplib::Request& req)
{
    juce::var v;
    if (req.body.size() > httpguard::maxJson || ! httpguard::jsonDepthOk (req.body)
        || juce::JSON::parse (juce::String::fromUTF8 (req.body.c_str(), (int) req.body.size()), v).failed())
        throw BadRequest();
    return v;
}

void replyText (httplib::Response& res, const juce::String& json) { res.set_content (json.toStdString(), "application/json"); }
void reply (httplib::Response& res, const juce::var& v)               { replyText (res, juce::JSON::toString (v, true)); }
void reply (httplib::Response& res, juce::DynamicObject::Ptr o)       { reply (res, juce::var (o.get())); }
void replyOk (httplib::Response& res, bool ok)                        { replyText (res, ok ? "{\"ok\":true}" : "{\"ok\":false}"); }
void refuse (httplib::Response& res, int status, const juce::String& why)
{
    res.status = status;
    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("error", why);
    reply (res, o);
}

AppMixer::DuckSettings duckingFromVar (juce::DynamicObject& o)
{
    AppMixer::DuckSettings ds;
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

juce::var duckingToVar (const AppMixer::DuckSettings& d)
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

juce::var rackToVar (EqRack& rack, int numChannels)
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

//========================= Routing (mixer matrix) ============================
juce::var routerToVar (Router& r, int numIn, int numOut, int columns)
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
        for (int o = 0; o < columns; ++o) row.add (c.wire[(size_t) i][(size_t) o]);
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

void applyRouter (Router& r, const juce::var& parsed)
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
void applyRack (EqRack& rack, const juce::var& parsed)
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
void applySwitched (EqRack& rack, const juce::var& v)
{
    static const auto flat = juce::JSON::parse (R"({"global":[],"channels":[]})");
    const bool off = v.hasProperty ("on") && ! (bool) v.getProperty ("on", true);
    if (off) rack.setBypass (true);
    applyRack (rack, v.isObject() ? v : flat);
    rack.setBypass (off);
}

// Full persisted/preset state: { eq, routing, source, [audio] }. Accepts a legacy
// rack-only object. Audio format is saved only in the on-disk state (not presets).
// `room` only in the on-disk state: a preset must not bring along another room.
juce::String fullStateJson (AudioEngine& e, bool includeAudio, const juce::var& source, const juce::var& room)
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
    root->setProperty ("routingIn", routerToVar (e.getInput().getRouter(), Router::kMaxIn, InputEngine::kMaxOut, InputEngine::kMaxOut));

    root->setProperty ("source", source);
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
void applyFull (AudioEngine& e, const juce::var& parsed, bool withDevices)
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

juce::var outputsToVar (AudioEngine& engine)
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
    return juce::var (root.get());
}

juce::var inputsToVar (AudioEngine& engine)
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
    return juce::var (root.get());
}

int roleFrom (const juce::var& v)
{
    const auto name = v.toString();
    for (int r = 0; r < Upmix::numRoles; ++r) if (name == roleNames[r]) return r;
    return -1;
}
