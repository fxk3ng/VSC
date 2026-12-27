#pragma once

#include <array>
#include <atomic>
#include <cmath>
#include <memory>
#include <vector>
#include <juce_dsp/juce_dsp.h>
#include "Biquad.h"

//==============================================================================
// FeedbackGuard - protects the physical output from acoustic feedback (the
// Larsen "howl" when a mic hears its own speaker) without blocking legitimate
// mic->speaker routing, and keeps the output below full scale.
//
//   1. Howl detector (FFT, one frame every ~21 ms at any sample rate). It only
//      listens while it is ARMED, i.e. while some microphone on this Mac is in
//      use: without one there cannot be acoustic feedback. A howl is a dominant
//      spectral peak that stays on one frequency AND either builds up over
//      several frames, or is steady and very loud. A steady test tone or a held
//      note does neither, so it passes untouched.
//
//   2. Adaptive notch plus a broadband duck while a howl is active. The notch
//      removes the howl and leaves speech intact; both relax once it is gone.
//
//   3. Peak limiter (always on while enabled). Zero latency: the gain drops
//      instantly, is HELD for longer than half a period of 20 Hz and only then
//      recovers slowly. Because the gain does not move within a cycle, steady
//      bass is turned down instead of being distorted.
//
// All output channels get the same gain, so the stereo/surround image is kept.
// process() is allocation-free. prepare() must run while the device is stopped.
//==============================================================================
class FeedbackGuard
{
public:
    static constexpr int   kMaxChannels = 16;
    static constexpr float kCeiling     = 0.9661f;         // -0.3 dBFS

    void prepare (double sampleRate)
    {
        fs = sampleRate > 0 ? sampleRate : 48000.0;

        // Same frame length in time at every rate, so the thresholds below hold.
        const int order = fs > 100000.0 ? 12 : (fs > 50000.0 ? 11 : 10);
        fftSize = 1 << order;
        fft = std::make_unique<juce::dsp::FFT> (order);
        fftIn.assign ((size_t) fftSize, 0.0f);
        fftData.assign ((size_t) (2 * fftSize), 0.0f);
        window.resize ((size_t) fftSize);
        for (int i = 0; i < fftSize; ++i)
            window[(size_t) i] = 0.5f - 0.5f * std::cos (6.28318530717958648f * (float) i / (float) (fftSize - 1));

        duckDown  = onePole (0.001);
        duckUp    = onePole (0.035);
        limRise   = onePole (0.150);
        holdLen   = (int) (0.030 * fs);
        notchStep = (float) (1.0 / (0.005 * fs));

        for (auto& s : notchState) s.reset();
        fftPos = 0; curRed = 1.0f; limGain = 1.0f; hold = 0; notchMix = 0.0f;
        howling = false; resetTracking();
        active.store (false); frequencyHz.store (0.0f); reductionDb.store (0.0f);
    }

    void setEnabled (bool e) { enabled.store (e); }
    bool isEnabled() const   { return enabled.load(); }

    // Control thread: is any microphone in use? See the class comment.
    void setArmed (bool a) { armed.store (a, std::memory_order_relaxed); }
    bool isArmed() const   { return armed.load (std::memory_order_relaxed); }

    // GUI status.
    bool  isActive() const     { return active.load(); }
    float getFrequency() const { return frequencyHz.load(); }
    float getReductionDb() const { return reductionDb.load(); }

    // Last stage of the output callback: analyses the first two channels, then
    // applies notch, limiter and duck to all channels in place.
    void process (float* const* bus, int numChannels, int n) noexcept
    {
        const int nc = numChannels < kMaxChannels ? numChannels : kMaxChannels;
        if (! enabled.load (std::memory_order_relaxed) || nc < 1 || bus[0] == nullptr || fft == nullptr)
        {
            if (active.load()) { release(); }
            reductionDb.store (0.0f);
            curRed = 1.0f; limGain = 1.0f; hold = 0; notchMix = 0.0f; fftPos = 0; resetTracking();
            return;
        }
        const bool listen = isArmed();
        if (! listen && howling) release();
        if (! listen) { fftPos = 0; resetTracking(); }

        const float* second = nc > 1 && bus[1] != nullptr ? bus[1] : bus[0];
        float lowest = 1.0f;

        for (int i = 0; i < n; ++i)
        {
            if (listen)
            {
                fftIn[(size_t) fftPos] = 0.5f * (bus[0][i] + second[i]);
                if (++fftPos == fftSize) { analyseFrame(); fftPos = 0; }
            }

            // --- notch, faded in and out ---------------------------------------
            notchMix = howling ? std::fmin (1.0f, notchMix + notchStep)
                               : std::fmax (0.0f, notchMix - notchStep);
            float peak = 0.0f;
            for (int c = 0; c < nc; ++c)
            {
                if (bus[c] == nullptr) continue;
                float& x = bus[c][i];
                if (notchMix > 0.0f) x += notchMix * (notchState[c].process (x, notchCoeffs) - x);
                peak = std::fmax (peak, std::fabs (x));
            }

            // --- limiter: instant attack, hold, slow release --------------------
            const float need = peak > kCeiling ? kCeiling / peak : 1.0f;
            if (need <= limGain)  { limGain = need; if (need < 1.0f) hold = holdLen; }
            else if (hold > 0)    { --hold; }
            else                  { limGain = std::fmin (need, limGain + (1.0f - limGain) * limRise);
                                    if (limGain > 0.99999f) limGain = 1.0f; }

            // --- broadband duck while howling: fast down, slow up ---------------
            const float duckTarget = howling ? kDuck : 1.0f;
            curRed += (duckTarget - curRed) * (duckTarget < curRed ? duckDown : duckUp);
            if (std::fabs (duckTarget - curRed) < 1e-5f) curRed = duckTarget;

            const float g = limGain * curRed;
            lowest = std::fmin (lowest, g);
            if (g < 1.0f)
                for (int c = 0; c < nc; ++c)
                    if (bus[c] != nullptr) bus[c][i] *= g;
        }

        reductionDb.store (lowest < 0.999f ? 20.0f * std::log10 (std::fmax (1e-4f, lowest)) : 0.0f);
    }

private:
    static constexpr float kDuck        = 0.5f;    // -6 dB broadband while howling
    // Detection thresholds. Times are in frames of ~21 ms.
    static constexpr float kTonalOn     = 40.0f;   // peak/mean power to call it a tone
    static constexpr float kTonalOff    = 12.0f;   // hysteresis: below this it is gone
    static constexpr int   kPersistOn   = 6;       // frames locked to one bin (~128 ms)
    static constexpr int   kQuietOff    = 24;      // frames without the tone before releasing (~0.5 s)
    static constexpr float kLevelOn     = 0.06f;   // RMS gate: only protect when loud enough
    static constexpr float kGrowth      = 4.0f;    // peak power rise while locked (+6 dB)
    static constexpr int   kRisingOn    = 3;       // ...spread over at least this many frames
    static constexpr float kLoudRms     = 0.25f;   // -12 dBFS: steady and loud
    static constexpr int   kLoudFrames  = 47;      // ...for a second

    float onePole (double seconds) const { return (float) (1.0 - std::exp (-1.0 / (seconds * fs))); }

    void resetTracking() noexcept
    {
        persist = 0; lastPeakBin = -1; quietFrames = 0; rising = 0; loudFrames = 0;
        lockPower = 0.0f; lastPower = 0.0f;
    }

    float power (int b) const noexcept
    {
        const float re = fftData[(size_t) (2 * b)], im = fftData[(size_t) (2 * b) + 1];
        return re * re + im * im;
    }

    void analyseFrame() noexcept
    {
        float sq = 0.0f;
        for (int i = 0; i < fftSize; ++i)
        {
            const float x = fftIn[(size_t) i];
            sq += x * x;
            fftData[(size_t) (2 * i)]     = x * window[(size_t) i];
            fftData[(size_t) (2 * i) + 1] = 0.0f;
        }
        const float rms = std::sqrt (sq / (float) fftSize);
        fft->perform (reinterpret_cast<juce::dsp::Complex<float>*> (fftData.data()),
                      reinterpret_cast<juce::dsp::Complex<float>*> (fftData.data()), false);

        // Power over the useful band; the lowest bins are DC and rumble. The upper
        // limit is a fixed frequency so "mean" means the same at every rate.
        const int loBin = 3;
        const int nBins = std::min (fftSize / 2, (int) (22000.0 * fftSize / fs));
        float sum = 0.0f, peakPow = 0.0f;
        int peakBin = loBin;
        for (int b = loBin; b < nBins; ++b)
        {
            const float p = power (b);
            sum += p;
            if (p > peakPow) { peakPow = p; peakBin = b; }
        }
        const float mean  = sum / (float) std::max (1, nBins - loBin);
        const float tonal = mean > 1e-12f ? peakPow / mean : 0.0f;

        // A played note carries energy at twice its frequency; a howl does not,
        // even when it clips, because symmetric clipping only adds odd harmonics.
        float octave = 0.0f;
        for (int b = 2 * peakBin - 1; b <= 2 * peakBin + 1; ++b)
            if (b < nBins) octave = std::fmax (octave, power (b));
        const bool harmonic = peakPow > 0.0f && octave / peakPow > 0.005f;   // -23 dB

        // Follow one tone from frame to frame, and whether it is building up.
        if (tonal > kTonalOff && std::abs (peakBin - lastPeakBin) <= 1)
        {
            ++persist;
            if (peakPow > lastPower * 1.05f) ++rising;
            loudFrames = rms > kLoudRms ? loudFrames + 1 : 0;
        }
        else
        {
            persist = 0; rising = 0; loudFrames = 0; lockPower = peakPow;
        }
        // The first frame of a lock may be only partly filled by the tone. Start
        // measuring growth from the second one, so a sudden tone is not "growth".
        if (persist == 1) { lockPower = peakPow; rising = 0; }
        lastPower = peakPow;
        lastPeakBin = peakBin;

        const bool building = rising >= kRisingOn && peakPow > lockPower * kGrowth;
        const bool loud     = loudFrames >= kLoudFrames;
        const bool isHowl   = tonal > kTonalOn && persist >= kPersistOn && rms > kLevelOn
                              && ! harmonic && (building || loud);
        if (! howling)
        {
            if (isHowl) engage (peakBin);
        }
        else if (tonal > kTonalOff && rms > 0.1f * kLevelOn)
        {
            quietFrames = 0;
            if (std::abs (peakBin - notchBin) > 2 && isHowl) engage (peakBin);
        }
        else if (++quietFrames >= kQuietOff)
        {
            release();
        }
    }

    void engage (int bin) noexcept
    {
        const float freq = (float) bin * (float) fs / (float) fftSize;
        notchBin = bin;
        // A deep narrow dip rather than a true null keeps the filter well-behaved.
        notchCoeffs = vsc::computeCoeffs (vsc::FilterType::Peaking, freq, -18.0, 8.0, fs);
        if (notchMix <= 0.0f) for (auto& s : notchState) s.reset();
        howling = true;
        quietFrames = 0;
        active.store (true);
        frequencyHz.store (freq);
    }

    void release() noexcept
    {
        howling = false;
        active.store (false);
        frequencyHz.store (0.0f);
        resetTracking();
    }

    double fs = 48000.0;

    // detector
    int fftSize = 1024;
    std::unique_ptr<juce::dsp::FFT> fft;
    std::vector<float> fftIn, fftData, window;
    int   fftPos = 0;
    int   persist = 0, lastPeakBin = -1, quietFrames = 0, rising = 0, loudFrames = 0;
    float lockPower = 0.0f, lastPower = 0.0f;

    // response
    bool  howling = false;
    int   notchBin = -1;
    float notchMix = 0.0f, notchStep = 0.004f;
    vsc::Coeffs notchCoeffs;
    vsc::BiquadState notchState[kMaxChannels];
    float curRed = 1.0f, duckDown = 0.02f, duckUp = 0.0006f;
    float limGain = 1.0f, limRise = 0.00014f;
    int   hold = 0, holdLen = 1440;

    // published
    std::atomic<bool>  enabled { true };
    std::atomic<bool>  armed { false };
    std::atomic<bool>  active { false };
    std::atomic<float> frequencyHz { 0.0f };
    std::atomic<float> reductionDb { 0.0f };
};
