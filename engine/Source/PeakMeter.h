#pragma once

#include <algorithm>
#include <atomic>
#include <cmath>
#include <ctime>

// Seconds on a clock that only moves forward. Safe on the audio thread.
#if __APPLE__
inline double meterClock() noexcept { return (double) clock_gettime_nsec_np (CLOCK_UPTIME_RAW) * 1e-9; }
#else
inline double meterClock() noexcept { timespec t {}; clock_gettime (CLOCK_MONOTONIC, &t); return (double) t.tv_sec + 1e-9 * (double) t.tv_nsec; }
#endif

// A peak meter rises at once and falls by 58 dB a second. The fall depends on time only,
// not on the buffer size or on how often somebody looks, so a reader that comes by 25
// times a second still sees every peak.
struct PeakMeter
{
    static constexpr double fallSeconds = 0.15;     // time constant
    static constexpr float  nothing = 1.0e-5f;      // -100 dBFS and below reads as 0

    void push (float peak, double now) noexcept
    {
        top.store (std::max (peak, read (now)), std::memory_order_relaxed);
        at.store (now, std::memory_order_relaxed);
    }
    float read (double now) const noexcept
    {
        const double age = std::max (0.0, now - at.load (std::memory_order_relaxed));
        const float v = top.load (std::memory_order_relaxed) * (float) std::exp (-age / fallSeconds);
        return v > nothing ? v : 0.0f;
    }

private:
    std::atomic<float>  top { 0.0f };
    std::atomic<double> at  { 0.0 };
};
