// Faders of VSC moved by a MIDI device: which control belongs to which fader, and moving them.
//
// It happens here and not in the page, so it also works with the window closed. A fader has a name:
//   app:<bundle ID>            the volume of an app
//   tab:<browser>:<website>    of its tabs
//   out:master, out:in:<n>, out:out:<n>        Routing. mic:…  the same for the microphone
//   speaker:<role>             the level of a loudspeaker
//   setup:centre, setup:surround, setup:crossover
//   eq:<out|room|in>:<channel, -1: all>:<n>    the gain of a band
#include "ControlServer.h"
#include "ControlJson.h"
#include "TabLevels.h"
#include <httplib.h>

namespace
{
    juce::String firstOf (const juce::String& s) { return s.upToFirstOccurrenceOf (":", false, false); }
    juce::String restOf (const juce::String& s) { return s.fromFirstOccurrenceOf (":", false, false); }
    bool isNumber (const juce::String& s) { return s.isNotEmpty() && s.length() < 5 && s.containsOnly ("0123456789"); }

    bool isFader (const juce::String& f)
    {
        const auto kind = firstOf (f), rest = restOf (f);
        if (f.length() > 300 || rest.isEmpty()) return false;
        if (kind == "app") return true;
        if (kind == "tab") return firstOf (rest).isNotEmpty() && restOf (rest).isNotEmpty();
        if (kind == "out" || kind == "mic") return rest == "master" || ((firstOf (rest) == "in" || firstOf (rest) == "out") && isNumber (restOf (rest)));
        if (kind == "speaker") return roleFrom (rest) >= 0;
        if (kind == "setup") return rest == "centre" || rest == "surround" || rest == "crossover";
        const auto where = firstOf (rest), section = firstOf (restOf (rest));
        return kind == "eq" && (where == "out" || where == "room" || where == "in") && (section == "-1" || isNumber (section)) && isNumber (restOf (restOf (rest)));
    }

    float* faderIn (Router::Config& c, const juce::String& which, int outputs)
    {
        if (which == "master") return &c.master;
        const int n = restOf (which).getIntValue();
        if (firstOf (which) == "in") return n < Router::kMaxIn ? &c.inGain[(size_t) n] : nullptr;
        return n < std::min (outputs, (int) Router::kMaxLast) ? &c.outGain[(size_t) n] : nullptr;
    }

    std::vector<MultiBandEq::BandSetting> bandsIn (EqRack& r, int section) { return section < 0 ? r.getGlobal() : r.getChannel (section); }
    MultiBandEq::BandSetting* bandIn (std::vector<MultiBandEq::BandSetting>& bands, const juce::String& place)
    {
        const auto n = (size_t) restOf (restOf (place)).getIntValue();
        return n < bands.size() && (int) bands[n].type <= (int) vsc::FilterType::HighShelf ? &bands[n] : nullptr;        // the others have no gain
    }

    // Of a web address, as the page of VSC takes it.
    juce::String siteOf (const std::string& url)
    {
        auto s = juce::String::fromUTF8 (url.c_str()).fromFirstOccurrenceOf ("://", false, false);
        s = s.substring (0, s.indexOfAnyOf ("/?#") < 0 ? s.length() : s.indexOfAnyOf ("/?#"));
        return s.fromLastOccurrenceOf ("@", false, false).upToFirstOccurrenceOf (":", false, false).toLowerCase();
    }

    // Changed by hand: it keeps the name of what was changed, as in library.ts.
    juce::String changedLabel (const juce::String& label)
    {
        static const auto tail = juce::String::fromUTF8 (" \xc2\xb7 changed");
        if (label.isEmpty() || label == "No correction" || label == "No room correction") return {};
        return label.endsWith (tail) ? label : label + tail;
    }

    const char* const kindNames[] = { "cc", "cc14", "bend" };
    const char* const turnNames[] = { "", "signs", "offset" };

    constexpr double kLowestCut = 40.0, kHighestCut = 200.0;      // the crossover, as far as its slider goes
    constexpr double kNobodyAfter = 5.0;                          // s. A page that assigns says so every two
}

//------------------------------------------------------------------------------
// Where a fader stands, and how far up it goes. Nothing if it is not there now: the app does not
// run, the output has fewer channels.
std::optional<ControlServer::Fader> ControlServer::readFader (const juce::String& f)
{
    using namespace midi;
    const auto kind = firstOf (f), rest = restOf (f);
    if (kind == "app")
    {
        for (auto& a : engine.getAppMixer().getApps())
            if (rest == juce::String::fromUTF8 ((a.bundleId.empty() ? a.name : a.bundleId).c_str())) return Fader { travel::ofGain (a.gain) };
        return {};
    }
    if (kind == "tab")
    {
        const std::lock_guard<std::mutex> lk (tabsMtx);
        if (const auto b = browsers.find (firstOf (rest).toStdString()); b != browsers.end() && b->second.connected())
            for (auto& t : b->second.tabs) if (siteOf (t.url) == restOf (rest)) return Fader { std::min (travel::unity, travel::ofGain (t.volume)), travel::unity };      // a browser cannot amplify
        return {};
    }
    if (kind == "out" || kind == "mic")
    {
        auto c = (kind == "out" ? engine.getRouter() : engine.getInput().getRouter()).getConfig();
        if (const auto* g = faderIn (c, rest, kind == "out" ? engine.getNumOutputChannels() : (int) InputEngine::kMaxOut)) return Fader { travel::ofGain (*g) };
        return {};
    }
    if (kind == "eq")
    {
        auto bands = bandsIn (rackOf (firstOf (rest)), firstOf (restOf (rest)).getIntValue());
        if (const auto* b = bandIn (bands, rest)) return Fader { (b->gainDb + 24.0) / 48.0 };
        return {};
    }

    // The loudspeakers. Without signals of their own there is nothing to level.
    const auto uid = engine.getCurrentOutputUid();
    if (uid.isEmpty() || ! engine.getOutputPlan().signals) return {};
    const auto u = setupFor (uid);
    if (kind == "speaker")
    {
        const auto shape = Upmix::shape (u.layout, u.withSub);
        const int role = roleFrom (rest);
        if (std::find (shape.role.begin(), shape.role.end(), role) == shape.role.end()) return {};
        const float db = u.levelDb[(size_t) role];
        return Fader { db <= kSpeakerOffDb ? 0.0 : travel::ofGain (std::pow (10.0, db / 20.0)) };
    }
    if (rest == "crossover") return Fader { (juce::jlimit (kLowestCut, kHighestCut, (double) u.crossover) - kLowestCut) / (kHighestCut - kLowestCut) };
    if (modeFor (uid) != multichannel || ! u.upmix) return {};
    return Fader { rest == "centre" ? (double) u.centre : u.surround / 2.0 };
}

EqRack& ControlServer::rackOf (const juce::String& where) { return where == "in" ? engine.getInput().getEq() : where == "room" ? engine.getRoomEq() : engine.getEq(); }

// What a hand on the screen would do, too: rounded as there, with a mark for the other pages, which
// also makes it a step for Undo.
void ControlServer::moveFader (const juce::String& f, double p)
{
    using namespace midi;
    const auto kind = firstOf (f), rest = restOf (f);
    auto tell = [this] (const char* name, const juce::var& v) { auto* o = new juce::DynamicObject(); o->setProperty (name, v); const juce::var body (o); ++counted.routing; changeSpeakers (body); };
    if (kind == "app")
    {
        for (auto& a : engine.getAppMixer().getApps())
            if (rest == juce::String::fromUTF8 ((a.bundleId.empty() ? a.name : a.bundleId).c_str())) engine.getAppMixer().setGain (a.id, (float) travel::toGain (snapped (p, travel::unity)));
    }
    else if (kind == "tab")
    {
        const std::lock_guard<std::mutex> lk (tabsMtx);
        const auto b = browsers.find (firstOf (rest).toStdString());
        if (b == browsers.end() || ! b->second.connected()) return;
        for (auto& t : b->second.tabs)
        {
            if (siteOf (t.url) != restOf (rest)) continue;
            t.volume = std::min (1.0, travel::toGain (snapped (p, travel::unity)));      // the browser confirms it with its next list
            auto& queue = b->second.queue;
            queue.erase (std::remove_if (queue.begin(), queue.end(), [&t] (auto& c) { return c.tabId == t.id && c.cmd == "volume"; }), queue.end());
            queue.push_back ({ t.id, "volume", t.volume });
        }
        return;
    }
    else if (kind == "out" || kind == "mic")
    {
        const bool out = kind == "out";
        auto& router = out ? engine.getRouter() : engine.getInput().getRouter();
        auto c = router.getConfig();
        auto* g = faderIn (c, rest, out ? engine.getNumOutputChannels() : (int) InputEngine::kMaxOut);
        if (g == nullptr) return;
        *g = (float) travel::toGain (snapped (p, travel::unity));
        ++(out ? counted.routing : counted.routingIn);
        router.setConfig (c);
    }
    else if (kind == "eq")
    {
        const auto where = firstOf (rest);
        const int section = firstOf (restOf (rest)).getIntValue();
        auto& rack = rackOf (where);
        auto bands = bandsIn (rack, section);
        auto* b = bandIn (bands, rest);
        if (b == nullptr) return;
        b->gainDb = (float) (std::round ((snapped (p, 0.5) * 48.0 - 24.0) * 10.0) / 10.0);
        ++(where == "in" ? counted.mic : counted.sound);
        if (section < 0) rack.setGlobal (bands); else rack.setChannel (section, bands);
        if (where == "out") currentPresetLabel = changedLabel (currentPresetLabel);
        if (where == "room") roomLabel = changedLabel (roomLabel);
    }
    else if (kind == "speaker")
    {
        const double db = std::round (200.0 * std::log10 (std::max (1e-6, travel::toGain (snapped (p, travel::unity))))) / 10.0;
        auto* s = new juce::DynamicObject();
        s->setProperty ("role", rest);
        s->setProperty ("level", std::max ((double) kSpeakerOffDb, db));
        return tell ("speaker", juce::var (s));
    }
    else if (rest == "crossover") return tell ("crossover", kLowestCut + std::round (p * (kHighestCut - kLowestCut)));
    else return tell (rest == "centre" ? "centre" : "surround", rest == "centre" ? std::round (p * 100.0) / 100.0 : std::round (snapped (p, 0.5) * 200.0) / 100.0);
    persistState();
}

//------------------------------------------------------------------------------
void ControlServer::startMidi()
{
    if (const auto m = config.loadSettings().getProperty ("midi", {}); m.isObject())
    {
        midiJumps = ! (bool) m.getProperty ("pickup", true);
        linksFromVar (m.getProperty ("links", {}));
    }
    midiDevices.onMessages = [this] (const std::vector<MidiDevices::Message>& all) { takeMidi (all); };
    midiDevices.onDevices = [this] { const std::lock_guard<std::recursive_mutex> lk (stateMtx); findMidiDevices(); };
    midiDevices.start();
    midiDevices.want (! midiLinks.empty());
}

// Every second. The devices are closed when no page assigns any more and nothing is assigned.
void ControlServer::restMidi()
{
    const std::unique_lock<std::recursive_mutex> lk (stateMtx, std::try_to_lock);
    if (! lk.owns_lock() || meterClock() < midiWantedUntil) return;
    learning = {};
    midiDevices.want (! midiLinks.empty());
}

// The same device: by its number and name, then by one of them. The number is one for good on a Mac,
// on Linux it depends on what else is plugged in.
void ControlServer::findMidiDevices()
{
    const auto open = midiDevices.list();
    for (auto& l : midiLinks)
    {
        auto find = [&] (bool byId, bool byName) { for (auto& d : open) if ((! byId || d.id == l.device.id) && (! byName || d.name == l.device.name)) return d.id; return std::string(); };
        l.openId = find (true, true);
       #if JUCE_MAC
        if (l.openId.empty()) l.openId = find (true, false);
       #endif
        if (l.openId.empty()) l.openId = find (false, true);
    }
}

void ControlServer::takeMidi (const std::vector<MidiDevices::Message>& all)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    const double now = meterClock();
    std::vector<std::string> from;
    for (auto& m : all) from.push_back (midiDevices.deviceOf (m.device).id);

    // Until the control for a fader is found, nothing else moves: the one that is looked for may
    // still belong to another fader.
    size_t next = 0;
    for (; next < all.size() && learning.isNotEmpty(); ++next)
    {
        const auto& m = all[next];
        for (auto& l : midiLinks)
            if (l.openId == from[next]) if (const auto move = l.reader.take (l.control, m.status, m.a, m.b); move && ! move->turned) l.pickup.see (move->value);
        const auto found = learner.take (m.device, m.status, m.a, m.b, now);
        if (! found) continue;

        MidiLink l;
        l.target = learning; l.label = learningLabel; l.device = midiDevices.deviceOf (found->device); l.openId = from[next]; l.control = found->control;
        if (const auto move = l.reader.take (l.control, m.status, m.a, m.b); move && ! move->turned) l.pickup.see (move->value);
        midiLinks.erase (std::remove_if (midiLinks.begin(), midiLinks.end(), [&l] (auto& o) { return o.target == l.target || (o.openId == l.openId && o.control.same (l.control)); }), midiLinks.end());
        midiLinks.push_back (l);
        learning = {};
        movedFader = l.target; movedAt = now;
        saveMidi();
    }

    for (auto& l : midiLinks)
    {
        std::optional<Fader> fader;
        double to = -1.0;
        for (size_t i = next; i < all.size(); ++i)
        {
            if (l.openId != from[i]) continue;
            const auto move = l.reader.take (l.control, all[i].status, all[i].a, all[i].b);
            if (! move) continue;
            if (! fader) fader = readFader (l.target);
            movedFader = l.target; movedAt = now;
            if (! fader) { if (! move->turned) l.pickup.see (move->value); continue; }
            // A browser needs a moment. Until then its list says how it was before.
            if (now - l.movedAt < 1.5 && l.target.startsWith ("tab:")) fader->at = l.pickup.mineNow();
            if (move->turned) to = l.pickup.turned (move->value, fader->at, fader->most);
            else if (const double at = std::min (move->value, fader->most); l.pickup.moved (at, fader->at, midiJumps)) to = at;
        }
        if (to < 0.0) continue;
        moveFader (l.target, to);
        if (const auto is = readFader (l.target)) l.pickup.put (is->at);
        l.movedAt = now;
    }
}

//------------------------------------------------------------------------------
juce::var ControlServer::linkToVar (const MidiLink& l)
{
    juce::DynamicObject::Ptr o = new juce::DynamicObject();
    o->setProperty ("target", l.target);
    o->setProperty ("label", l.label);
    o->setProperty ("device", juce::String::fromUTF8 (l.device.name.c_str()));
    o->setProperty ("deviceId", juce::String::fromUTF8 (l.device.id.c_str()));
    o->setProperty ("channel", l.control.channel);
    o->setProperty ("number", l.control.number);
    o->setProperty ("kind", kindNames[(int) l.control.kind]);
    if (l.control.turns != midi::Control::Turns::no) o->setProperty ("turns", turnNames[(int) l.control.turns]);
    return juce::var (o.get());
}

// What does not fit is left out. One fader, one control.
void ControlServer::linksFromVar (const juce::var& all)
{
    std::vector<MidiLink> links;
    if (auto* list = all.getArray())
        for (auto& v : *list)
        {
            MidiLink l;
            l.target = v.getProperty ("target", {}).toString();
            l.label = v.getProperty ("label", {}).toString().substring (0, 80);
            l.device = { v.getProperty ("deviceId", {}).toString().toStdString(), v.getProperty ("device", {}).toString().toStdString() };
            l.control.channel = (int) v.getProperty ("channel", 0);
            l.control.number = (int) v.getProperty ("number", 0);
            const auto kind = v.getProperty ("kind", {}).toString(), turns = v.getProperty ("turns", {}).toString();
            for (int i = 0; i < 3; ++i) { if (kind == kindNames[i]) l.control.kind = (midi::Control::Kind) i; if (turns == turnNames[i]) l.control.turns = (midi::Control::Turns) i; }
            const bool fits = isFader (l.target) && l.control.channel >= 1 && l.control.channel <= 16 && l.control.number >= 0
                                && l.control.number < (l.control.kind == midi::Control::Kind::cc14 ? 32 : 128);
            if (! fits || links.size() >= 512) continue;
            links.erase (std::remove_if (links.begin(), links.end(), [&l] (auto& o)
                { return o.target == l.target || (o.device.id == l.device.id && o.device.name == l.device.name && o.control.same (l.control)); }), links.end());
            // Where it stands is still known, if it was there before.
            for (auto& was : midiLinks) if (was.target == l.target && was.device.id == l.device.id && was.control.same (l.control)) { l.reader = was.reader; l.pickup = was.pickup; }
            links.push_back (l);
        }
    midiLinks = std::move (links);
    findMidiDevices();
}

void ControlServer::saveMidi()
{
    juce::DynamicObject::Ptr m = new juce::DynamicObject();
    juce::Array<juce::var> links;
    for (auto& l : midiLinks) links.add (linkToVar (l));
    m->setProperty ("pickup", ! midiJumps);
    m->setProperty ("links", links);
    updateSettings ([&m] (juce::DynamicObject& o) { o.setProperty ("midi", juce::var (m.get())); });
}

juce::var ControlServer::midiToVar()
{
    const double now = meterClock();
    juce::DynamicObject::Ptr root = new juce::DynamicObject();
    juce::Array<juce::var> devices, links;
    for (auto& d : midiDevices.list()) devices.add (juce::String::fromUTF8 (d.name.c_str()));
    for (auto& l : midiLinks)
    {
        auto v = linkToVar (l);
        auto* o = v.getDynamicObject();
        o->setProperty ("control", juce::String (l.control.name()));
        o->setProperty ("connected", ! l.openId.empty());
        // Where the control stands, as long as the fader does not follow it.
        if (const auto f = l.openId.empty() || midiJumps ? std::nullopt : readFader (l.target); f && l.pickup.isWaiting (f->at, f->most))
            o->setProperty ("at", std::round (std::min (l.pickup.where(), f->most) * 1000.0) / 1000.0);
        links.add (v);
    }
    const auto hint = learning.isEmpty() ? midi::Learner::Hint::none : learner.hint (now);
    root->setProperty ("devices", devices);
    root->setProperty ("links", links);
    root->setProperty ("pickup", ! midiJumps);
    root->setProperty ("learn", learning);
    root->setProperty ("hint", hint == midi::Learner::Hint::button ? "button" : hint == midi::Learner::Hint::turnBack ? "turn" : "");
    root->setProperty ("moved", now - movedAt < 1.0 ? movedFader : juce::String());
    return juce::var (root.get());
}

void ControlServer::addMidiRoutes()
{
    server->Get ("/api/midi", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        reply (res, midiToVar());
    });

    // {open: true}: a page shows the devices or assigns. It says so again every two seconds.
    // {learn: fader, label}: the control that is moved next is for this one. "": none.
    // {remove: fader}, {links: […]}: all of them as they were, for Undo. {pickup: bool}
    server->Post ("/api/midi", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        const auto body = parseBody (req);
        if (const auto t = body.getProperty ("learn", {}); t.isString())
        {
            if (t.toString().isNotEmpty() && ! isFader (t.toString())) return refuse (res, 400, "Unknown fader.");
            learning = t.toString();
            learningLabel = body.getProperty ("label", {}).toString().substring (0, 80);
            learner.clear();
        }
        if ((bool) body.getProperty ("open", false) || learning.isNotEmpty())
        {
            midiWantedUntil = meterClock() + kNobodyAfter;
            midiDevices.want (true);
        }
        if (const auto t = body.getProperty ("remove", {}); t.isString())
        {
            midiLinks.erase (std::remove_if (midiLinks.begin(), midiLinks.end(), [&t] (auto& l) { return l.target == t.toString(); }), midiLinks.end());
            saveMidi();
        }
        if (body.getProperty ("links", {}).isArray())
        {
            linksFromVar (body.getProperty ("links", {}));
            saveMidi();
            if (! midiLinks.empty()) midiDevices.want (true);
        }
        if (body.hasProperty ("pickup")) { midiJumps = ! (bool) body.getProperty ("pickup", true); saveMidi(); }
        reply (res, midiToVar());
    });
}
