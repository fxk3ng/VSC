// Headphones, two loudspeakers or more of them: what is in use and how it is set up.
#include "ControlServer.h"
#include "ControlJson.h"
#include "OutputPatch.h"
#include <httplib.h>
#include <set>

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
static const char* const layoutNames[] = { "3", "4", "5", "7", "5+2", "2", "5+4", "7+2", "7+4", "9+4", "9+6" };
static_assert (std::size (layoutNames) == Upmix::numLayouts);

static constexpr float kOffDb = kSpeakerOffDb, kMostDb = 6.0f;      // levels of a signal, as far as the faders go
static constexpr float kFarthest = 2700.0f;                  // cm. A loudspeaker with a processor inside can seem that far away
static constexpr int   kSubIndex = BassManager::kSub;        // of the signals

static bool isLeft (int role) { return role == Upmix::left || (role >= Upmix::sideL && (role - Upmix::sideL) % 2 == 0); }
static_assert (Upmix::sideR == Upmix::sideL + 1 && Upmix::wideL - Upmix::sideL == 10 && Upmix::wideR == Upmix::wideL + 1);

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

// The wires as set by hand. A signal without goes where the system has its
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
        const auto known = open.empty() ? std::vector<int>() : devicelist::speakerRoles (uid);
        for (int r : open) for (size_t c = 0; c < known.size(); ++c) if (known[c] == r) take (r, (int) c + 1);
        for (int r : open) for (int c = 1; c <= outputs; ++c) take (r, c);
    }
    else
    {
        w.shared = true;
        for (int r : open)
            if (r == Upmix::centre)   w.to[(size_t) r] = { first, second };
            else if (r != Upmix::sub) w.to[(size_t) r] = { isLeft (r) ? first : second };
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

int outputsOf (AudioEngine& e, const juce::String& uid)
{
    for (auto& d : e.listOutputs()) if (d.uid == uid) return d.outputChannels;
    return 0;
}

// Two loudspeakers without a subwoofer have no signals of their own: left and right are the first
// two channels of VSC, and the matrix of Routing leads them to the output.
ControlServer::Direct ControlServer::directFor (const juce::String& uid, int role)
{
    Direct d;
    const auto c = engine.getRouter().getConfig();
    const int pair = outputPairFor (uid), bus = pair > 0 ? 2 : juce::jmin (outputsOf (engine, uid), Router::kMaxOut);
    const size_t in = role == Upmix::right ? 1 : 0;
    for (int o = 0; o < bus; ++o)
        if (c.wire[in][(size_t) o])
        {
            d.channels.push_back (juce::jmax (1, pair) + o);
            d.gain[(size_t) o] = std::fabs (c.inGain[in] * c.outGain[(size_t) o] * c.master);
        }
    return d;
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

juce::String ControlServer::mixKey (const SpeakerSetup& u) const { return juce::String (source.isSaid() ? formats::name (source.format) : "") + ">" + layoutNames[u.layout]; }

// Two loudspeakers or headphones, each with a channel of the output: no signals in between.
bool ControlServer::isPlain (const SpeakerSetup& u, int mode, int outputs) const
{
    return mode == headphones || (mode == loudspeakers ? ! u.withSub || outputs < 3 : outputs < 2);
}

// The mix from the channels of the source to the loudspeakers: the usual one, and with what was set by hand.
ControlServer::Played ControlServer::playedFor (const SpeakerSetup& u, int mode, bool plain)
{
    Played p;
    p.channels.fill (-1);
    p.to = plain ? formats::bit (Upmix::left) | formats::bit (Upmix::right) : formats::rolesOf (Upmix::shape (u.layout, u.withSub));
    if (source.isSaid()) p.channels = source.channels;
    // Nothing said: a film in the usual order, 7.1 or as many channels as there are loudspeakers.
    else if (mode == multichannel && ! u.upmix && ! plain) p.channels = Upmix::shape (Upmix::has (u.layout, Upmix::topL) ? u.layout : (int) Upmix::seven, true).role;
    else { p.channels[0] = Upmix::left; p.channels[1] = Upmix::right; return p; }
    p.on = true;
    p.usual = p.mix = formats::mix (formats::rolesOf (p.channels), p.to, source.isSaid() && u.upmix && ! plain);
    if (const auto own = source.own.find (mixKey (u)); source.isSaid() && own != source.own.end())
        for (auto& [which, dB] : own->second)
            if ((p.to & formats::bit (which.second)) != 0) p.mix[(size_t) which.first][(size_t) which.second] = juce::Decibels::decibelsToGain (dB, kOffDb);
    return p;
}

OutputPatch::Plan ControlServer::planFor (const juce::String& uid)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    ++planChanges;
    OutputPatch::Plan p;
    p.first = outputPairFor (uid);
    wiredNow = {}; patchNow = {};
    const int mode = modeFor (uid), outputs = outputsOf (engine, uid);
    const auto u = setupFor (uid);
    const bool plain = uid.isEmpty() || isPlain (u, mode, outputs), said = source.isSaid();
    const auto played = playedFor (u, mode, plain);

    SourceMix::Config m;
    m.on = played.on;
    m.even = said && source.even;
    for (size_t i = 0; i < m.weight.size(); ++i) m.weight[i] = played.channels[i] >= 0 ? formats::weight (played.channels[i]) : 0.0f;
    auto rowOf = [&played] (size_t channel) { const int r = played.channels[channel]; return r >= 0 ? &played.mix[(size_t) r] : nullptr; };
    auto names = played.channels;                            // for the apps, where these have names
    if (plain)
    {
        // Left and right then go where the wires of the first two channels lead.
        auto wire = engine.getRouter().getConfig().wire;
        if (std::none_of (wire.begin(), wire.begin() + 2, [] (auto& row) { return std::find (row.begin(), row.end(), true) != row.end(); })) wire[0][0] = wire[1][1] = true;
        for (size_t i = 0; i < m.gain.size(); ++i)
            if (const auto* row = rowOf (i))
                for (size_t side : { 0u, 1u })
                {
                    if (played.channels[i] != Upmix::sub) m.heard[i][side] = (*row)[side];
                    for (size_t o = 0; o < m.gain[i].size(); ++o) if (wire[side][o]) m.gain[i][o] += (*row)[side];
                }
        m.counts[0] = m.counts[1] = 1.0f;
        m.plan = p;
        engine.setSourceMix (m, names);
        return p;
    }

    const auto w = wiredNow = wiredFor (u, uid, outputs);
    // What no channel of the source gets to, the upmix makes.
    formats::Roles given = 0;
    if (said) for (size_t i = 0; i < m.gain.size(); ++i) if (const auto* row = rowOf (i)) for (size_t r = 0; r < row->size(); ++r) if ((*row)[r] != 0.0f) given |= formats::bit ((int) r);
    p.signals = true;
    p.upmix = u.upmix && (! said || Upmix::makes (u.layout, given) != 0);
    p.layout = u.layout;
    p.sub = u.withSub;
    p.split = ! w.to[Upmix::sub].empty();
    p.count = (int) w.outs.size();
    std::copy (w.outs.begin(), w.outs.end(), p.channel.begin());
    if (! said && w.to[Upmix::backL].empty()) for (int& r : names) if (r == Upmix::backL || r == Upmix::backR) r = -1;     // or a film with six channels would play its surround there

    const auto shape = Upmix::shape (p.layout, p.sub);
    size_t unconnected = w.outs.size();
    std::array<unsigned, SignalPatch::kSignals> wires {};
    std::array<float, SignalPatch::kSignals> level {};
    BassManager::Settings b;
    b.lfe = juce::Decibels::decibelsToGain (10.0f);
    int centre = -1, solo = -1;
    const bool centreMade = p.upmix && (given & formats::bit (Upmix::centre)) == 0;
    for (int c = 0; c < shape.count; ++c)
    {
        const int r = shape.role[(size_t) c];
        if (r < 0) continue;
        const auto& to = w.to[(size_t) r];
        for (size_t o = 0; o < w.outs.size(); ++o) if (contains (to, w.outs[o])) wires[(size_t) c] |= 1u << o;
        const float gain = juce::Decibels::decibelsToGain (u.levelDb[(size_t) r], kOffDb);
        level[(size_t) c] = gain * (u.phase[(size_t) r] ? -1.0f : 1.0f);
        if (r == Upmix::centre) centre = c;
        if (r == soloRole) solo = c;
        const float own = u.cut[(size_t) r];
        b.cut[(size_t) c] = own >= 0.0f ? own : u.crossover;
        // What the upmix moves to the centre would otherwise change the bass by up to 3 dB: with
        // this, the subwoofer gets left and right as they were.
        b.weight[(size_t) c] = gain == 0.0f || to.empty() ? 0.0f : centreMade && r == Upmix::centre ? 1.41421356f : 1.0f;

        // The source to this signal, and how loud that is: on the outputs, with what others play there. With
        // the upmix in between it is counted in front of that. One that is not connected counts as if it was.
        // The LFE has no loudness of its own (BS.1770).
        const int n = (int) std::count_if (w.outs.begin(), w.outs.end(), [&to] (int x) { return contains (to, x); });
        const size_t alone = p.upmix ? (size_t) c : unconnected;
        if (! p.upmix && n == 0 && r != Upmix::sub && unconnected < m.counts.size()) m.counts[unconnected++] = formats::weight (r);
        for (size_t i = 0; i < m.gain.size(); ++i)
        {
            const auto* row = rowOf (i);
            const float g = m.gain[i][(size_t) c] = row != nullptr ? (*row)[(size_t) r] : 0.0f;
            if (g == 0.0f || r == Upmix::sub || played.channels[i] == Upmix::sub) continue;
            if (! p.upmix && n > 0) { for (size_t o = 0; o < w.outs.size(); ++o) if (contains (to, w.outs[o])) m.heard[i][o] += g / std::sqrt ((float) n); }
            else if (alone < m.counts.size()) m.heard[i][alone] += g;
        }
        if (p.upmix) m.counts[(size_t) c] = formats::weight (r);
    }
    if (p.upmix) m.grows = 3u;
    else for (size_t o = 0; o < w.outs.size(); ++o) m.counts[o] = w.first[o] >= 0 ? formats::weight (w.first[o]) : 1.0f;
    m.plan = p;
    engine.setSourceMix (m, names);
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
    s.given = given;
    // Delay and all-pass are for loudspeakers in other places. In the same one they would be a comb filter.
    // Alone, a signal is heard as its own loudspeaker would play it.
    auto share = [&w] (std::initializer_list<int> a, std::initializer_list<int> others)
    {
        for (int x : a) for (int y : others) for (int c : w.to[(size_t) x]) if (contains (w.to[(size_t) y], c)) return true;
        return false;
    };
    const std::initializer_list<int> front = { Upmix::left, Upmix::right, Upmix::centre }, sides = { Upmix::sideL, Upmix::sideR }, backs = { Upmix::backL, Upmix::backR },
        tops = { Upmix::topL, Upmix::topR, Upmix::topBackL, Upmix::topBackR, Upmix::topMidL, Upmix::topMidR };
    s.even = said ? source.even : u.even; s.before = said; s.hold = solo >= 0; s.lift = patch.lift;
    const auto& middle = w.to[Upmix::centre];
    s.centreInFront = middle.size() > 1 && std::all_of (middle.begin(), middle.end(), [&w] (int c) { return contains (w.to[Upmix::left], c) || contains (w.to[Upmix::right], c); });
    if (solo < 0) { s.dry = { share (sides, front), share (backs, front), share (tops, front) }; s.joined = { share (sides, backs), share (sides, tops) }; }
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
    auto w = outputs > 0 ? wiredFor (u, uid, outputs) : Wired();
    if (modeFor (uid) == loudspeakers && ! u.withSub) for (int r : { (int) Upmix::left, (int) Upmix::right }) w.to[(size_t) r] = directFor (uid, r).channels;
    const double rate = engine.getDeviceState().sampleRate;

    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("place", soundPlace());
    o->setProperty ("mode", listeningNames[modeFor (uid)]);
    o->setProperty ("upmix", u.upmix);
    o->setProperty ("layout", layoutNames[u.layout]);
    o->setProperty ("sub", u.withSub);
    o->setProperty ("centre", u.centre);
    o->setProperty ("surround", u.surround);
    const bool even = source.isSaid() ? source.even : u.even;
    o->setProperty ("even", even);
    if (even && (engine.getOutputPlan().upmix || source.isSaid())) o->setProperty ("evenDb", std::round (10.0 * (source.isSaid() ? engine.getSourceDb() : engine.getUpmix().getEvenDb())) / 10.0);      // what it adds right now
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
            for (int i = 0; i < Upmix::numLayouts; ++i) if (i != Upmix::two && l.toString() == layoutNames[i]) which = i;
            if (which < 0) return "Unknown layout.";
            u.layout = which;
        }
    }
    u.centre    = numberOr (body, "centre", u.centre, 0.0f, 1.0f);
    u.surround  = numberOr (body, "surround", u.surround, 0.0f, 2.0f);
    if (body.hasProperty ("even")) (source.isSaid() ? source.even : u.even) = (bool) body.getProperty ("even", false);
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
            u.even = (bool) p.value.getProperty ("even", false);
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
        o->setProperty ("even", u.even);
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

void ControlServer::loadListening (const juce::var& all)
{
    if (auto* l = all.getDynamicObject())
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

void ControlServer::addSpeakerRoutes()
{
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
        reply (res, o);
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
        if (which < 0) return refuse (res, 400, "expected {mode}");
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
        auto eq = soundToVar();
        eq.getDynamicObject()->setProperty ("place", soundPlace());
        o->setProperty ("eq", eq);
        reply (res, o);
    });

    // The loudspeakers at the output that is open. POST any part of what GET returns,
    // {speaker: {role, level, phase, distance, cut}} for one of them, or {wires: {role: [channels]}};
    // null instead of the object: wired as it fits the output.
    server->Get ("/api/speakers", [this] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, speakersToVar());
    });

    server->Post ("/api/speakers", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto body = parseBody (req);
        { const std::lock_guard<std::recursive_mutex> lk (stateMtx); if (isOutdated (body)) return reply (res, speakersToVar()); }
        const auto error = body.isObject() ? changeSpeakers (body) : juce::String ("expected an object");
        auto v = speakersToVar();
        if (error.isNotEmpty()) { res.status = 400; v.getDynamicObject()->setProperty ("error", error); }
        reply (res, v);
    });

    // {role}, for one of several subwoofers also {channel}: a short noise, to find out which one it is.
    server->Post ("/api/speakers/noise", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto body = parseBody (req);
        const int r = roleFrom (body.getProperty ("role", {})), channel = (int) numberOr (body, "channel", 0.0f, 0.0f, 1024.0f);
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        const auto uid = engine.getCurrentOutputUid();
        const auto u = setupFor (uid);
        const auto shape = Upmix::shape (u.layout, u.withSub);
        const auto at = std::find (shape.role.begin(), shape.role.end(), r);
        std::array<float, SpeakerNoise::kMax> gains {};
        if (! engine.getOutputPlan().signals && modeFor (uid) == loudspeakers && (r == Upmix::left || r == Upmix::right))
        {
            const auto d = directFor (uid, r);
            if (d.channels.empty()) return refuse (res, 409, "It is not connected to an output.");
            engine.getNoise().play (d.gain, false);
            return replyOk (res);
        }
        if (! engine.getOutputPlan().signals || r < 0 || at == shape.role.end()) return refuse (res, 409, "This loudspeaker is not in use.");
        if (wiredNow.to[(size_t) r].empty() || (channel > 0 && ! contains (wiredNow.to[(size_t) r], channel))) return refuse (res, 409, "It is not connected to an output.");
        if (soloRole >= 0 && soloRole != r) { soloRole = -1; applyPlan (uid); }
        for (size_t o = 0; o < wiredNow.outs.size(); ++o)
            if (channel == 0 || wiredNow.outs[o] == channel) gains[o] = std::fabs (patchNow.gain[(size_t) (at - shape.role.begin())][o]);
        engine.getNoise().play (gains, r == Upmix::sub);
        replyOk (res);
    });
}
