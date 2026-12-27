#pragma once

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <vector>

//==============================================================================
// StereoRing — carries one app's audio from its tap to the mixer. Lock-free, one
// producer (the tap's IOProc) and one consumer (the virtual device's callback).
//
// A cushion of kPrime samples absorbs jitter. If the delay has grown, because one
// side stalled for a moment, the consumer notices that it never needs the extra
// samples and skips them with a crossfade. Every start and stop is faded.
//==============================================================================
struct StereoRing
{
    static constexpr uint32_t kSize = 16384;      // power of two
    static constexpr uint32_t kPrime = 1024;      // cushion, ~21 ms at 48 kHz
    static constexpr uint32_t kTooFull = 1536;    // unused samples left after every read ...
    static constexpr uint32_t kTrimTo = 768;      // ... are cut down to this ...
    static constexpr uint32_t kWindow = 48000;    // ... after watching this many samples
    static constexpr int kFade = 128;

    StereoRing() : L (kSize, 0.0f), R (kSize, 0.0f) {}

    // Control side: forget what is in the ring, play only what is pushed from now
    // on. Safe while both other sides are running.
    void restart()
    {
        startPos.store (w.load (std::memory_order_acquire), std::memory_order_relaxed);
        restartRequest.store (true, std::memory_order_release);
    }

    // Producer
    void push (const float* l, const float* r, int n) noexcept
    {
        const uint32_t W = w.load (std::memory_order_relaxed);
        const uint32_t space = kSize - (W - rd.load (std::memory_order_acquire));
        const uint32_t count = std::min ((uint32_t) std::max (0, n), space);   // full: drop the rest
        for (uint32_t i = 0; i < count; ++i)
        {
            L[(W + i) & (kSize - 1)] = l[i];
            R[(W + i) & (kSize - 1)] = r[i];
        }
        w.store (W + count, std::memory_order_release);
    }

    // Consumer: add n samples to the outputs.
    void popAdd (float* oL, float* oR, int n) noexcept
    {
        uint32_t pos = rd.load (std::memory_order_relaxed);
        const bool restarted = restartRequest.exchange (false, std::memory_order_acquire);
        const uint32_t W = w.load (std::memory_order_acquire);
        if (restarted)
        {
            const uint32_t s = startPos.load (std::memory_order_relaxed);
            pos = W - s > kPrime ? W - kPrime : s;
            primed = false;
        }

        uint32_t avail = W - pos;
        bool fadeIn = false;
        if (! primed)
        {
            if (avail < std::max (kPrime, (uint32_t) n)) { rd.store (pos, std::memory_order_release); return; }
            primed = fadeIn = true;
            lowest = kSize; watched = 0;
        }

        const int count = (int) std::min (avail, (uint32_t) n);
        const bool fadeOut = count < n;                          // ran empty: end softly, prime again
        const int fade = std::min (kFade, count);

        uint32_t skip = 0;
        if (! fadeIn && ! fadeOut)
        {
            lowest = std::min (lowest, avail - (uint32_t) n);
            watched += (uint32_t) n;
            if (watched >= kWindow)
            {
                if (lowest > kTooFull) skip = lowest - kTrimTo;
                lowest = kSize; watched = 0;
            }
        }

        for (int i = 0; i < count; ++i)
        {
            const uint32_t a = (pos + (uint32_t) i) & (kSize - 1);
            float l = L[a], r = R[a];
            if (skip != 0)
            {
                const uint32_t b = (pos + skip + (uint32_t) i) & (kSize - 1);
                const float x = (float) (i + 1) / (float) count;
                l += x * (L[b] - l);
                r += x * (R[b] - r);
            }
            float g = 1.0f;
            if (fadeIn  && i < fade)          g = (float) (i + 1) / (float) (fade + 1);
            if (fadeOut && i >= count - fade) g = std::min (g, (float) (count - i) / (float) (fade + 1));
            oL[i] += g * l;
            oR[i] += g * r;
        }
        if (fadeOut) primed = false;
        rd.store (pos + skip + (uint32_t) count, std::memory_order_release);
    }

    uint32_t fill() const { return w.load (std::memory_order_acquire) - rd.load (std::memory_order_acquire); }

private:
    std::vector<float> L, R;
    std::atomic<uint32_t> w { 0 }, rd { 0 }, startPos { 0 };     // free-running positions
    std::atomic<bool> restartRequest { false };
    bool primed = false;                                         // consumer only, as are:
    uint32_t lowest = kSize, watched = 0;
};
