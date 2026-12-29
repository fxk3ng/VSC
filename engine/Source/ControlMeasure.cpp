// Measuring: playing and recording sweeps, and the stored measurements.
#include "ControlServer.h"
#include "ControlJson.h"
#include "HttpGuard.h"
#include "Platform.h"
#include <httplib.h>

void ControlServer::addMeasureRoutes()
{
    // Measuring loudspeakers: see MeasureTool.h. It switches a microphone on and
    // hands out what it heard, so only on the Mac itself.
    auto onThisMac = [] (const httplib::Request& req, httplib::Response& res)
    {
        if (httpguard::isLoopbackAddress (req.remote_addr)) return true;
        refuse (res, 403, juce::String ("Measure on the ") + platform::computer + " itself.");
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
        return o;
    };

    server->Get ("/api/measure", [onThisMac, measureJson] (const httplib::Request& req, httplib::Response& res)
    {
        if (onThisMac (req, res)) reply (res, measureJson());
    });

    // {mic, micChannel, channel (-1 = both), then (another channel, after it), levelDb, seconds, throughEq}
    // Instead of channel and then: channels, a list of them, or signals, a list of roles. Those
    // go through crossover, delays, wires and EQ, to check the whole.
    server->Post ("/api/measure/start", [this, onThisMac, measureJson] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        auto parsed = parseBody (req);
        auto* b = parsed.getDynamicObject();
        if (b == nullptr || ! b->hasProperty ("mic")) return refuse (res, 400, "expected {mic}");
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
        reply (res, measureJson (err));
    });

    server->Post ("/api/measure/cancel", [this, onThisMac, measureJson] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        engine.getMeasure().cancel();
        reply (res, measureJson());
    });

    // The last recording: 32 bit float, little endian, one channel.
    server->Get ("/api/measure/recording", [this, onThisMac] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        const auto x = engine.getMeasure().getRecording();
        if (x.empty()) return refuse (res, 404, "no recording");
        res.set_content (reinterpret_cast<const char*> (x.data()), x.size() * sizeof (float), "application/octet-stream");
    });

    // Stored measurements, see MeasurementStore.h. What was measured is only looked
    // at here, so this works from paired devices, too.
    auto named = [this] (httplib::Response& res, const juce::String& name)     // it can differ from what was asked for
    {
        ++measurementChanges;
        juce::DynamicObject::Ptr o = new juce::DynamicObject();
        o->setProperty ("name", name);
        reply (res, o);
    };

    auto asked = [] (const httplib::Request& req) { return MeasurementStore::cleanName (juce::String::fromUTF8 (req.get_param_value ("name").c_str())); };

    server->Get ("/api/measurements", [this] (const httplib::Request&, httplib::Response& res)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("items", measurements.list());
        o->setProperty ("curves", measurements.curves());
        o->setProperty ("rooms", measurements.rooms());
        reply (res, juce::var (o));
    });

    server->Get ("/api/measurements/file", [this, asked] (const httplib::Request& req, httplib::Response& res)
    {
        juce::MemoryBlock data;
        const auto name = asked (req);
        if (name.isEmpty() || ! measurements.load (name, data)) return refuse (res, 404, "This measurement is not there any more.");
        res.set_content (static_cast<const char*> (data.getData()), data.getSize(), "application/octet-stream");
    });

    // ?name=...&replace=1. Without replace, a name that exists is refused.
    server->Post ("/api/measurements/file", [this, asked, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto name = asked (req);
        if (name.isEmpty()) return refuse (res, 400, "The measurement needs a name.");
        if (! MeasurementStore::isValid (req.body.data(), req.body.size())) return refuse (res, 400, "This is not a VSC measurement, or it is damaged.");
        if (measurements.exists (name) && ! req.has_param ("replace")) return refuse (res, 409, "There is a measurement with this name already.");
        if (! measurements.save (name, req.body.data(), req.body.size())) return refuse (res, 500, "The measurement could not be stored.");
        named (res, name);
    });

    server->Post ("/api/measurements/info", [this, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto b = parseBody (req);
        const auto name = MeasurementStore::cleanName (b.getProperty ("name", {}).toString());
        if (b.getProperty ("info", {}).getDynamicObject() == nullptr) return refuse (res, 400, "expected {name, info}");
        if (name.isEmpty() || ! measurements.setInfo (name, b.getProperty ("info", {}))) return refuse (res, 404, "This measurement is not there any more.");
        named (res, name);
    });

    server->Post ("/api/measurements/rename", [this, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto b = parseBody (req);
        const auto from = MeasurementStore::cleanName (b.getProperty ("name", {}).toString()), to = MeasurementStore::cleanName (b.getProperty ("to", {}).toString());
        if (to.isEmpty()) return refuse (res, 400, "The measurement needs a name.");
        if (from.isEmpty() || ! measurements.exists (from)) return refuse (res, 404, "This measurement is not there any more.");
        if (from != to && ! measurements.rename (from, to)) return refuse (res, 409, "There is a measurement with this name already.");
        named (res, to);
    });

    server->Post ("/api/measurements/delete", [this, named] (const httplib::Request& req, httplib::Response& res)
    {
        const auto name = MeasurementStore::cleanName (parseBody (req).getProperty ("name", {}).toString());
        if (name.isEmpty() || ! measurements.remove (name)) return refuse (res, 404, "This measurement is not there any more.");
        named (res, name);
    });

    server->Post ("/api/measurements/show", [this, onThisMac, named] (const httplib::Request& req, httplib::Response& res)
    {
        if (! onThisMac (req, res)) return;
        const auto name = MeasurementStore::cleanName (parseBody (req).getProperty ("name", {}).toString());
        if (name.isEmpty() || ! measurements.exists (name)) return refuse (res, 404, "This measurement is not there any more.");
        const auto file = measurements.file (name);
        if (std::getenv ("VSC_TEST_NO_AUDIO") == nullptr) juce::MessageManager::callAsync ([file] { file.revealToUser(); });
        named (res, name);
    });

    // {output, room}: the room and the places of loudspeakers and seat, for this output. Without a room it is forgotten.
    server->Post ("/api/measurements/room", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto b = parseBody (req);
        const auto output = b.getProperty ("output", {}).toString();
        if (output.isEmpty()) return refuse (res, 400, "expected {output, room}");
        if (! measurements.saveRoom (output, b.getProperty ("room", {}))) return refuse (res, 500, "The room could not be stored.");
        ++measurementChanges;
        reply (res, measurements.rooms());
    });

    server->Post ("/api/measurements/curves", [this] (const httplib::Request& req, httplib::Response& res)
    {
        const auto v = parseBody (req).getProperty ("curves", {});
        if (! v.isArray()) return refuse (res, 400, "expected {curves: [...]}");
        if (! measurements.saveCurves (v)) return refuse (res, 500, "The curves could not be stored.");
        ++measurementChanges;
        reply (res, measurements.curves());
    });
}
