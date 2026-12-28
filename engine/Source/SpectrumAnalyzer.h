#pragma once

#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <vector>
#include <juce_dsp/juce_dsp.h>

//==============================================================================
// SpectrumAnalyzer — real-time magnitude spectrum for the UI backdrop. The audio
// thread pushes mono samples into a lock-free ring (single producer, wait-free);
// a background worker windows the latest FFT frame, transforms it (juce::dsp::FFT),
// reduces it to kNumPoints log-spaced dBFS values, applies fast-attack/slow-decay
// smoothing, and publishes under a mutex used only off the audio thread.
//
// It only works while somebody looks: the worker sleeps when the result has not
// been fetched for a while.
//==============================================================================
class SpectrumAnalyzer
{
public:
    // A small FFT is enough: the log-spaced reduction interpolates + smooths, so
    // the display is smooth without paying for high spectral resolution we don't
    // need for a visualization (and this keeps the 4 analyzers cheap).
    static constexpr int kFftOrder  = 12;              // 4096-point FFT
    static constexpr int kFftSize   = 1 << kFftOrder;
    static constexpr int kRing      = kFftSize * 2;    // power of two
    static constexpr int kNumPoints = 256;             // log-spaced output points
    static constexpr float kMinF = 20.0f, kMaxF = 20000.0f;

    SpectrumAnalyzer();
    ~SpectrumAnalyzer();

    void prepare (double sampleRate);
    void start();
    void stop();

    inline void pushSample (float mono) noexcept
    {
        ring[writePos.load (std::memory_order_relaxed) & (kRing - 1)] = mono;
        writePos.fetch_add (1, std::memory_order_relaxed);
    }

    std::vector<float> getMagnitudesDb();        // kNumPoints, dBFS; the floor right after a pause
    bool isAsleep() const { return asleep.load(); }

    static constexpr float kFloorDb = -180.0f;
    static constexpr double kSleepAfter = 2.0;   // seconds

private:
    void workerLoop();
    void computeFrame();

    double fs = 48000.0;

    std::array<float, kRing> ring {};
    std::atomic<uint32_t> writePos { 0 };

    juce::dsp::FFT fft { kFftOrder };
    std::array<float, kFftSize> hann;
    std::array<float, kFftSize * 2> fftBuf {};        // juce needs 2*size
    // Fractional FFT-bin position for each log-spaced point + its band edges.
    std::array<float, kNumPoints> centerBin {}, loBin {}, hiBin {};

    std::mutex mutex;                              // guards the next three
    std::condition_variable wake;
    std::vector<float> published;                  // smoothed dBFS
    std::chrono::steady_clock::time_point fetchedAt {};
    std::atomic<bool> asleep { false };

    std::thread worker;
    std::atomic<bool> running { false };
};
