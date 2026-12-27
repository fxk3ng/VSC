#include "MultiBandEq.h"
#include <algorithm>
#include <cmath>

namespace
{
    constexpr int    kStep       = 32;      // samples between coefficient updates
    constexpr double kSmoothSec  = 0.008;   // parameter glide time constant
    constexpr double kFadeSec    = 0.015;   // dry <-> filtered fade

    double targetLogF (const MultiBandEq::BandSetting& b) { return std::log2 (std::max (1.0, (double) b.frequency)); }
    double targetDepth (const MultiBandEq::BandSetting& b) { return b.lfoOn ? (double) b.lfoDepth : 0.0; }
}

void MultiBandEq::prepare (double sampleRate)
{
    // Called while the device is stopped, so touching the voices here is safe.
    fs = sampleRate > 0.0 ? sampleRate : 48000.0;
    setBands (getBands());
    published.pull();
    takeTargets();
    const bool off = bypass.load (std::memory_order_relaxed);
    for (auto& v : voices)
    {
        snap (v);
        v.mix = v.wanted && ! off ? 1.0 : 0.0;   // start in place, no fade-in
        v.lfoPhase = 0.0f;
    }
}

void MultiBandEq::setBands (const std::vector<BandSetting>& bands)
{
    // The lock covers the publish too: several HTTP threads may write.
    std::lock_guard<std::mutex> lock (controlMutex);
    currentBands = bands;
    if (currentBands.size() > (size_t) kMaxBands)
        currentBands.resize (kMaxBands);

    Params p;
    p.count = (int) currentBands.size();
    std::copy (currentBands.begin(), currentBands.end(), p.bands.begin());
    published.write (p);
}

std::vector<MultiBandEq::BandSetting> MultiBandEq::getBands() const
{
    std::lock_guard<std::mutex> lock (controlMutex);
    return currentBands;
}

void MultiBandEq::takeTargets() noexcept
{
    const Params& p = published.get();
    for (int b = 0; b < kMaxBands; ++b)
    {
        Voice& v = voices[b];
        v.wanted = b < p.count && p.bands[(size_t) b].enabled;
        // Keep the old settings while a removed or disabled band fades out.
        if (v.wanted) v.target = p.bands[(size_t) b];
        v.settled = false;
    }
}

void MultiBandEq::snap (Voice& v) noexcept
{
    v.type  = (vsc::FilterType) v.target.type;
    v.logF  = targetLogF (v.target);
    v.gain  = v.target.gainDb;
    v.q     = v.target.q;
    v.depth = targetDepth (v.target);
    v.coeffs = vsc::computeCoeffs (v.type, std::exp2 (v.logF), v.gain, v.q, fs);
    v.settled = true;
    for (auto& s : v.state) s.reset();
}

void MultiBandEq::process (float* const* channels, int numChannels, int numSamples) noexcept
{
    if (published.pull()) takeTargets();
    const bool off = bypass.load (std::memory_order_relaxed);
    const int nCh = std::min (numChannels, kNumChannels);
    for (auto& v : voices)
        processVoice (v, channels, nCh, numSamples, off);
}

void MultiBandEq::processVoice (Voice& v, float* const* channels, int nCh, int numSamples, bool bypassed) noexcept
{
    const bool want = v.wanted && ! bypassed;
    const double fade = 1.0 / (kFadeSec * fs);

    for (int start = 0; start < numSamples;)
    {
        if (v.mix <= 0.0)
        {
            if (! want) return;      // fully dry: nothing to do
            snap (v);                // fresh start (also after a type change)
        }
        const bool sameType = v.type == (vsc::FilterType) v.target.type;
        const double mixTarget = want && sameType ? 1.0 : 0.0;

        // Steady state: plain filter for the rest of the block.
        if (v.settled && v.depth == 0.0 && v.mix == 1.0 && mixTarget == 1.0)
        {
            for (int c = 0; c < nCh; ++c)
            {
                float* d = channels[c];
                auto st = v.state[c];
                for (int i = start; i < numSamples; ++i) d[i] = st.process (d[i], v.coeffs);
                v.state[c] = st;
            }
            return;
        }

        const int len = std::min (kStep, numSamples - start);

        if (sameType && ! v.settled)
        {
            const double a = 1.0 - std::exp (-len / (kSmoothSec * fs));
            const double f = targetLogF (v.target), g = v.target.gainDb, q = v.target.q, dp = targetDepth (v.target);
            v.logF += (f - v.logF) * a;  v.gain  += (g - v.gain) * a;
            v.q    += (q - v.q) * a;     v.depth += (dp - v.depth) * a;
            if (std::fabs (f - v.logF) < 1e-5 && std::fabs (g - v.gain) < 1e-4
                && std::fabs (q - v.q) < 1e-4 * std::max (1.0, q) && std::fabs (dp - v.depth) < 1e-5)
            {
                v.logF = f; v.gain = g; v.q = q; v.depth = dp;
                v.settled = true;
            }
        }

        double logF = v.logF;
        if (v.depth != 0.0)
        {
            logF += v.depth * vsc::lfoSample (v.lfoPhase, (vsc::LfoShape) v.target.lfoShape);
            v.lfoPhase += (float) (v.target.lfoRateHz / fs) * (float) len;
            v.lfoPhase -= std::floor (v.lfoPhase);
        }

        // Interpolating between two stable biquads is itself stable.
        const vsc::Coeffs from = v.coeffs;
        const vsc::Coeffs to   = vsc::computeCoeffs (v.type, std::exp2 (logF), v.gain, v.q, fs);
        const double k = 1.0 / len;
        const vsc::Coeffs inc { (to.b0 - from.b0) * k, (to.b1 - from.b1) * k, (to.b2 - from.b2) * k,
                                (to.a1 - from.a1) * k, (to.a2 - from.a2) * k };
        const double dMix = mixTarget > v.mix ? fade : (mixTarget < v.mix ? -fade : 0.0);
        double mixEnd = v.mix;
        for (int c = 0; c < nCh; ++c)
        {
            float* d = channels[c] + start;
            auto st = v.state[c];
            vsc::Coeffs co = from;
            double m = v.mix;
            for (int i = 0; i < len; ++i)
            {
                co.b0 += inc.b0; co.b1 += inc.b1; co.b2 += inc.b2; co.a1 += inc.a1; co.a2 += inc.a2;
                m = std::min (1.0, std::max (0.0, m + dMix));
                const float x = d[i];
                const double w = m * m * (3.0 - 2.0 * m);   // rounded fade: no corners to hear
                d[i] = (float) (x + w * (st.process (x, co) - x));
            }
            v.state[c] = st;
            mixEnd = m;
        }
        if (nCh == 0) mixEnd = mixTarget;
        v.coeffs = to;
        v.mix = mixEnd;
        start += len;
    }
}
