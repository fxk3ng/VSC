#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include "OutputPatch.h"

//==============================================================================
// SpeakerNoise: a short noise from one loudspeaker, to find out which one it is. All
// else is silent meanwhile. It is added to the channels of the output, so that one of
// several subwoofers can be found, too. The next one waits until the one before has faded.
//==============================================================================
class SpeakerNoise
{
public:
    static constexpr int kMax = OutputPatch::kMaxBus;

    // Any thread. gain: how loud on each channel. low: for a subwoofer.
    void play (const std::array<float, kMax>& gains, bool bass)
    {
        for (size_t o = 0; o < gains.size(); ++o) gain[o].store (gains[o], std::memory_order_relaxed);
        wanted.store (bass ? 2 : 1, std::memory_order_release);
    }

    void prepare (double sampleRate) { fs = sampleRate > 0.0 ? sampleRate : 48000.0; glide = (float) (1.0 - std::exp (-1.0 / (0.01 * fs))); left = 0; level = 0; program = 1.0f; }

    // Audio thread.
    void skip() noexcept { left = 0; level = 0; wanted.store (0); }
    void process (float* const* out, int numOut, int n) noexcept
    {
        bool next = wanted.load (std::memory_order_relaxed) != 0;
        if (next && level <= 0.0f)
        {
            low = wanted.exchange (0, std::memory_order_acquire) == 2; next = false;
            left = total(); f1 = f2 = {};
            for (size_t o = 0; o < g.size(); ++o) g[o] = gain[o].load (std::memory_order_relaxed);
        }
        if (left == 0 && program == 1.0f) return;
        const int edge = (int) (0.05 * fs), begin = total() - edge;
        const float step = 1.0f / (float) edge, a = coefficient (low ? 60.0f : 1500.0f), b = coefficient (low ? 60.0f : 300.0f);
        for (int i = 0; i < n; ++i)
        {
            program += ((left > 0 ? 0.0f : 1.0f) - program) * glide;
            float noise = 0;
            if (left > 0)
            {
                random ^= random << 13; random ^= random >> 17; random ^= random << 5;
                float x = (float) (int) random * 4.6566e-10f, lo, hi;
                split (f1, x, a, lo, hi); split (f2, lo, b, lo, hi);
                level = std::clamp (level + (left <= begin && left > edge && ! next ? step : -step), 0.0f, 1.0f);
                noise = level * (low ? 1.2f * lo : 0.25f * hi);
                if (--left == 0) level = 0;
            }
            for (int o = 0; o < std::min (numOut, kMax); ++o)
                if (out[o] != nullptr) out[o][i] = program * out[o][i] + g[(size_t) o] * noise;
        }
        if (left == 0 && 1.0f - program < 1.0e-5f) program = 1.0f;
    }

private:
    struct Filter { float s1 = 0, s2 = 0; };
    float coefficient (float hz) const noexcept { return std::tan (3.14159265f * hz / (float) fs); }
    static void split (Filter& f, float x, float k, float& lo, float& hi) noexcept
    {
        hi = (x - (1.41421356f + k) * f.s1 - f.s2) / (1.0f + 1.41421356f * k + k * k);
        const float b = k * hi + f.s1;
        f.s1 = k * hi + b;
        lo = k * b + f.s2;
        f.s2 = k * b + lo;
    }
    int total() const noexcept { return (int) (1.2 * fs); }

    std::array<std::atomic<float>, kMax> gain {};
    std::atomic<int> wanted { 0 };
    std::array<float, kMax> g {};                           // audio thread, all of these
    Filter f1, f2;
    bool low = false;
    int left = 0;
    float level = 0, program = 1.0f, glide = 0.002f;
    unsigned random = 1;
    double fs = 48000.0;
};
