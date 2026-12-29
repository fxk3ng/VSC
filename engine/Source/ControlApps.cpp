// Apps and browser tabs: volumes, who turns down whom, scenes.
#include "TabLevels.h"
#include "ControlServer.h"
#include "ControlJson.h"
#include "BrowserSetup.h"
#include "HttpGuard.h"
#include "MediaControl.h"
#include "NowPlaying.h"
#include "Platform.h"
#include <httplib.h>
#include <set>

// Browser as named by the extension -> start of the bundle ID it has in the app mixer.
static std::string browserBundle (const std::string& name)
{
    for (auto& b : browsersetup::known()) if (b.key == name) return b.inMixer;
    return {};
}

//------------------------------------------------------------------------------
// The browser plugin. It is copied out of the app into a folder that stays the same,
// because Chrome loads it from there at every start.
static juce::File bundledExtensions() { return platform::resource ("extensions"); }
static juce::File pluginFolder (const ConfigStore& c, bool firefox)
{
    return c.getFolder().getChildFile ("Browser plugin").getChildFile (firefox ? "VSC Tab Control for Firefox" : "VSC Tab Control");
}
static bool copyPlugin (const ConfigStore& c, bool firefox)
{
    const auto from = bundledExtensions().getChildFile (firefox ? "firefox" : "chrome");
    return from.isDirectory() && from.copyDirectoryTo (pluginFolder (c, firefox));
}

juce::var ControlServer::pluginToVar()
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
    return juce::var (root.get());
}

// A plugin that was installed from here gets the files of this version.
void ControlServer::updateBrowserPlugin()
{
    for (bool firefox : { false, true })
        if (pluginFolder (config, firefox).isDirectory()) copyPlugin (config, firefox);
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
        if (v < 0 || ! std::isfinite (v)) s << "null"; else s << juce::String (v, 5);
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

void ControlServer::addAppRoutes()
{
    // --- Per-application mixer ---
    server->Get ("/api/app-mixer", [this] (const httplib::Request&, httplib::Response& res)
    {
        auto& m = engine.getAppMixer();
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
        reply (res, root);
    });

    // Only the levels: small, because it is asked for 25 times a second.
    server->Get ("/api/app-mixer/levels", [this] (const httplib::Request&, httplib::Response& res)
    {
        replyText (res, levelsJson());
    });

    server->Get ("/api/app-mixer/icon", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto png = engine.getAppMixer().getIcon ((uint32_t) std::strtoul (req.get_param_value ("id").c_str(), nullptr, 10));
        if (png.empty()) { res.status = 404; return; }
        res.set_header ("Cache-Control", "private, max-age=86400, immutable");
        const bool svg = png.compare (0, 4, "\x89PNG") != 0;                                  // on Linux many icons are drawings
        if (svg) res.set_header ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        res.set_content (png, svg ? "image/svg+xml" : "image/png");
    });

    server->Post ("/api/app-mixer/gain", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("id") && o->hasProperty ("gain"))
        {
            engine.getAppMixer().setGain ((uint32_t) (juce::int64) o->getProperty ("id"),
                                          (float) (double) o->getProperty ("gain"));
            persistState();   // remember it for next launch
        }
        replyOk (res);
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
        replyOk (res, ok);
    });

    // Ask for Accessibility so media keys stop being silently dropped. Shows the
    // system prompt offering to open System Settings; the grant itself is manual.
    server->Post ("/api/app-mixer/accessibility", [] (const httplib::Request&, httplib::Response& res)
    {
        MediaControl::requestAccessibility();
        replyOk (res, MediaControl::accessibilityTrusted());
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
        reply (res, root);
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
}

void ControlServer::addBrowserRoutes()
{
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
        reply (res, root);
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
                    o->setProperty ("inUse", h != kv.second.heardAt.end() && now - h->second < AppMixer::App::keepSeconds);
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
        reply (res, root);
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
        replyOk (res);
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
        replyOk (res);
    });

    server->Get ("/api/browser/plugin", [this] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, pluginToVar());
    });

    // {browser}: lays out the files and opens what the user needs for the last step.
    server->Post ("/api/browser/plugin/install", [this] (const httplib::Request& req, httplib::Response& res)
    {
        if (! httpguard::isLoopbackAddress (req.remote_addr)) return refuse (res, 403, juce::String ("Install the plugin on the ") + platform::computer + " itself.");
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const auto key = o != nullptr ? o->getProperty ("browser").toString().toStdString() : std::string();
        const auto& all = browsersetup::known();
        const auto b = std::find_if (all.begin(), all.end(), [&key] (auto& x) { return x.key == key; });
        if (b == all.end()) return refuse (res, 400, "Unknown browser.");

        const bool firefox = key == "firefox", open = std::getenv ("VSC_TEST_NO_AUDIO") == nullptr;
        const auto xpi = bundledExtensions().getChildFile ("firefox.xpi");
        if (firefox && xpi.existsAsFile())
        {
            if (open) browsersetup::openIn (b->bundleId, xpi.getFullPathName().toStdString());
        }
        else
        {
            if (! copyPlugin (config, firefox)) return refuse (res, 500, "The plugin files could not be copied.");
            const auto folder = pluginFolder (config, firefox).getFullPathName().toStdString();
            if (open) browsersetup::showInFileManager (folder);
            if (open && ! firefox) browsersetup::openIn (b->bundleId, "chrome://extensions");
        }
        reply (res, pluginToVar());
    });
}

void ControlServer::addSceneRoutes()
{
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
        reply (res, scenesList());
    });

    server->Post ("/api/scenes/save", [this, scenesList] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const juce::String name = (o != nullptr) ? o->getProperty ("name").toString().trim() : juce::String();
        if (name.isEmpty()) return refuse (res, 400, "name");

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
        ++sceneChanges;
        reply (res, scenesList());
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
        reply (res, scenesList());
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
        ++sceneChanges;
        reply (res, scenesList());
    });
}
