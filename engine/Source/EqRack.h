#pragma once

#include <array>
#include <atomic>
#include <cmath>
#include "MultiBandEq.h"

//==============================================================================
// EqRack — a Global EQ (applied to every output channel) followed by an
// independent EQ per output channel. Signal chain per channel: global -> channel.
// The channel count is dynamic (follows the output device); we store up to
// kMaxChannels so per-channel EQ isn't lost when the device channel count shrinks.
// This is the per-output-channel processing bus that routing, upmix, and
// loudspeaker correction all build on.
//==============================================================================
class EqRack
{
public:
    static constexpr int kMaxChannels = MultiBandEq::kNumChannels;

    EqRack()
    {
        // Global keeps its single default band; per-channel sections start empty.
        for (auto& c : channels)
            c.setBands ({});
    }

    void prepare (double sampleRate)
    {
        global.prepare (sampleRate);
        for (auto& c : channels)
            c.prepare (sampleRate);
        trimCoeff = (float) (1.0 - std::exp (-1.0 / (0.005 * (sampleRate > 0.0 ? sampleRate : 48000.0))));
        trimNow = trimTarget();
    }

    // Attenuation that makes room for boosts, e.g. the preamp of a headphone
    // profile. -24..0 dB.
    void setTrimDb (float db) noexcept { trimDb.store (std::fmax (-24.0f, std::fmin (0.0f, db)), std::memory_order_relaxed); }
    float getTrimDb() const noexcept   { return trimDb.load (std::memory_order_relaxed); }

    void setGlobal (const std::vector<MultiBandEq::BandSetting>& b) { global.setBands (b); }
    std::vector<MultiBandEq::BandSetting> getGlobal() const        { return global.getBands(); }

    void setChannel (int ch, const std::vector<MultiBandEq::BandSetting>& b)
    {
        if (ch >= 0 && ch < kMaxChannels) channels[(size_t) ch].setBands (b);
    }
    std::vector<MultiBandEq::BandSetting> getChannel (int ch) const
    {
        return (ch >= 0 && ch < kMaxChannels) ? channels[(size_t) ch].getBands()
                                              : std::vector<MultiBandEq::BandSetting>{};
    }

    // Bypass: passes audio through untouched (Global + all per-channel EQ skipped).
    // Each band fades out, so toggling is click-free.
    void setBypass (bool b) noexcept
    {
        bypass.store (b, std::memory_order_relaxed);
        global.setBypass (b);
        for (auto& c : channels) c.setBypass (b);
    }
    bool isBypassed() const noexcept { return bypass.load (std::memory_order_relaxed); }

    void process (float* const* chans, int numChannels, int numSamples) noexcept
    {
        const float target = trimTarget();
        if (std::fabs (trimNow - target) > 0.0f)
        {
            for (int i = 0; i < numSamples; ++i)
            {
                trimNow += (target - trimNow) * trimCoeff;
                for (int c = 0; c < numChannels; ++c) if (chans[c] != nullptr) chans[c][i] *= trimNow;
            }
            if (std::fabs (target - trimNow) < 1e-5f) trimNow = target;
        }
        else if (target < 1.0f)
            for (int c = 0; c < numChannels; ++c)
                if (chans[c] != nullptr)
                    for (int i = 0; i < numSamples; ++i) chans[c][i] *= target;

        global.process (chans, numChannels, numSamples);        // all channels
        const int n = numChannels < kMaxChannels ? numChannels : kMaxChannels;
        for (int c = 0; c < n; ++c)
        {
            float* one[1] = { chans[c] };
            channels[(size_t) c].process (one, 1, numSamples);
        }
    }

private:
    float trimTarget() const noexcept { return isBypassed() ? 1.0f : std::pow (10.0f, getTrimDb() / 20.0f); }

    std::atomic<float> trimDb { 0.0f };
    float trimNow = 1.0f, trimCoeff = 0.004f;                   // audio thread
    MultiBandEq global;
    std::array<MultiBandEq, kMaxChannels> channels;
    std::atomic<bool> bypass { false };
};
