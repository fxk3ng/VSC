#pragma once

#include <array>
#include <atomic>
#include <mutex>
#include <vector>
#include "Biquad.h"
#include "TripleBuffer.h"

//==============================================================================
// MultiBandEq — up to kMaxBands parametric bands, stereo. Lock-free and
// allocation-free on the audio thread: the control thread publishes the band
// settings through a triple buffer and the audio thread glides towards them, so
// no change clicks:
//   - frequency, gain, Q and LFO depth are smoothed (~8 ms), with coefficients
//     recomputed every 32 samples and interpolated in between;
//   - switching a band on/off, deleting it, changing its type or bypassing the EQ
//     fades that band between dry and filtered (15 ms). A band that starts from
//     silence always starts with cleared filter state.
// DSP is dependency-free (see Biquad.h) so it can move into a standalone AU later.
//==============================================================================
class MultiBandEq
{
public:
    static constexpr int kMaxBands = 16;
    static constexpr int kNumChannels = 16;  // 7.1 with several subwoofers

    struct BandSetting
    {
        bool  enabled = true;
        int   type = (int) vsc::FilterType::Peaking;
        float frequency = 1000.0f;
        float gainDb = 0.0f;
        float q = 1.0f;
        // Frequency LFO: sweeps the centre frequency by ±lfoDepth octaves at
        // lfoRateHz. Off by default so existing behaviour is unchanged.
        bool  lfoOn = false;
        float lfoRateHz = 1.0f;
        float lfoDepth = 0.5f;                       // octaves
        int   lfoShape = (int) vsc::LfoShape::Sine;
    };

    void prepare (double sampleRate);

    // --- Control thread (server) ---
    void setBands (const std::vector<BandSetting>& bands);
    std::vector<BandSetting> getBands() const;
    void setBypass (bool b) noexcept { bypass.store (b, std::memory_order_relaxed); }

    // --- Audio thread ---
    void process (float* const* channels, int numChannels, int numSamples) noexcept;

private:
    struct Params { std::array<BandSetting, kMaxBands> bands; int count = 0; };

    // Everything the audio thread keeps per band.
    struct Voice
    {
        BandSetting target;
        bool   wanted = false;               // target exists and is enabled
        vsc::FilterType type = vsc::FilterType::Peaking;
        double logF = 0.0, gain = 0.0, q = 1.0, depth = 0.0;   // smoothed
        double mix = 0.0;                    // 0 = dry, 1 = filtered
        bool   settled = true;
        float  lfoPhase = 0.0f;              // [0, 1), persists across changes
        vsc::Coeffs coeffs;
        vsc::BiquadState state[kNumChannels];
    };

    void takeTargets() noexcept;             // copy published settings into the voices
    void snap (Voice&) noexcept;             // jump to the target, clear state
    void processVoice (Voice&, float* const* channels, int nCh, int numSamples, bool bypassed) noexcept;

    double fs = 48000.0;
    TripleBuffer<Params> published;
    std::atomic<bool> bypass { false };
    Voice voices[kMaxBands];                 // audio thread

    // control-thread-owned copy for GET (guarded by a mutex used only off the audio thread)
    mutable std::mutex controlMutex;
    std::vector<BandSetting> currentBands { { true, (int) vsc::FilterType::Peaking, 1000.0f, 0.0f, 1.0f } };
};
