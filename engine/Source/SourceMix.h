#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <mutex>
#include <vector>
#include "OutputPatch.h"
#include "Router.h"
#include "TripleBuffer.h"

//==============================================================================
// SourceMix: how the channels of a source with a known format get to the signals, each crossing
// with a gain of its own. The router plays it in the place of its wires.
//
// With `even` it is as loud as the source would be on loudspeakers of its own, however many there
// are here: the loudness of ITU-R BS.1770, that is the K-weighted power of all loudspeakers. No
// fixed gain can do that. Channels that have something in common add up when they are mixed,
// others do not. So the powers of all channels and what each two of them have in common are
// averaged over 3 s. From these the loudness of the source and of any mix of it can be calculated,
// and the gain is the ratio. It follows at once when the mix or a fader changes, and never when
// the music only gets louder. A source on its own loudspeakers stays exactly as it is.
//
// The upmix changes the loudness of left and right behind this. It says by how much.
//==============================================================================
class SourceMix
{
public:
    static constexpr int kIn = Router::kMaxIn, kOut = Router::kMaxOut;
    using Gains = Router::Gains;                            // [channel of VSC][signal]

    struct Config
    {
        OutputPatch::Plan plan;                             // what it is made for: it waits until that plays
        bool on = false;                                    // else the wires of the router
        bool even = false;
        Gains gain {};
        // For `even`: how much each channel counts in the source, then how it is heard on each loudspeaker,
        // without what balances these, and how much they count. grows: they play left or right of the upmix.
        std::array<float, kIn> weight {};
        Gains heard {};
        std::array<float, kOut> counts {};
        unsigned grows = 0;
    };

    void set (const Config& c) { const std::lock_guard<std::mutex> lk (mtx); published.write (c); }    // any thread but the audio thread
    float getDb() const { return db.load (std::memory_order_relaxed); }                                // what `even` adds

    void prepare (double sampleRate)                        // allocates; while no callback runs
    {
        fs = sampleRate > 0.0 ? sampleRate : 48000.0;
        makeFilters();
        for (auto& f : filters) f = {};
        for (auto& s : scratch) s.assign (kChunk, 0.0f);
        for (auto& row : power) row.fill (0.0);
        known = 0;
    }

    //---- audio thread --------------------------------------------------------
    void start (const OutputPatch::Plan& plan) noexcept { active = {}; active.plan = plan; waits = true; take(); }
    bool isOn() noexcept { take(); return active.on; }
    const Gains& gains() const noexcept { return active.gain; }

    // What the source plays.
    void listen (const float* const* in, int numIn, int n) noexcept
    {
        if (! active.even) return;
        int list[kIn], count = 0;
        for (int i = 0; i < std::min (numIn, kIn); ++i) if (in[i] != nullptr && uses (i)) list[count++] = i;
        for (int from = 0; from < n; from += kChunk)
        {
            const int m = std::min (n - from, kChunk);
            for (int k = 0; k < count; ++k)
            {
                float* const y = scratch[(size_t) list[k]].data();
                auto f = filters[(size_t) list[k]];
                const float* const x = in[list[k]] + from;
                for (int i = 0; i < m; ++i)
                {
                    const double v = std::fabs (x[i]) < 1.0e4f ? (double) x[i] : 0.0;               // also what is no number
                    y[i] = (float) pass (f.high, highPass, pass (f.shelf, highShelf, v));
                }
                filters[(size_t) list[k]] = f;
            }
            std::array<std::array<double, kIn>, kIn> now;
            double all = 0;
            for (int a = 0; a < count; ++a)
            {
                for (int b = 0; b <= a; ++b)
                    now[(size_t) a][(size_t) b] = dot (scratch[(size_t) list[a]].data(), scratch[(size_t) list[b]].data(), m) / m;
                all += now[(size_t) a][(size_t) a];
            }
            if (! (all > kQuiet && all < kAbsurd)) continue;               // silence says nothing
            const double step = 1.0 - std::exp (-m / (kTime * fs));
            for (int a = 0; a < count; ++a)
                for (int b = 0; b <= a; ++b)
                {
                    double& p = power[(size_t) list[a]][(size_t) list[b]];
                    p += step * (now[(size_t) a][(size_t) b] - p);
                    power[(size_t) list[b]][(size_t) list[a]] = p;
                }
            known = std::min (1.0, known + m / (kSure * fs));
        }
    }

    // The gain of all of it. faders: of the inputs, with their phase. growth: what the upmix makes of the power
    // of left and right.
    float level (const std::array<float, kIn>& faders, float growth) noexcept
    {
        float g = 1.0f;
        if (active.even)
        {
            // Until there was enough to hear: as if nothing had anything in common, and all were alike.
            g = known < 1.0 ? ratio (faders, growth, [] (size_t a, size_t b) { return a == b ? 1.0 : 0.0; }) : 1.0f;
            if (known > 0.0) g += (float) known * (ratio (faders, growth, [this] (size_t a, size_t b) { return power[a][b]; }) - g);
        }
        db.store (20.0f * std::log10 (g), std::memory_order_relaxed);
        return g;
    }

private:
    static constexpr int kChunk = 256;
    static constexpr double kTime = 3.0, kSure = 0.4;       // s. The second is one block of the meter in BS.1770
    static constexpr double kQuiet = 1.0e-7, kAbsurd = 100.0;
    static constexpr float kLeast = 0.25f, kMost = 2.0f;

    struct Coefficients { double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0; };
    struct State { double s1 = 0, s2 = 0; };
    struct Filter { State shelf, high; };

    static double pass (State& s, const Coefficients& c, double x) noexcept
    {
        const double y = c.b0 * x + s.s1;
        s.s1 = c.b1 * x - c.a1 * y + s.s2;
        s.s2 = c.b2 * x - c.a2 * y;
        return y;
    }
    // The K-weighting. BS.1770 gives it for 48 kHz only; these are the two filters it stands for, so
    // that it is the same at every rate.
    void makeFilters()
    {
        const double k1 = std::tan (3.14159265358979 * 1681.974450955533 / fs), q1 = 0.7071752369554196, v = std::pow (10.0, 3.999843853973347 / 20.0), vb = std::pow (v, 0.4996667741545416);
        const double a = 1.0 + k1 / q1 + k1 * k1;
        highShelf = { (v + vb * k1 / q1 + k1 * k1) / a, 2.0 * (k1 * k1 - v) / a, (v - vb * k1 / q1 + k1 * k1) / a, 2.0 * (k1 * k1 - 1.0) / a, (1.0 - k1 / q1 + k1 * k1) / a };
        const double k2 = std::tan (3.14159265358979 * 38.13547087602444 / fs), q2 = 0.5003270373238773, d = 1.0 + k2 / q2 + k2 * k2;
        highPass = { 1.0, -2.0, 1.0, 2.0 * (k2 * k2 - 1.0) / d, (1.0 - k2 / q2 + k2 * k2) / d };
    }
    static double dot (const float* a, const float* b, int n) noexcept
    {
        float sum[8] = {};
        int i = 0;
        for (; i + 8 <= n; i += 8) for (int k = 0; k < 8; ++k) sum[k] += a[i + k] * b[i + k];
        double all = 0;
        for (float s : sum) all += (double) s;
        for (; i < n; ++i) all += (double) a[i] * (double) b[i];
        return all;
    }
    bool uses (int i) const noexcept
    {
        if (active.weight[(size_t) i] > 0.0f) return true;
        for (size_t o = 0; o < (size_t) kOut; ++o) if (active.heard[(size_t) i][o] != 0.0f && active.counts[o] > 0.0f) return true;
        return false;
    }
    template <typename Common> float ratio (const std::array<float, kIn>& faders, float growth, Common&& common) const noexcept
    {
        double source = 0, mix = 0;
        for (size_t i = 0; i < (size_t) kIn; ++i) source += (double) (active.weight[i] * faders[i] * faders[i]) * common (i, i);
        for (size_t o = 0; o < (size_t) kOut; ++o)
        {
            if (active.counts[o] <= 0.0f) continue;
            size_t in[kIn]; double g[kIn]; int n = 0;
            for (size_t i = 0; i < (size_t) kIn; ++i) if (active.heard[i][o] != 0.0f) { in[n] = i; g[n++] = (double) (active.heard[i][o] * faders[i]); }
            double p = 0;
            for (int a = 0; a < n; ++a)
            {
                p += g[a] * g[a] * common (in[a], in[a]);
                for (int b = 0; b < a; ++b) p += 2.0 * g[a] * g[b] * common (in[a], in[b]);
            }
            mix += (double) active.counts[o] * std::max (0.0, p) * ((active.grows >> o & 1u) != 0 ? (double) growth : 1.0);
        }
        if (! (source > 0.0)) return 1.0f;
        const double r = source / std::max (mix, 1.0e-9 * source);
        return std::fabs (r - 1.0) < 1.0e-4 ? 1.0f : std::clamp ((float) std::sqrt (r), kLeast, kMost);
    }
    void take() noexcept
    {
        if (published.pull()) waits = true;
        if (waits && published.get().plan == active.plan) { active = published.get(); waits = false; }
    }

    std::mutex mtx;
    TripleBuffer<Config> published;
    std::atomic<float> db { 0.0f };

    Config active;                                          // audio thread, all of these
    bool waits = false;                                     // there is a newer one
    std::array<Filter, kIn> filters {};
    std::array<std::vector<float>, kIn> scratch;
    std::array<std::array<double, kIn>, kIn> power {};      // of each channel, and what two have in common
    double known = 0;                                       // 0 to 1: how long there was something to hear
    Coefficients highShelf, highPass;
    double fs = 48000.0;
};
