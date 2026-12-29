#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <mutex>
#include <vector>
#include "OutputPatch.h"
#include "TripleBuffer.h"

//==============================================================================
// SignalPatch: from the signals, one for each loudspeaker, to the channels of the output. Every
// signal can go to any number of outputs, and every output takes what is wired to it.
// Then each output waits as long as its loudspeaker is nearer than the farthest one.
//
// A signal on n outputs plays at 1/sqrt(n) on each and so stays as loud. For a centre
// on left and right that is the usual downmix (ITU-R BS.775). Gains glide, so wires
// can be pulled while music plays.
//==============================================================================
class SignalPatch
{
public:
    static constexpr int kSignals = 16, kMax = OutputPatch::kMaxBus;      // kMax: outputs
    static constexpr float maxDelayMs = 80.0f;              // a room of 10 m for the subwoofers at the back, and what others need to wait for a slow one
    using Gains = std::array<std::array<float, kMax>, kSignals>;           // [signal][output]

    struct Config
    {
        OutputPatch::Plan plan;                             // what it is made for: it waits until that plays
        Gains gain {};
        std::array<float, kMax> delayMs {};                 // per output
        int centre = -1;                                    // output that has the centre for itself
        float lift = 1.0f;                                  // of all gains, see wire()
    };

    // wires: one bit for each output. The upmix is 3 dB down, because its centre has the
    // power of two loudspeakers. If that is spread over two outputs again there is no need
    // for it, and all is as loud as without the upmix. upmix: false if it is not in use.
    // solo: only this one plays. Without a wire it is then heard on the first two outputs.
    static Config wire (std::array<unsigned, kSignals> wires, std::array<float, kSignals> level, int centre, int solo, bool upmix = true)
    {
        if (solo >= 0 && wires[(size_t) solo] == 0) { wires[(size_t) solo] = 3u; level[(size_t) solo] = 1.0f; }
        if (solo >= 0) for (int s = 0; s < kSignals; ++s) if (s != solo) level[(size_t) s] = 0.0f;
        auto count = [] (unsigned w) { int n = 0; for (; w != 0; w &= w - 1) ++n; return n; };
        unsigned used = 0;
        for (auto w : wires) used |= w;
        const unsigned c = centre >= 0 ? wires[(size_t) centre] : 0u;
        const float all = upmix && count (used) <= 2 && count (c) != 1 ? 1.41421356f : 1.0f;

        Config r;
        r.lift = all;
        for (size_t s = 0; s < (size_t) kSignals; ++s)
            for (size_t o = 0; o < (size_t) kMax; ++o)
                if ((wires[s] >> o & 1u) != 0) r.gain[s][o] = all * level[s] / std::sqrt ((float) count (wires[s]));
        for (int o = 2; o < kMax; ++o) if (c == 1u << o) r.centre = o;
        return r;
    }

    void set (const Config& c) { const std::lock_guard<std::mutex> lk (mtx); published.write (c); }

    void prepare (double sampleRate)                        // allocates; while no callback runs
    {
        fs = sampleRate > 0.0 ? sampleRate : 48000.0;
        glide = (float) (1.0 - std::exp (-1.0 / (0.01 * fs)));
        int size = 1;
        while (size < 0.001 * maxDelayMs * fs + 2) size *= 2;
        for (auto& l : line) l.assign ((size_t) size, 0.0f);
        mask = (unsigned) size - 1;
    }

    // Audio thread. While the output is silent: nothing to glide from.
    void start (const OutputPatch::Plan& plan) noexcept
    {
        active = {};
        active.plan = plan;
        take();
        now_ = active.gain;
        for (size_t o = 0; o < (size_t) kMax; ++o)
        {
            std::fill (line[o].begin(), line[o].end(), 0.0f);
            const int d = samples (o);
            delays[o] = { d, d, 1.0f };
        }
    }

    // signals: null where there is none.
    void process (const float* const* signals, int numSignals, float* const* out, int numOut, int n) noexcept
    {
        take();
        numSignals = std::min (numSignals, kSignals);
        const float step = (float) (1.0 / (0.03 * fs));
        for (int o = 0; o < std::min (numOut, kMax); ++o)
        {
            if (out[o] == nullptr) continue;
            float* const y = out[o];
            std::fill (y, y + n, 0.0f);
            for (int s = 0; s < numSignals; ++s)
            {
                float& g = now_[(size_t) s][(size_t) o];
                const float to = active.gain[(size_t) s][(size_t) o];
                const bool glides = std::fabs (g - to) >= 1.0e-5f;
                if (! glides) g = to;
                if (signals[s] == nullptr || (g == 0.0f && to == 0.0f)) { g = to; continue; }
                const float* const x = signals[s];
                if (! glides) for (int i = 0; i < n; ++i) y[i] += to * x[i];
                else          for (int i = 0; i < n; ++i) { g += (to - g) * glide; y[i] += g * x[i]; }
            }

            float* const l = line[(size_t) o].data();
            auto& d = delays[(size_t) o];
            if (const int want = samples ((size_t) o); want != d.to && d.mix >= 1.0f) d = { d.to, want, 0.0f };
            for (int i = 0; i < n; ++i)
            {
                const unsigned t = at + (unsigned) i;
                l[t & mask] = y[i];
                y[i] = l[(t - (unsigned) d.to) & mask];
                if (d.mix < 1.0f)
                {
                    const float old = l[(t - (unsigned) d.from) & mask];
                    y[i] = old + d.mix * (y[i] - old);
                    d.mix = std::min (1.0f, d.mix + step);
                }
            }
        }
        at += (unsigned) n;
    }

    int centreOutput() const noexcept { return active.centre; }

private:
    // A setup for what comes next must not touch what still fades out.
    void take() noexcept
    {
        published.pull();
        if (published.get().plan == active.plan) active = published.get();
    }
    int samples (size_t o) const noexcept { return std::clamp ((int) std::lround (active.delayMs[o] * 0.001 * fs), 0, (int) mask); }

    std::mutex mtx;
    TripleBuffer<Config> published;

    struct Delay { int from = 0, to = 0; float mix = 1; };
    Config active;                                          // audio thread, all of these
    Gains now_ {};
    std::array<Delay, kMax> delays {};
    std::array<std::vector<float>, kMax> line;
    unsigned mask = 0, at = 0;
    double fs = 48000.0;
    float glide = 0.002f;
};
