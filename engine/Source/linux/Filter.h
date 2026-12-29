#pragma once

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <functional>
#include <string>
#include <vector>
#include <juce_core/juce_core.h>

#include <pipewire/pipewire.h>
#include <pipewire/filter.h>

namespace pipewire
{
//==============================================================================
// A filter in the graph of PipeWire: something with inputs and outputs that is asked to
// calculate in every cycle. With a connection and an audio thread of its own.
//==============================================================================
class Filter
{
public:
    struct Setup
    {
        std::string name, description;
        int inputs = 0, outputs = 0;
        int blockSize = 0, rate = 0;                          // 0: as it comes
        bool forceRate = false;
        bool always = true;                                   // else only while something that it is connected to runs
    };

    // Audio thread. in and out: a pointer for each channel, of n samples; nanoseconds of CLOCK_MONOTONIC.
    std::function<void (const float* const* in, float* const* out, int n, int rate, uint64_t when)> process;
    std::function<void()> wake;                           // on the thread of the connection, after signal() or an error

    ~Filter() { close(); }

    bool open (const Setup& s)
    {
        loop = pw_thread_loop_new ("vsc-sound", nullptr);
        if (loop == nullptr) return false;
        auto* l = pw_thread_loop_get_loop (loop);
        event = pw_loop_add_event (l, [] (void* d, uint64_t) { auto& me = *(Filter*) d; if (me.wake) me.wake(); }, this);

        auto* props = pw_properties_new ("media.type", "Audio", "media.category", "Filter", "media.role", "DSP",
                                         "application.name", "VSC", "application.icon-name", "vsc", "node.name", s.name.c_str(), "node.description", s.description.c_str(), nullptr);
        if (s.always) { pw_properties_set (props, "node.always-process", "true"); pw_properties_set (props, "node.pause-on-idle", "false"); }
        else pw_properties_set (props, "node.passive", "true");
        // Up to 1.2 only this one asks for an audio thread with priority. Later it is the same as the usual one.
        if (! atLeast (1, 3)) pw_properties_set (props, "config.name", "client-rt.conf");
        if (s.blockSize > 0) pw_properties_setf (props, "node.latency", "%d/%d", s.blockSize, s.rate);
        if (s.rate > 0)      pw_properties_setf (props, "node.rate", "1/%d", s.rate);
        if (s.forceRate) pw_properties_setf (props, "node.force-rate", "%d", s.rate);

        static const pw_filter_events events = [] {
            pw_filter_events e {};
            e.version = PW_VERSION_FILTER_EVENTS;
            e.process = [] (void* d, spa_io_position* p) { ((Filter*) d)->run (p); };
            e.state_changed = [] (void* d, pw_filter_state, pw_filter_state now, const char* why)
            {
                auto& me = *(Filter*) d;
                if (now != PW_FILTER_STATE_ERROR) return;
                juce::Logger::writeToLog ("PipeWire: " + juce::String (why != nullptr ? why : "the connection has ended"));
                me.failed = true;
                me.signal();
            };
            return e;
        }();
        filter = pw_filter_new_simple (l, s.description.c_str(), props, &events, this);
        if (filter == nullptr) return false;
        for (int c = 0; c < s.inputs; ++c)  ins.push_back (addPort (true, c));
        for (int c = 0; c < s.outputs; ++c) outs.push_back (addPort (false, c));
        inPointers.resize (ins.size()); outPointers.resize (outs.size());
        silence.assign (kMost, 0.0f); bin.assign (kMost, 0.0f);
        if (pw_thread_loop_start (loop) < 0) return false;

        pw_thread_loop_lock (loop);
        bool ok = pw_filter_connect (filter, PW_FILTER_FLAG_RT_PROCESS, nullptr, 0) >= 0;
        for (int i = 0; ok && i < 200 && pw_filter_get_node_id (filter) == SPA_ID_INVALID && ! failed; ++i)
        {
            pw_thread_loop_unlock (loop);
            juce::Thread::sleep (5);
            pw_thread_loop_lock (loop);
        }
        id = pw_filter_get_node_id (filter);
        pw_thread_loop_unlock (loop);
        return ok && id != SPA_ID_INVALID && ! failed;
    }

    void close()
    {
        if (loop == nullptr) return;
        pw_thread_loop_stop (loop);
        if (filter != nullptr) pw_filter_destroy (filter);
        if (event != nullptr) pw_loop_destroy_source (pw_thread_loop_get_loop (loop), event);
        pw_thread_loop_destroy (loop);
        loop = nullptr; filter = nullptr; event = nullptr;
        ins.clear(); outs.clear();
    }

    void signal() { pw_loop_signal_event (pw_thread_loop_get_loop (loop), event); }        // any thread, also the audio thread
    uint32_t nodeId() const { return id; }
    bool hasFailed() const  { return failed; }

private:
    static constexpr int kMost = 8192;                    // of one cycle: the highest that PipeWire allows

    static bool atLeast (int major, int minor)
    {
        int a = 0, b = 0;
        std::sscanf (pw_get_library_version(), "%d.%d", &a, &b);
        return a > major || (a == major && b >= minor);
    }

    void* addPort (bool input, int channel)
    {
        auto* props = pw_properties_new ("format.dsp", "32 bit float mono audio", nullptr);
        pw_properties_setf (props, "port.name", input ? "input_%d" : "output_%d", channel + 1);
        return pw_filter_add_port (filter, input ? PW_DIRECTION_INPUT : PW_DIRECTION_OUTPUT, PW_FILTER_PORT_FLAG_MAP_BUFFERS, sizeof (int), props, nullptr, 0);
    }

    void run (const spa_io_position* p) noexcept
    {
        const int n = (int) p->clock.duration, rate = p->clock.rate.denom > 0 ? (int) p->clock.rate.denom : 48000;
        if (n <= 0 || n > kMost) return;
        for (size_t c = 0; c < ins.size(); ++c)
        {
            const auto* data = (const float*) pw_filter_get_dsp_buffer (ins[c], (uint32_t) n);              // none if nothing is connected
            inPointers[c] = data != nullptr ? data : silence.data();
        }
        for (size_t c = 0; c < outs.size(); ++c)
        {
            auto* data = (float*) pw_filter_get_dsp_buffer (outs[c], (uint32_t) n);
            outPointers[c] = data != nullptr ? data : bin.data();
        }
        process (inPointers.data(), outPointers.data(), n, rate, p->clock.nsec);
    }

    pw_thread_loop* loop = nullptr;
    pw_filter* filter = nullptr;
    spa_source* event = nullptr;
    uint32_t id = SPA_ID_INVALID;
    std::atomic<bool> failed { false };
    std::vector<void*> ins, outs;
    std::vector<const float*> inPointers;
    std::vector<float*> outPointers;
    std::vector<float> silence, bin;
};
}
