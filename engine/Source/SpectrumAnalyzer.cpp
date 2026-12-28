#include "SpectrumAnalyzer.h"
#include <chrono>
#include <cmath>

SpectrumAnalyzer::SpectrumAnalyzer()
    : published (kNumPoints, kFloorDb)
{
    // Hann window.
    for (int n = 0; n < kFftSize; ++n)
        hann[(size_t) n] = 0.5f * (1.0f - std::cos (2.0f * juce::MathConstants<float>::pi * (float) n / (float) (kFftSize - 1)));
}

SpectrumAnalyzer::~SpectrumAnalyzer()
{
    stop();
}

void SpectrumAnalyzer::prepare (double sampleRate)
{
    fs = sampleRate > 0.0 ? sampleRate : 48000.0;
    // Precompute the (fractional) FFT-bin position of each log-spaced point and
    // its band edges (geometric midpoints to the neighbours).
    const double ratio = (double) kMaxF / kMinF;
    const double toBin = kFftSize / fs;
    for (int i = 0; i < kNumPoints; ++i)
    {
        const double t = (double) i / (kNumPoints - 1);
        const double fC = kMinF * std::pow (ratio, t);
        const double fLo = kMinF * std::pow (ratio, t - 0.5 / (kNumPoints - 1));
        const double fHi = kMinF * std::pow (ratio, t + 0.5 / (kNumPoints - 1));
        centerBin[(size_t) i] = (float) (fC  * toBin);
        loBin[(size_t) i]     = (float) (fLo * toBin);
        hiBin[(size_t) i]     = (float) (fHi * toBin);
    }
}

void SpectrumAnalyzer::start()
{
    if (running.exchange (true)) return;
    worker = std::thread ([this] { workerLoop(); });
}

void SpectrumAnalyzer::stop()
{
    if (! running.exchange (false)) return;
    { const std::lock_guard<std::mutex> lock (mutex); }       // the worker is either waiting or will look at `running`
    wake.notify_all();
    if (worker.joinable()) worker.join();
}

void SpectrumAnalyzer::workerLoop()
{
    const auto watched = [this]
    {
        return std::chrono::duration<double> (std::chrono::steady_clock::now() - fetchedAt).count() < kSleepAfter;
    };
    while (running.load())
    {
        {
            std::unique_lock<std::mutex> lock (mutex);
            if (! watched())
            {
                std::fill (published.begin(), published.end(), kFloorDb);     // not a picture from before the pause
                asleep = true;
                wake.wait (lock, [&] { return ! running.load() || watched(); });
                asleep = false;
                continue;
            }
        }
        computeFrame();
        std::this_thread::sleep_for (std::chrono::milliseconds (33));  // ~30 fps
    }
}

void SpectrumAnalyzer::computeFrame()
{
    // Snapshot the latest kFftSize samples ending at the current write position.
    const uint32_t wp = writePos.load (std::memory_order_acquire);
    for (int n = 0; n < kFftSize; ++n)
    {
        const uint32_t idx = (wp - (uint32_t) kFftSize + (uint32_t) n) & (kRing - 1);
        fftBuf[(size_t) n] = ring[idx] * hann[(size_t) n];
    }
    std::fill (fftBuf.begin() + kFftSize, fftBuf.end(), 0.0f);

    fft.performFrequencyOnlyForwardTransform (fftBuf.data());  // magnitudes in [0..kFftSize/2]

    // Reduce to log-spaced points → dBFS. Where a point's band spans several FFT
    // bins (high freq) take the max (keeps peaks); where it is sub-bin (low freq)
    // linearly interpolate the magnitude so the curve is smooth, not a staircase.
    // Coherent-gain normalisation: a full-scale sine reads ~0 dBFS.
    const float norm = 1.0f / (kFftSize * 0.25f);
    const int maxBin = kFftSize / 2;
    std::vector<float> out (kNumPoints);
    for (int i = 0; i < kNumPoints; ++i)
    {
        const float lo = loBin[(size_t) i], hi = hiBin[(size_t) i];
        float mag;
        if (hi - lo >= 1.5f)
        {
            const int a = juce::jlimit (1, maxBin, (int) std::floor (lo));
            const int b = juce::jlimit (1, maxBin, (int) std::ceil (hi));
            mag = 0.0f;
            for (int k = a; k <= b; ++k) mag = juce::jmax (mag, fftBuf[(size_t) k]);
        }
        else
        {
            const float c = juce::jlimit (1.0f, (float) (maxBin - 1), centerBin[(size_t) i]);
            const int b0 = (int) std::floor (c);
            const float f = c - (float) b0;
            mag = fftBuf[(size_t) b0] * (1.0f - f) + fftBuf[(size_t) (b0 + 1)] * f;
        }
        out[(size_t) i] = 20.0f * std::log10 (mag * norm + 1e-9f);
    }

    // Light 3-tap spatial smoothing to remove any residual jaggedness.
    std::vector<float> sm (kNumPoints);
    for (int i = 0; i < kNumPoints; ++i)
    {
        const float l = out[(size_t) juce::jmax (0, i - 1)];
        const float r = out[(size_t) juce::jmin (kNumPoints - 1, i + 1)];
        sm[(size_t) i] = 0.25f * l + 0.5f * out[(size_t) i] + 0.25f * r;
    }
    out.swap (sm);

    // Fast-attack / slow-decay temporal smoothing.
    std::lock_guard<std::mutex> lock (mutex);
    for (int i = 0; i < kNumPoints; ++i)
    {
        float& p = published[(size_t) i];
        const float v = std::isfinite (out[(size_t) i]) ? out[(size_t) i] : kFloorDb;
        p = v > p ? v : p * 0.82f + v * 0.18f;
    }
}

std::vector<float> SpectrumAnalyzer::getMagnitudesDb()
{
    std::unique_lock<std::mutex> lock (mutex);
    fetchedAt = std::chrono::steady_clock::now();
    auto result = published;
    lock.unlock();
    if (asleep.load()) wake.notify_all();
    return result;
}
