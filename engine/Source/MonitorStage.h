#pragma once

#include <atomic>
#include <cmath>

//==============================================================================
// MonitorStage — Mono / Dim / Mute on the output bus. Every switch glides (~5 ms)
// so none of them clicks. Mono folds channels 1/2, of `front` if that is given (in
// front of the upmix, which then sends it all to the centre); Dim is -20 dB; Mute wins.
//==============================================================================
class MonitorStage
{
public:
    std::atomic<bool> mono { false }, dim { false }, mute { false };

    void prepare (double sampleRate)
    {
        const double fs = sampleRate > 0.0 ? sampleRate : 48000.0;
        coeff = (float) (1.0 - std::exp (-1.0 / (0.005 * fs)));
        gain = targetGain(); fold = targetFold();
    }

    void process (float* const* bus, int numChannels, int numSamples) noexcept { level (bus, numChannels, numSamples, bus, numChannels); }
    void foldFront (float* const* front, int numSamples) noexcept { level (nullptr, 0, numSamples, front, 2); }
    void levelOnly (float* const* bus, int numChannels, int numSamples) noexcept { level (bus, numChannels, numSamples, nullptr, 0); }

private:
    void level (float* const* bus, int numChannels, int numSamples, float* const* front, int numFront) noexcept
    {
        const float g1 = bus != nullptr ? targetGain() : gain, f1 = front != nullptr ? targetFold() : fold;
        if (gain == 1.0f && g1 == 1.0f && fold == 0.0f && f1 == 0.0f) return;

        const bool pair = numFront >= 2 && front[0] != nullptr && front[1] != nullptr;
        for (int i = 0; i < numSamples; ++i)
        {
            gain += (g1 - gain) * coeff;
            fold += (f1 - fold) * coeff;
            if (pair)
            {
                const float mid = 0.5f * (front[0][i] + front[1][i]);
                front[0][i] += fold * (mid - front[0][i]);
                front[1][i] += fold * (mid - front[1][i]);
            }
            for (int c = 0; c < numChannels; ++c)
                if (bus[c] != nullptr) bus[c][i] *= gain;
        }
        if (std::fabs (g1 - gain) < 1e-5f) gain = g1;    // land exactly: mute is true silence
        if (std::fabs (f1 - fold) < 1e-5f) fold = f1;
    }

    float targetGain() const noexcept
    {
        return mute.load (std::memory_order_relaxed) ? 0.0f : (dim.load (std::memory_order_relaxed) ? 0.1f : 1.0f);
    }
    float targetFold() const noexcept { return mono.load (std::memory_order_relaxed) ? 1.0f : 0.0f; }

    float coeff = 0.004f, gain = 1.0f, fold = 0.0f;
};
