// The routes for the sound: EQ, room, routing, presets, meters, devices, plugins.
#include "ControlServer.h"
#include "ControlJson.h"
#include "OutputPatch.h"
#include <httplib.h>

// Written by hand: these are asked for many times a second.
static juce::String numbers (const float* x, size_t n, int digits)
{
    juce::MemoryOutputStream m;
    m << '[';
    for (size_t i = 0; i < n; ++i) { if (i) m << ','; m << juce::String (x[i], digits); }
    m << ']';
    return m.toString();
}
static juce::String numbers (const std::vector<float>& db) { return numbers (db.data(), db.size(), 1); }

void ControlServer::addSoundRoutes()
{
    // --- EQ bands: {global, left, right} sections ---
    server->Get ("/api/eq", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto v = soundToVar();
        if (auto* o = v.getDynamicObject()) { o->setProperty ("bypass", engine.getEq().isBypassed());
                                              o->setProperty ("preset", currentPresetLabel);
                                              o->setProperty ("place", soundPlace()); }
        reply (res, v);
    });

    juce::DynamicObject::Ptr late = new juce::DynamicObject();
    late->setProperty ("outdated", true);
    const juce::var outdated (late.get());                       // it was for another mode or output
    server->Post ("/api/eq", [this, outdated] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto& rack = engine.getEq();
        auto body = parseBody (req);
        if (isOutdated (body)) return reply (res, outdated);
        if (body.hasProperty ("on")) applySwitched (rack, body); else applyRack (rack, body);
        if (body.hasProperty ("room")) applyRoom (body.getProperty ("room", {}));   // both at once, so no level in between is heard
        if (auto* bo = body.getDynamicObject())
            currentPresetLabel = bo->hasProperty ("label") ? bo->getProperty ("label").toString()
                                                           : juce::String();   // manual edit => custom
        persistState();   // persist EQ + routing together
        reply (res, rackToVar (rack, engine.getNumOutputChannels()));
    });

    // The switch of the first stage, for a quick before/after too. Body {on: bypassed}.
    // Kept with the EQ, so each output has its own.
    server->Post ("/api/eq/bypass", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("on") && ! isOutdated (parsed))
            { engine.getEq().setBypass ((bool) o->getProperty ("on")); persistState(); }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("bypass", engine.getEq().isBypassed());
        reply (res, root);
    });

    // --- The second stage: the room ---
    server->Get ("/api/eq/room", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        reply (res, roomToVar());
    });

    server->Post ("/api/eq/room", [this, outdated] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        const auto body = parseBody (req);
        if (! body.isObject()) return refuse (res, 400, "expected a rack");
        if (isOutdated (body)) return reply (res, outdated);
        applyRoom (body);
        persistState();
        reply (res, roomToVar());
    });

    server->Post ("/api/eq/room/bypass", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        const auto body = parseBody (req);
        if (body.hasProperty ("on") && ! isOutdated (body)) { engine.getRoomEq().setBypass ((bool) body.getProperty ("on", false)); persistState(); }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("bypass", engine.getRoomEq().isBypassed());
        reply (res, root);
    });

    // --- Routing (mixer matrix) ---
    server->Get ("/api/routing", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        reply (res, routerToVar (engine.getRouter(), Router::kMaxIn, engine.getNumRouterOutputs()));
    });

    server->Post ("/api/routing", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        if (const auto body = parseBody (req); ! isOutdated (body))
        {
            applyRouter (engine.getRouter(), body);
            if (source.isSaid() && body.hasProperty ("matrix")) applyPlan (engine.getCurrentOutputUid());      // the wires of left and right count for a mix, too
            persistState();
        }
        reply (res, routerToVar (engine.getRouter(), Router::kMaxIn, engine.getNumRouterOutputs()));
    });

    // --- Presets ---
    auto presetsList = [this]
    {
        juce::Array<juce::var> names;
        for (auto& n : config.listPresets()) names.add (n);
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("presets", names);
        return root;
    };
    server->Get ("/api/presets", [this, presetsList] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        reply (res, presetsList());
    });

    // Save the current rack under a name.
    server->Post ("/api/presets/save", [this, presetsList] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const juce::String name = o != nullptr ? o->getProperty ("name").toString().trim() : juce::String();
        if (name.isEmpty()) return refuse (res, 400, "name required");
        config.savePreset (name, fullStateJson (engine, false, sourceToVar (true)));   // EQ + routing (no audio format)
        ++presetChanges;
        reply (res, presetsList());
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
        if (json.isEmpty()) return refuse (res, 404, "preset not found");
        const auto preset = juce::JSON::parse (json);
        if (o->getProperty ("only").toString() == "eq")
            applySwitched (engine.getEq(), preset.getProperty ("eq", preset));
        else
        {
            applyFull (engine, preset);   // EQ + routing (or legacy EQ-only)
            // Presets from before 1.4 know no format. What they sounded like was made with the wires.
            if (preset.hasProperty ("eq")) { applySource (preset.getProperty ("source", {})); applyPlan (engine.getCurrentOutputUid()); }
        }
        currentPresetLabel = name;   // reflect the loaded preset in the indicator
        persistState();
        // Return both so the UI can refresh EQ and routing.
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("eq",      rackToVar   (engine.getEq(),     engine.getNumOutputChannels()));
        root->setProperty ("routing", routerToVar (engine.getRouter(), Router::kMaxIn, engine.getNumRouterOutputs()));
        reply (res, root);
    });

    server->Post ("/api/presets/delete", [this, presetsList] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        if (o != nullptr) { config.deletePreset (o->getProperty ("name").toString()); ++presetChanges; }
        reply (res, presetsList());
    });

    // --- Live spectrum: {in, out} arrays of dBFS, log-spaced 20 Hz–20 kHz ---
    server->Get ("/api/spectrum", [this] (const httplib::Request&, httplib::Response& res)
    {
        const juce::String body = "{\"in\":" + numbers (engine.getSpectrumIn())
                                + ",\"outMono\":" + numbers (engine.getSpectrumOutMono())
                                + ",\"outL\":" + numbers (engine.getSpectrumOutL())
                                + ",\"outR\":" + numbers (engine.getSpectrumOutR()) + "}";
        replyText (res, body);
    });

    // Input-side spectrum: raw mic (pre-EQ) + processed (post-EQ), for the input EQ plot.
    server->Get ("/api/spectrum/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        const juce::String body = "{\"in\":" + numbers (engine.getInput().getSpectrumRaw())
                                + ",\"proc\":" + numbers (engine.getInput().getSpectrumProc()) + "}";
        replyText (res, body);
    });

    // --- Per-channel meters (routing view) ---
    server->Get ("/api/meters", [this] (const httplib::Request&, httplib::Response& res)
    {
        const auto m = engine.getMeters();
        // signals: one for each loudspeaker, before crossover and wires
        replyText (res, "{\"inputs\":" + numbers (m.inputs.data(), Router::kMaxIn, 4)
                        + ",\"outputs\":" + numbers (m.outputs.data(), (size_t) juce::jlimit (0, (int) OutputPatch::kMaxBus, engine.getNumOutputChannels()), 4)
                        + ",\"signals\":" + numbers (m.signals.data(), Router::kMaxOut, 4) + "}");
    });

    // --- Diagnostics: signal levels + callback activity ---
    server->Get ("/api/levels", [this] (const httplib::Request&, httplib::Response& res)
    {
        auto l = engine.getLevels();
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("inPeak",    l.inPeak);
        o->setProperty ("outPeak",   l.outPeak);
        o->setProperty ("callbacks", (juce::int64) l.callbacks);
        o->setProperty ("numIn",     l.numIn);
        o->setProperty ("numOut",    l.numOut);
        reply (res, o);
    });

    // --- Input EQ (mic -> VSC), mirrors /api/eq ---
    server->Get ("/api/eq/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto v = rackToVar (engine.getInput().getEq(), engine.getInput().getNumInputChannels());
        if (auto* o = v.getDynamicObject()) o->setProperty ("bypass", engine.getInput().getEq().isBypassed());
        reply (res, v);
    });

    server->Post ("/api/eq/in", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        applyRack (engine.getInput().getEq(), parseBody (req));
        persistState();
        reply (res, rackToVar (engine.getInput().getEq(), engine.getInput().getNumInputChannels()));
    });

    server->Post ("/api/eq/in/bypass", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("on"))
            { engine.getInput().getEq().setBypass ((bool) o->getProperty ("on")); persistState(); }
        juce::DynamicObject::Ptr root = new juce::DynamicObject();
        root->setProperty ("bypass", engine.getInput().getEq().isBypassed());
        reply (res, root);
    });

    // --- Input routing (mic channels -> VSC channels), mirrors /api/routing ---
    server->Get ("/api/routing/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        reply (res, routerToVar (engine.getInput().getRouter(),
            engine.getInput().getNumInputChannels(), InputEngine::kMaxOut, InputEngine::kMaxOut));
    });

    server->Post ("/api/routing/in", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const std::lock_guard<std::recursive_mutex> lk (stateMtx);
        applyRouter (engine.getInput().getRouter(), parseBody (req));
        persistState();
        reply (res, routerToVar (engine.getInput().getRouter(),
            engine.getInput().getNumInputChannels(), InputEngine::kMaxOut, InputEngine::kMaxOut));
    });

    // --- Input meters (physical in pre-process, VSC destination post) ---
    server->Get ("/api/meters/in", [this] (const httplib::Request&, httplib::Response& res)
    {
        const auto m = engine.getInput().getMeters();
        replyText (res, "{\"inputs\":" + numbers (m.inputs.data(), (size_t) juce::jlimit (0, (int) Router::kMaxIn, engine.getInput().getNumInputChannels()), 4)
                        + ",\"outputs\":" + numbers (m.outputs.data(), InputEngine::kMaxOut, 4) + "}");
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
        reply (res, monitorJson());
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
        reply (res, monitorJson());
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
        reply (res, o);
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
        reply (res, o2);
    });
}

// The state either way, and why it did not work.
static void replyWith (httplib::Response& res, const juce::var& state, const juce::String& error)
{
    if (error.isNotEmpty()) { res.status = 500; state.getDynamicObject()->setProperty ("error", error); }
    reply (res, state);
}

void ControlServer::addDeviceRoutes()
{
    // --- Output devices (Slice 1.5) ---
    server->Get ("/api/output-devices", [this] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, outputsToVar (engine));
    });

    server->Post ("/api/output-device", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        auto* obj = parsed.getDynamicObject();
        if (obj == nullptr || ! obj->hasProperty ("uid"))
            return refuse (res, 400, "expected {uid}");
        const juce::String uid = obj->getProperty ("uid").toString();
        const juce::String err = engine.switchOutput (uid);   // fires onOutputChanged -> profiles
        if (err.isNotEmpty()) applyPlan (engine.getCurrentOutputUid());
        else { const std::lock_guard<std::recursive_mutex> lk (stateMtx); persistState(); }
        replyWith (res, outputsToVar (engine), err);
    });

    // --- Input devices (input-processing engine) ---
    server->Get ("/api/input-devices", [this] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, inputsToVar (engine));
    });

    server->Post ("/api/input-device", [this] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        auto* obj = parsed.getDynamicObject();
        // Body {uid}; empty uid / "none" turns input processing off.
        const juce::String uid = (obj != nullptr && obj->hasProperty ("uid")) ? obj->getProperty ("uid").toString() : juce::String();
        if (uid != engine.getInput().getCurrentInputUid()) engine.setMicMonitoring (false);
        const juce::String err = engine.getInput().switchInput (uid);
        if (err.isEmpty()) persistState();   // come back to this device next launch
        replyWith (res, inputsToVar (engine), err);
    });

    // --- Audio format (sample rate + buffer size) ---
    auto audioSettingsJson = [this]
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
        return juce::var (root.get());
    };

    server->Get ("/api/audio-settings", [audioSettingsJson] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, audioSettingsJson());
    });

    server->Post ("/api/audio-settings", [this, audioSettingsJson] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        auto* o = parsed.getDynamicObject();
        const double sr  = (o != nullptr && o->hasProperty ("sampleRate")) ? (double) o->getProperty ("sampleRate") : 0.0;
        const int    buf = (o != nullptr && o->hasProperty ("bufferSize")) ? (int)    o->getProperty ("bufferSize") : 0;
        const juce::String err = engine.setAudioParams (sr, buf);
        persistState();
        replyWith (res, audioSettingsJson(), err);
    });

    // Whether the microphone may be heard on the output, and which virtual channels
    // are closed to it because the output plays them. Never saved: it is off again
    // after a restart and after a change of the output or the microphone.
    auto micMonitorJson = [this]
    {
        juce::Array<juce::var> blocked;
        const auto all = engine.getInput().getRouter().getBlocked();
        for (size_t i = 0; i < (size_t) InputEngine::kMaxOut; ++i) blocked.add (all[i]);
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("on", engine.isMicMonitoring());
        o->setProperty ("blocked", blocked);
        return o;
    };

    server->Get ("/api/mic-monitor", [micMonitorJson] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, micMonitorJson());
    });

    server->Post ("/api/mic-monitor", [this, micMonitorJson] (const httplib::Request& req, httplib::Response& res)
    {
        auto parsed = parseBody (req);
        if (auto* o = parsed.getDynamicObject(); o != nullptr && o->hasProperty ("on"))
            engine.setMicMonitoring ((bool) o->getProperty ("on"));
        reply (res, micMonitorJson());
    });
}

void ControlServer::addPluginRoutes()
{
    // --- A plugin in the playback and one in the recording. Every body names the chain:
    // {chain: "playback" | "recording"}. Those that change something answer with the state,
    // and with `error` if it did not work.
    server->Get ("/api/plugins", [this] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, engine.getPlugins().status());
    });

    server->Get ("/api/plugins/found", [this] (const httplib::Request&, httplib::Response& res)
    {
        reply (res, engine.getPlugins().found());
    });

    // {again: true} also looks at those again that had a problem the last time.
    server->Post ("/api/plugins/search", [this] (const httplib::Request& req, httplib::Response& res)
    {
        engine.getPlugins().search ((bool) parseBody (req).getProperty ("again", false));
        reply (res, engine.getPlugins().status());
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
            reply (res, v);
        });
    };

    forPlugin ("/api/plugins/use",    [] (PluginHost& p, PluginHost::Chain c, const juce::var& b) { return p.use (c, b.getProperty ("id", {}).toString()); });

    forPlugin ("/api/plugins/undo",   [] (PluginHost& p, PluginHost::Chain c, const juce::var&)   { return p.undo (c); });

    forPlugin ("/api/plugins/window", [] (PluginHost& p, PluginHost::Chain c, const juce::var& b) { return p.showWindow (c, (bool) b.getProperty ("show", true)); });

    forPlugin ("/api/plugins/switch", [] (PluginHost& p, PluginHost::Chain c, const juce::var& b) { p.setOn (c, (bool) b.getProperty ("on", true)); return juce::String(); });

    forPlugin ("/api/plugins/channels", [] (PluginHost& p, PluginHost::Chain c, const juce::var& b)
        { p.setChannels (c, (int) b.getProperty ("first", 1) - 1, (int) b.getProperty ("count", 2)); return juce::String(); });
}
