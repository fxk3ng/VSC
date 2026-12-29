#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <mutex>
#include "TripleBuffer.h"

//==============================================================================
// BassManager: the crossover between loudspeakers and subwoofers. It sits between the
// signals (made by the upmix, or as they come from the apps) and SignalPatch, which
// brings the one signal "Sub" to any number of subwoofers.
//
// Each loudspeaker has its own frequency. What is below goes to the subwoofers, with a
// Linkwitz-Riley filter of 4th order: both parts have the same phase at every frequency
// and add up to the full level. 0 Hz: full range, nothing is taken from it.
// What the source itself has for the subwoofer (LFE) is recorded 10 dB lower than it is
// meant to be heard (ITU-R BS.775), so `lfe` is usually 10 dB. It is kept below 120 Hz.
//==============================================================================
class BassManager
{
public:
    static constexpr int kSignals = 16, kSub = 3;           // the order of Upmix::Shape

    struct Settings
    {
        std::array<float, kSignals> cut {};                 // Hz, 0 = full range
        std::array<float, kSignals> weight;                 // of its bass in the subwoofer
        float lfe = 1.0f;
        Settings() { weight.fill (1.0f); }
    };

    void set (const Settings& s) { const std::lock_guard<std::mutex> lk (mtx); published.write (s); }   // any thread but the audio thread

    void prepare (double sampleRate)                        // while no callback runs
    {
        fs = sampleRate > 0.0 ? sampleRate : 48000.0;
        glide = (float) (1.0 - std::exp (-1.0 / (0.01 * fs)));
        start();
    }

    // Audio thread, while the output is silent: nothing to glide from.
    void start() noexcept
    {
        published.pull();
        const auto& s = published.get();
        for (size_t c = 0; c < (size_t) kSignals; ++c)
        {
            band[c] = {};
            band[c].hz = s.cut[c] > 0.0f ? limit (s.cut[c]) : 80.0f;
            band[c].mix = s.cut[c] > 0.0f ? 1.0f : 0.0f;
        }
        band[kSub].hz = 120.0f;
        lfe = s.lfe; weight = s.weight;
    }

    // signals: null where there is none. The one for the subwoofer has to be there. split:
    // false if no subwoofer is connected. Its signal can be listened to all the same, but the
    // loudspeakers keep their bass.
    void process (float* const* signals, int numSignals, int n, bool split_) noexcept
    {
        published.pull();
        const auto& s = published.get();
        numSignals = std::min (numSignals, kSignals);
        if (numSignals <= kSub || signals[kSub] == nullptr) return;
        float* const bass = signals[kSub];

        {
            auto& b = band[kSub];
            const Gains k (b.hz, fs);
            for (int i = 0; i < n; ++i)
            {
                lfe += (s.lfe - lfe) * glide;
                float lo, hi;
                split (b.first, bass[i], k, lo, hi); split (b.low, lo, k, lo, hi);
                bass[i] = lfe * lo;
            }
        }
        for (int c = 0; c < numSignals; ++c)
        {
            if (c == kSub || signals[c] == nullptr) continue;
            auto& b = band[(size_t) c];
            const bool on = s.cut[(size_t) c] > 0.0f;
            const float to = on ? 1.0f : 0.0f, w = s.weight[(size_t) c], want = on ? limit (s.cut[(size_t) c]) : b.hz;
            if (b.mix == 0.0f)
            {
                if (! on) { weight[(size_t) c] = w; continue; }
                b.first = b.low = b.high = {}; b.hz = want;
            }
            Gains k (b.hz, fs);
            float* const x = signals[c];
            float& m = b.mix; float& g = weight[(size_t) c];
            for (int i = 0; i < n; ++i)
            {
                if ((i & 15) == 0 && std::fabs (b.hz - want) > 0.0f)           // a step of the frequency every 16 samples
                {
                    b.hz += (want - b.hz) * std::min (1.0f, 16.0f * 0.3f * glide);
                    if (std::fabs (b.hz - want) < 0.01f) b.hz = want;
                    k = Gains (b.hz, fs);
                }
                m += (to - m) * glide; g += (w - g) * glide;
                float lo, hi, none;
                split (b.first, x[i], k, lo, hi);
                split (b.low, lo, k, lo, none); split (b.high, hi, k, none, hi);
                bass[i] += m * g * lo;
                if (split_) x[i] += m * (hi - x[i]);
            }
            if (std::fabs (to - m) < 1.0e-5f) m = to;
        }
    }

private:
    struct Filter { float s1 = 0, s2 = 0; };                // state-variable filter, Butterworth
    struct Band { Filter first, low, high; float hz = 80, mix = 0; };
    struct Gains
    {
        Gains (float hz, double rate) : g (std::tan (3.14159265f * hz / (float) rate)), h (1.0f / (1.0f + 1.41421356f * g + g * g)) {}
        float g, h;
    };
    // Topology-preserving, so its frequency may change while it runs. Returns low and high.
    static void split (Filter& f, float x, const Gains& k, float& low, float& high) noexcept
    {
        high = (x - (1.41421356f + k.g) * f.s1 - f.s2) * k.h;
        const float b = k.g * high + f.s1;
        f.s1 = k.g * high + b;
        low = k.g * b + f.s2;
        f.s2 = k.g * b + low;
    }
    static float limit (float hz) noexcept { return std::clamp (hz, 30.0f, 250.0f); }

    std::mutex mtx;
    TripleBuffer<Settings> published;
    std::array<Band, kSignals> band;                        // audio thread, all of these
    std::array<float, kSignals> weight {};
    float lfe = 1.0f, glide = 0.002f;
    double fs = 48000.0;
};
