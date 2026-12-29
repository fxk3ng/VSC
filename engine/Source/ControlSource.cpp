// What the apps play into VSC: its format, the order of its channels, and the mix from there to the
// loudspeakers or headphones in use.
#include "ControlServer.h"
#include "ControlJson.h"
#include <httplib.h>

static constexpr float kOffDb = -60.0f, kMostDb = 6.0f;      // of a crossing, as for the faders

static juce::var roleToVar (int r) { return r >= 0 ? juce::var (formats::names[r]) : juce::var(); }
static int sourceRoleFrom (const juce::var& v) { return v.isString() ? formats::roleNamed (v.toString().toStdString()) : -1; }
static bool isNumber (const juce::var& v) { return v.isInt() || v.isInt64() || v.isDouble(); }
static juce::var rounded (double dB) { return std::round (100.0 * dB) / 100.0; }

static juce::var levelsToVar (const std::map<std::pair<int, int>, float>& levels)
{
    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    for (auto& [which, dB] : levels)
        o->setProperty (juce::Identifier (juce::String (formats::names[which.first]) + ">" + formats::names[which.second]), dB <= kOffDb ? juce::var() : rounded (dB));
    return juce::var (o.get());
}

// "Ls>L": -3, null: off. False if there is something else in it.
static bool levelsFrom (const juce::var& v, std::map<std::pair<int, int>, float>& levels)
{
    auto* o = v.getDynamicObject();
    if (o == nullptr) return false;
    for (auto& p : o->getProperties())
    {
        const auto name = p.name.toString();
        const int from = sourceRoleFrom (name.upToFirstOccurrenceOf (">", false, false)), to = sourceRoleFrom (name.fromFirstOccurrenceOf (">", false, false));
        if (from < 0 || to < 0 || to >= Upmix::numRoles || ! (p.value.isVoid() || isNumber (p.value)) || ! std::isfinite ((double) p.value)) return false;
        levels[{ from, to }] = p.value.isVoid() ? kOffDb : juce::jlimit (kOffDb, kMostDb, (float) p.value);
    }
    return true;
}

static juce::var channelsToVar (const formats::Channels& c)
{
    juce::Array<juce::var> a;
    for (int r : c) a.add (roleToVar (r));
    return a;
}
static bool channelsFrom (const juce::var& v, formats::Channels& c)
{
    auto* a = v.getArray();
    if (a == nullptr || a->size() != formats::kChannels) return false;
    for (int i = 0; i < a->size(); ++i)
    {
        c[(size_t) i] = sourceRoleFrom ((*a)[i]);
        if (c[(size_t) i] < 0 && ! (*a)[i].isVoid()) return false;
    }
    return true;
}

juce::var ControlServer::sourceToVar (bool forPreset) const
{
    const auto mine = juce::String (source.isSaid() ? formats::name (source.format) : "") + ">";
    juce::DynamicObject::Ptr o = new juce::DynamicObject(), mixes = new juce::DynamicObject();
    o->setProperty ("format", source.isSaid() ? formats::name (source.format) : "auto");
    if (source.isSaid()) o->setProperty ("channels", channelsToVar (source.channels));
    o->setProperty ("even", source.even);
    for (auto& [key, levels] : source.own) if (! levels.empty() && (! forPreset || key.startsWith (mine))) mixes->setProperty (juce::Identifier (key), levelsToVar (levels));
    o->setProperty ("mixes", juce::var (mixes.get()));
    return juce::var (o.get());
}

void ControlServer::applySource (const juce::var& v)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    auto s = source;
    s.format = formats::find (v.getProperty ("format", {}).toString().toStdString());
    if (s.isSaid() && ! channelsFrom (v.getProperty ("channels", {}), s.channels)) s.channels = formats::channels (s.format, formats::smpte);
    s.even = (bool) v.getProperty ("even", s.even);
    if (s.isSaid())                                         // it had the usual mix, or one of its own
        for (auto it = s.own.begin(); it != s.own.end();) it = it->first.startsWith (juce::String (formats::name (s.format)) + ">") ? s.own.erase (it) : std::next (it);
    if (auto* mixes = v.getProperty ("mixes", {}).getDynamicObject())
        for (auto& p : mixes->getProperties()) if (Source::Levels l; levelsFrom (p.value, l) && ! l.empty()) s.own[p.name.toString()] = l;
    source = s;
}

juce::var ControlServer::sourceForPage()
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    const auto uid = engine.getCurrentOutputUid();
    const auto u = setupFor (uid);
    const int mode = modeFor (uid);
    const bool plain = uid.isEmpty() || isPlain (u, mode, outputsOf (engine, uid));
    const auto played = playedFor (u, mode, plain);
    const auto plan = engine.getOutputPlan();

    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("place", soundPlace());
    o->setProperty ("format", source.isSaid() ? formats::name (source.format) : "auto");
    const int order = source.isSaid() ? formats::orderOf (source.format, source.channels) : 0;
    o->setProperty ("order", order >= 0 ? formats::orderNames[order] : "own");
    juce::DynamicObject::Ptr orders = new juce::DynamicObject();
    if (source.isSaid())
        for (int k : formats::orders (source.format))
        {
            juce::Array<juce::var> list;
            for (int r : formats::channels (source.format, k)) if (r >= 0) list.add (roleToVar (r));
            orders->setProperty (formats::orderNames[k], list);
        }
    o->setProperty ("orders", juce::var (orders.get()));
    juce::Array<juce::var> all;
    for (int f = 0; f < formats::count(); ++f) all.add (formats::name (f));
    o->setProperty ("formats", all);
    o->setProperty ("channels", channelsToVar (played.channels));
    o->setProperty ("even", source.even);
    if (source.isSaid() && source.even) o->setProperty ("evenDb", rounded (engine.getSourceDb()));
    o->setProperty ("mixes", played.on);                    // else the wires of Routing count

    // The mix, channel by channel, over the loudspeakers in the order of the signals.
    juce::Array<juce::var> to, mix;
    const auto shape = Upmix::shape (plain ? (int) Upmix::two : u.layout, u.withSub && ! plain);
    const int columns = plain ? 2 : shape.count;
    for (int c = 0; c < columns; ++c) to.add (roleToVar (shape.role[(size_t) c]));
    for (int r : played.channels)
    {
        juce::Array<juce::var> row;
        for (int c = 0; c < columns; ++c)
        {
            const int t = shape.role[(size_t) c];
            const float g = played.on && r >= 0 && t >= 0 ? played.mix[(size_t) r][(size_t) t] : 0.0f;
            row.add (g > 0.0f ? rounded (juce::Decibels::gainToDecibels (g)) : juce::var());
        }
        mix.add (row);
    }
    o->setProperty ("to", to);
    o->setProperty ("mix", mix);
    const auto own = source.own.find (mixKey (u));
    o->setProperty ("own", levelsToVar (source.isSaid() && own != source.own.end() ? own->second : Source::Levels()));
    juce::Array<juce::var> made;
    if (plan.upmix)
    {
        formats::Roles given = 0;
        if (source.isSaid())
            for (int r : played.channels) if (r >= 0) for (int t = 0; t < Upmix::numRoles; ++t) if (played.mix[(size_t) r][(size_t) t] != 0.0f) given |= formats::bit (t);
        const auto makes = Upmix::makes (plan.layout, given);
        for (int r = 0; r < Upmix::numRoles; ++r) if ((makes >> r & 1u) != 0) made.add (roleToVar (r));
    }
    o->setProperty ("made", made);
    return juce::var (o.get());
}

juce::String ControlServer::changeSource (const juce::var& body)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    auto s = source;
    if (const auto f = body.getProperty ("format", {}); ! f.isVoid())
    {
        const int before = s.isSaid() ? juce::jmax (0, formats::orderOf (s.format, s.channels)) : (int) formats::smpte;
        s.format = formats::find (f.toString().toStdString());
        if (! s.isSaid() && f.toString() != "auto") return "Unknown format.";
        if (s.isSaid()) s.channels = formats::channels (s.format, before);
    }
    if (const auto name = body.getProperty ("order", {}); ! name.isVoid())
    {
        int which = -1;
        for (int k = 0; k < formats::numOrders; ++k) if (name.toString() == formats::orderNames[k]) which = k;
        if (which < 0 || ! s.isSaid()) return "Unknown order.";
        s.channels = formats::channels (s.format, which);
    }
    if (const auto c = body.getProperty ("channels", {}); ! c.isVoid() && (! s.isSaid() || ! channelsFrom (c, s.channels))) return "Unknown channels.";
    if (const auto one = body.getProperty ("channel", {}); one.isObject())
    {
        // Who had this role gets the one that was here, so nothing gets lost.
        const auto index = one.getProperty ("index", {}), role = one.getProperty ("role", {});
        const int i = isNumber (index) ? (int) index : -1, r = sourceRoleFrom (role);
        if (! s.isSaid() || i < 0 || i >= formats::kChannels || (r < 0 && ! role.isVoid())) return "Unknown channel.";
        const int was = s.channels[(size_t) i];
        if (r >= 0) for (int& other : s.channels) if (other == r) other = was;
        s.channels[(size_t) i] = r;
    }
    if (body.hasProperty ("even")) s.even = (bool) body.getProperty ("even", true);

    const auto uid = engine.getCurrentOutputUid();
    const auto u = setupFor (uid);
    if (body.hasProperty ("mix") || body.hasProperty ("level"))
    {
        std::swap (source, s);                              // the key and the usual mix are those of the new one
        const auto key = mixKey (u);
        const auto played = playedFor (u, modeFor (uid), uid.isEmpty() || isPlain (u, modeFor (uid), outputsOf (engine, uid)));
        std::swap (source, s);
        if (! s.isSaid()) return "Choose a format first.";
        auto& own = s.own[key];
        if (const auto all = body.getProperty ("mix", {}); body.hasProperty ("mix"))      // null: the usual one
        {
            Source::Levels l;
            if (! all.isVoid() && ! levelsFrom (all, l)) return "Unknown mix.";
            own = l;
        }
        if (const auto one = body.getProperty ("level", {}); one.isObject())
        {
            const int from = sourceRoleFrom (one.getProperty ("from", {})), to = roleFrom (one.getProperty ("to", {}));
            const auto dB = one.getProperty ("db", {});
            if (from >= 0 && to >= 0 && dB.toString() == "usual")           // or as it is, where it usually is not
            {
                if (played.usual[(size_t) from][(size_t) to] > 0.0f) own.erase ({ from, to }); else own[{ from, to }] = 0.0f;
            }
            else
            {
            if (from < 0 || to < 0 || ! (dB.isVoid() || isNumber (dB)) || ! std::isfinite ((double) dB)) return "Unknown crossing.";
            const float want = dB.isVoid() ? kOffDb : juce::jlimit (kOffDb, kMostDb, (float) dB), usual = juce::Decibels::gainToDecibels (played.usual[(size_t) from][(size_t) to], kOffDb);
            if (std::fabs (want - usual) < 0.02f) own.erase ({ from, to }); else own[{ from, to }] = want;
            }
        }
        if (own.empty()) s.own.erase (key);
    }
    source = s;
    applyPlan (uid);
    persistState();
    return {};
}

void ControlServer::addSourceRoutes()
{
    server->Get ("/api/source", [this] (const httplib::Request&, httplib::Response& res) { reply (res, sourceForPage()); });

    // Any of {format: "5.1.4" | "auto"}, {order: "smpte" | "film" | "dts" | "wav"}, {channel: {index, role}},
    // {channels: [16 roles or null]}, {even}, {level: {from, to, db | null | "usual"}}: one crossing of the mix, and
    // {mix: {"Ls>L": -6} | null}: all that differs from the usual one.
    server->Post ("/api/source", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto body = parseBody (req);
        { const std::lock_guard<std::recursive_mutex> lk (stateMtx); if (isOutdated (body)) return reply (res, sourceForPage()); }
        const auto error = body.isObject() ? changeSource (body) : juce::String ("expected an object");
        auto v = sourceForPage();
        if (error.isNotEmpty()) { res.status = 400; v.getDynamicObject()->setProperty ("error", error); }
        reply (res, v);
    });
}
