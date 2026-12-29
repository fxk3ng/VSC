// The app mixer on Linux. PipeWire has a volume for every stream already, so nothing takes a
// detour: the fader and the ducking set the soft volumes of the streams of an app, which its own
// volume and that of the system stay out of (Graph::setGain). If VSC crashes, its helper takes
// them back (OutputGuardMain.cpp).
//
// The meter of an app is a filter that listens to its streams after that volume, and that only
// runs while they do.
#include "AppMixerCore.h"
#include "DesktopApps.h"
#include "Filter.h"
#include "Graph.h"

#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <thread>

namespace
{
using pipewire::Graph;

struct Streams : AppMixer::Impl
{
    struct Playing : Entry
    {
        std::vector<uint32_t> streams;                        // the nodes, under `mtx`
        pipewire::Filter meterFilter;
        std::unique_ptr<Graph::Wires> wires;
    };
    static Playing& of (const std::shared_ptr<Entry>& e) { return static_cast<Playing&> (*e); }

    Streams()
    {
        available = std::getenv ("VSC_TEST_NO_AUDIO") == nullptr;
        if (! available) return;
        running = true;
        listener = Graph::get().listen ([this] { { const std::lock_guard<std::mutex> lk (wakeMtx); changed = true; } wake.notify_one(); });
        worker = std::thread ([this]
        {
            while (running)
            {
                {
                    std::unique_lock<std::mutex> lk (wakeMtx);
                    wake.wait_for (lk, std::chrono::milliseconds (unsettled ? 50 : 1500), [this] { return changed || ! running; });
                    changed = false;
                }
                if (running) rebuild();
                std::this_thread::sleep_for (std::chrono::milliseconds (20));                // changes come in bursts
            }
        });
        duckWorker = std::thread ([this] { while (running) std::this_thread::sleep_for (std::chrono::milliseconds (duckTick() ? 16 : 100)); });
    }

    ~Streams() override { shutdown(); }

    // Every app at its own volume again.
    void shutdown() override
    {
        if (! running.exchange (false)) return;
        listener.reset();
        wake.notify_one();
        worker.join();
        duckWorker.join();
        Entries all;
        { const std::lock_guard<std::mutex> lk (mtx); all.swap (entries); }
        for (auto& e : all)
        {
            for (auto id : of (e).streams) Graph::get().setGain (id, 1.0f);
            of (e).wires.reset();
            of (e).meterFilter.close();
        }
    }

    void applyControl (const std::shared_ptr<Entry>& e) override
    {
        const float g = e->gain.load() * e->duck.load();
        e->controlled = std::fabs (g - 1.0f) > 0.0005f;
        std::vector<uint32_t> streams;
        { const std::lock_guard<std::mutex> lk (mtx); streams = of (e).streams; }
        for (auto id : streams) Graph::get().setGain (id, g);
    }

    // One row for each app that plays into the virtual device. It stays there while the app has
    // a connection to PipeWire, because many of them end their stream after every track.
    void rebuild()
    {
        auto& graph = Graph::get();
        const auto nodes = graph.nodes();
        const auto links = graph.links();
        std::set<uint32_t> ours, linked, intoUs;
        for (auto& d : graph.device()) ours.insert (d.id);
        for (auto& l : links) { linked.insert (l.outNode); if (ours.count (l.inNode) != 0) intoUs.insert (l.outNode); }

        Entries prev;
        { const std::lock_guard<std::mutex> lk (mtx); prev = entries; }
        std::set<uint32_t> before;
        for (auto& e : prev) for (auto id : of (e).streams) before.insert (id);

        std::map<std::string, std::vector<const pipewire::Node*>> playing;
        std::map<std::string, desktopapps::App> apps;
        for (auto& n : nodes)
        {
            if (! n.is ("Stream/Output/Audio")) continue;
            // For a moment it has no connection when the virtual device is replaced.
            if (intoUs.count (n.id) == 0 && (linked.count (n.id) != 0 || before.count (n.id) == 0)) continue;
            const auto app = desktopapps::identify (n.props);
            playing[app.id].push_back (&n);
            apps[app.id] = app;
        }
        std::set<std::string> connected;
        for (auto& c : graph.clients()) connected.insert (desktopapps::identify (c.props).id);

        // A meter holds on to an app only while nothing about its connection changes (Graph::letGo).
        const auto now = std::chrono::steady_clock::now();
        std::map<uint32_t, Settling> settled;
        unsettled = false;
        for (auto& a : playing) for (auto* n : a.second)
        {
            Settling s { {}, now };
            for (auto& p : n->side (true)) s.ports.push_back (p.id);
            if (const auto last = settling.find (n->id); last != settling.end() && last->second.ports == s.ports) s.since = last->second.since;
            const bool intoOurs = intoUs.count (n->id) != 0;
            if (ours.size() != 1 || ! intoOurs) s.since = now;
            if (intoOurs && now - s.since < std::chrono::milliseconds (100)) unsettled = true;            // look again soon
            settled[n->id] = std::move (s);
        }
        settling = settled;

        Entries next;
        std::vector<std::shared_ptr<Entry>> changedOnes;
        for (auto& e : prev) if (playing.count (e->bundleId) != 0 || connected.count (e->bundleId) != 0) next.push_back (e);
        for (auto& a : apps)
        {
            if (std::any_of (next.begin(), next.end(), [&a] (auto& e) { return e->bundleId == a.first; })) continue;
            auto e = std::make_shared<Playing>();
            auto& number = numbers[a.first];                  // the same one if it comes back
            if (number == 0) number = (int) numbers.size();
            e->pid = number;
            e->name = a.second.name; e->icon = a.second.icon; e->bundleId = a.first;
            begin (*e, prev);
            openMeter (*e);
            next.push_back (e);
        }
        for (auto& e : next)
        {
            auto& p = of (e);
            std::vector<uint32_t> streams;
            std::vector<std::pair<uint32_t, uint32_t>> wires;
            const auto ownPorts = [&]
            {
                std::vector<pipewire::Port> v;
                for (auto& n : nodes) if (n.id == p.meterFilter.nodeId()) v = n.side (false);
                return v;
            }();
            for (auto* n : playing[e->bundleId])
            {
                streams.push_back (n->id);
                if (n->running) e->heardAt.store (meterClock());
                const auto ports = n->side (true);
                const bool quiet = now - settled[n->id].since >= std::chrono::milliseconds (100);
                for (size_t c = 0; quiet && ownPorts.size() == 2 && c < ports.size(); ++c)
                {
                    wires.push_back ({ ports[c].id, ownPorts[c % 2].id });
                    if (ports.size() == 1) wires.push_back ({ ports[c].id, ownPorts[1].id });
                }
            }
            if (p.wires) p.wires->set (wires, true);
            const std::lock_guard<std::mutex> lk (mtx);
            if (streams != p.streams) { p.streams = streams; changedOnes.push_back (e); }
        }
        std::sort (next.begin(), next.end(), [] (auto& a, auto& b) { return a->pid < b->pid; });
        { const std::lock_guard<std::mutex> lk (mtx); entries = next; }
        for (auto& e : changedOnes) applyControl (e);
    }

    void openMeter (Playing& p)
    {
        pipewire::Filter::Setup s;
        s.name = "vsc_meter"; s.description = "VSC Meter: " + p.name;
        s.inputs = 2; s.always = false;
        p.meterFilter.process = [&p] (const float* const* in, float* const*, int n, int, uint64_t)
        {
            float peak = 0, sum = 0;
            for (int c = 0; c < 2; ++c)
                for (int i = 0; i < n; ++i) { const float x = in[c][i]; peak = std::max (peak, std::fabs (x)); sum += x * x; }
            if (std::isfinite (sum)) p.heard (std::min (peak, 1.0f), sum, n);
        };
        if (p.meterFilter.open (s)) p.wires = std::make_unique<Graph::Wires>();
        else p.meterFilter.close();
    }

    struct Settling { std::vector<uint32_t> ports; std::chrono::steady_clock::time_point since; };
    std::map<uint32_t, Settling> settling;                    // worker only: how long the outputs of each stream are the same
    bool unsettled = false;
    std::map<std::string, int> numbers;                       // worker only: the id of each app that was ever there
    std::atomic<bool> running { false };
    std::mutex wakeMtx;
    std::condition_variable wake;
    bool changed = false;
    std::shared_ptr<void> listener;
    std::thread worker, duckWorker;
};
}

std::unique_ptr<AppMixer::Impl> AppMixer::Impl::create() { return std::make_unique<Streams>(); }
