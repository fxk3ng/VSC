#include "ControlServer.h"
#include "ControlJson.h"
#include "SystemAudio.h"
#include "Permissions.h"
#include "Platform.h"
#include "HttpGuard.h"
#include "MessageThread.h"
#include <httplib.h>
#include <random>
#include <utility>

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

void ControlServer::updateSettings (const std::function<void (juce::DynamicObject&)>& change)
{
    const std::lock_guard<std::recursive_mutex> lk (stateMtx);
    auto cur = config.loadSettings();       // always an object
    change (*cur.getDynamicObject());
    config.saveSettings (cur);
}

void ControlServer::newPairingToken()
{
    std::random_device rd;                  // the system CSPRNG
    std::string t;
    for (int i = 0; i < 16; ++i)
    {
        const unsigned v = rd() & 0xffu;
        t += "0123456789abcdef"[v >> 4];
        t += "0123456789abcdef"[v & 15u];
    }
    pairingToken = t;
    ++pairings;
    updateSettings ([&t] (juce::DynamicObject& o) { o.setProperty ("pairingToken", juce::String (t)); });
}

void ControlServer::saveDucking (const AppMixer::DuckSettings& d)
{
    updateSettings ([&d] (juce::DynamicObject& o) { o.setProperty ("ducking", duckingToVar (d)); });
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
    config.saveState (fullStateJson (engine, true, sourceToVar(), roomToVar()));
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
        loadListening (o->getProperty ("listening"));
        const bool old = ! o->hasProperty ("speakers");
        loadSpeakers (o->getProperty (old ? "upmix" : "speakers"), old);
        if (auto* dj = o->getProperty ("ducking").getDynamicObject())
        {
            auto ds = duckingFromVar (*dj);
            engine.getAppMixer().setDucking (ds);
        }
    }

    if (pairingToken.size() != 32) newPairingToken();

    updateBrowserPlugin();

    // Which plugins were in use. They start after everything else, see Main.cpp.
    engine.getPlugins().open (config.getFolder(), platform::pluginCheck());

    // Asked before every opening, so before the first device is restored.
    engine.chooseOutputPlan = [this] (const juce::String& uid) { return planFor (uid); };

    // Restore the last session: EQ, routing, devices and per-app gains.
    juce::String stateOutput;
    if (auto state = config.loadState(); state.isNotEmpty())
    {
        auto parsed = juce::JSON::parse (state);
        applySource (parsed.getProperty ("source", {}));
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
    startMidi();
    return buildAndListen();
}

void ControlServer::everySecond()
{
    restMidi();
    if (! listening && juce::Time::getMillisecondCounter() - lastListenAttempt > 3000)
    {
        stopListening();
        buildAndListen();
    }
}

// Called from start() and again when the remote access changes, because the address it
// listens at does, too. What was saved is restored once, in start().
bool ControlServer::buildAndListen()
{
    lastListenAttempt = juce::Time::getMillisecondCounter();
    server = std::make_unique<GuardedServer>();

    // A pool thread is occupied for the whole lifetime of a keep-alive
    // connection, not just for one request. The browser extension alone holds
    // several (it syncs twice a second), each open UI tab holds more, and any
    // LAN client adds to that — the default here is only 8, which the extension
    // plus one UI can nearly exhaust, stalling requests. A browser holds up to six
    // for each page. Idle threads are cheap; give it real headroom.
    server->new_task_queue = [] { return new httplib::ThreadPool (64); };
    // An answer is written in two pieces. Without this the second one waits until the
    // other device has confirmed the first, which over a network can take longer than all the rest.
    server->set_tcp_nodelay (true);

    // --- Who may talk to us; the rules are in HttpGuard.h ---
    server->set_payload_max_length (httpguard::maxUpload);
    server->set_pre_routing_handler ([this] (const httplib::Request& req, httplib::Response& res)
    {
        using Handled = httplib::Server::HandlerResponse;
        std::string token;
        { const std::lock_guard<std::recursive_mutex> lk (stateMtx); token = pairingToken; }

        // Opening a pairing link: remember the token and drop it from the address bar. By a page and
        // not by a redirect: after a click on a website, such as the user's mail, a redirect still
        // counts as coming from there, and the browser does not send a strict cookie along.
        if (req.method == "GET" && req.path == "/" && req.has_param ("pair")
            && httpguard::tokenMatches (req.get_param_value ("pair"), token))
        {
            res.set_header ("Set-Cookie", "vsc_pair=" + token + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000");
            res.set_header ("Cache-Control", "no-store");
            res.set_content ("<!doctype html><title>VSC</title><meta http-equiv=\"refresh\" content=\"1;url=/\"><script>location.replace('/')</script>", "text/html");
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
        if (status == 0) { if (req.method == "POST") countChange (req.path); return Handled::Unhandled; }
        res.status = status;
        res.set_content (status == 401
            ? std::string ("This device is not paired. On the ") + platform::computer + ", open VSC > Settings > Other devices and use the pairing link shown there.\n"
            : std::string ("Request refused.\n"), "text/plain");
        return Handled::Handled;
    });
    server->set_exception_handler ([] (const httplib::Request&, httplib::Response& res, std::exception_ptr e)
    {
        try { std::rethrow_exception (e); }
        catch (const BadRequest&) { refuse (res, 400, "invalid JSON"); }
        catch (...)               { refuse (res, 500, "internal error"); }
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

    addSoundRoutes();
    addDeviceRoutes();
    addPluginRoutes();
    addAppRoutes();
    addBrowserRoutes();
    addSceneRoutes();
    addSettingsRoutes();
    addSpeakerRoutes();
    addSourceRoutes();
    addMeasureRoutes();
    addMidiRoutes();
    addSyncRoutes();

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
    midiDevices.stop();
    { std::lock_guard<std::mutex> lk (saveMtx); saveQuit = true; }
    saveCv.notify_all();
    if (saver.joinable()) saver.join();
    writeNow();                             // anything still pending
    engine.onOutputChanged = nullptr;
    engine.chooseOutputPlan = nullptr;
}

void ControlServer::addSettingsRoutes()
{
    // --- App settings: remote access (localhost-only vs LAN) ---
    auto settingsJson = [this] (const httplib::Request& req)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("remote", remoteAccess.load());
        o->setProperty ("port", port);
        o->setProperty ("version", VSC_VERSION);
        o->setProperty ("platform", platform::key);
        const auto name = juce::SystemStats::getComputerName().upToFirstOccurrenceOf (".local", false, true);
        o->setProperty ("name", name);                                              // so that a remote can tell its computers apart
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
        const auto loopback = systemaudio::loopbackDevice();
        const auto mic = permissions::microphone();
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("device", juce::String::fromUTF8 (systemaudio::name (loopback).c_str()));   // "" = no driver
        o->setProperty ("microphone", mic == permissions::State::granted ? "granted"
                                    : mic == permissions::State::denied  ? "denied" : "undecided");
        o->setProperty ("selected", loopback != systemaudio::noDevice && systemaudio::defaultOutput() == loopback);
        o->setProperty ("status", engine.getStatusText());
        reply (res, o);
    });

    // Makes VSC the output of the system, where that is ours to do: on a Mac the user does it, in the
    // menu of the system.
    server->Post ("/api/setup/output", [] (const httplib::Request&, httplib::Response& res)
    {
        const auto loopback = systemaudio::loopbackDevice();
        replyOk (res, loopback != systemaudio::noDevice && systemaudio::setDefaultOutput (loopback));
    });

    // {do: "show" | "hide" | "quit" | "openMenu" | "openMore" | "closeMenu" | "sizeMenu", height, more}. The panel in the menu
    // bar (webui/src/Menu.tsx) says how high it is and opens the window; on Linux also a second start
    // brings the window of the first one to the front, and the desktops there have no menu to quit an app.
    server->Post ("/api/window", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto body = parseBody (req);
        const auto what = body.getProperty ("do", {}).toString();
        if (! httpguard::isLoopbackAddress (req.remote_addr)) return refuse (res, 403, juce::String ("Do this on the ") + platform::computer + " itself.");
        if (! juce::StringArray ("show", "hide", "quit", "openMenu", "openMore", "closeMenu", "sizeMenu").contains (what) || ! onWindow) return refuse (res, 400, "Unknown command.");
        onWindow (what, (int) body.getProperty ("height", 0), (bool) body.getProperty ("more", false));
        replyOk (res);
    });

    server->Get ("/api/settings", [this, settingsJson] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        reply (res, settingsJson (req));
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
        reply (res, settingsJson (req));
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
        reply (res, settingsJson (req));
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
        reply (res, settingsJson (req));
    });
}
