#pragma once

#include <array>
#include <atomic>
#include <cmath>
#include <functional>
#include <mutex>
#include <utility>
#include "TripleBuffer.h"

//==============================================================================
// Router — mixes the 16 VSC inputs to the N output-bus channels with per-input
// and per-output gain + phase, a wire matrix (summing = many inputs on one
// output), and a master gain. Lock-free on the audio thread: the control thread
// publishes a plain-data snapshot through a triple buffer; the audio thread glides
// towards it (~10 ms). Gains, phase and wires all glide, so nothing clicks.
//
//   out[o] = master · outGain[o] · outSign[o] · Σ(wire[i][o]) inGain[i]·inSign[i]·in[i]
//
// With a signal for each loudspeaker in between, process (…, true) does the sum in front of
// them, and finish() the master and the outputs behind. If the source has a format, its mix
// takes the place of the wires, see SourceMix.h.
//==============================================================================
class Router
{
public:
    static constexpr int kMaxIn  = 16;
    static constexpr int kMaxOut = 16;                      // of the matrix
    static constexpr int kMaxLast = 16;                     // outputs behind finish()

    struct Config
    {
        std::array<float, kMaxIn>  inGain;
        std::array<bool,  kMaxIn>  inPhase;
        std::array<float, kMaxLast> outGain;
        std::array<bool,  kMaxLast> outPhase;
        float master = 1.0f;
        std::array<std::array<bool, kMaxOut>, kMaxIn> wire;

        Config()
        {
            inGain.fill (1.0f);  inPhase.fill (false);
            outGain.fill (1.0f); outPhase.fill (false);
            for (auto& row : wire) row.fill (false);
        }
    };

    Router()
    {
        // Default: identity passthrough in0->out0, in1->out1 (preserves the
        // previous stereo behaviour until the user re-patches).
        current.wire[0][0] = true;
        current.wire[1][1] = true;
        publish();
        smIn.fill (1.0f); smOut.fill (1.0f); smFinal.fill (1.0f); smMaster = 1.0f;
    }

    void prepare (double sampleRate)
    {
        const double fs = sampleRate > 0.0 ? sampleRate : 48000.0;
        coeff = (float) (1.0 - std::exp (-1.0 / (0.01 * fs)));   // ~10 ms smoothing
        published.pull();                                        // device stopped: start in place
        const Snapshot& s = published.get();
        smIn = s.inGain;  smOut = s.outGain;  smFinal = s.last;  smMaster = s.master;
        for (int i = 0; i < kMaxIn; ++i)
            for (int o = 0; o < kMaxOut; ++o) cross[i][o] = s.cross[i][o];
    }

    // --- Control thread ---
    void setConfig (const Config& c)
    {
        if (onChange) onChange (&c);
        {
            std::lock_guard<std::mutex> lk (mtx);
            current = c;
            publish();
        }
        if (onChange) onChange (nullptr);
    }
    // Outputs that stay silent whatever is wired to them. The wires themselves are
    // kept, so they work again once the output is no longer blocked.
    using OutputMask = std::array<bool, kMaxOut>;
    void setBlocked (const OutputMask& b)
    {
        std::lock_guard<std::mutex> lk (mtx);
        if (blocked == b) return;
        blocked = b;
        publish();
    }
    OutputMask getBlocked() const { std::lock_guard<std::mutex> lk (mtx); return blocked; }

    // Called before a change with the coming config, and after it with nullptr.
    // Set once, before any other thread uses this.
    std::function<void (const Config*)> onChange;

    Config getConfig() const
    {
        std::lock_guard<std::mutex> lk (mtx);
        return current;
    }

    // --- Audio thread ---
    using Gains = std::array<std::array<float, kMaxOut>, kMaxIn>;

    // The faders of the inputs, with their phase, as they are from now on.
    std::array<float, kMaxIn> pullInputs() noexcept
    {
        published.pull();
        auto g = published.get().inGain;
        for (size_t i = 0; i < g.size(); ++i) g[i] *= published.get().inSign[i];
        return g;
    }

    // mix: takes the place of the wires, all of it `level` as loud. wired: how many outputs
    // the wires lead to, the others get nothing from them.
    void process (const float* const* vscIn, int numIn, float* const* out, int numOut, int numSamples,
                  bool sumOnly = false, const Gains* mix = nullptr, float level = 1.0f, int wired = kMaxOut) noexcept
    {
        published.pull();
        const Snapshot& s = published.get();
        float want[kMaxIn][kMaxOut];
        for (size_t i = 0; i < (size_t) kMaxIn; ++i)
            for (size_t o = 0; o < (size_t) kMaxOut; ++o)
                want[i][o] = mix != nullptr ? (*mix)[i][o] * level * s.inSign[i] * (sumOnly ? 1.0f : s.outSign[o])
                           : (int) o < wired ? (sumOnly ? s.sum : s.cross)[i][o] : 0.0f;
        numIn  = numIn  < kMaxIn  ? numIn  : kMaxIn;
        numOut = numOut < kMaxOut ? numOut : kMaxOut;

        // Only crosspoints that are wired, or still fading out, cost anything.
        struct Point { int in, out; float target; };
        Point points[kMaxIn * kMaxOut];
        int count = 0;
        for (int i = 0; i < kMaxIn; ++i)
            for (int o = 0; o < kMaxOut; ++o)
            {
                float& x = cross[i][o];
                if (std::fabs (x - want[i][o]) < kThere) x = want[i][o];
                if (i < numIn && o < numOut && vscIn[i] != nullptr && (x != 0.0f || want[i][o] != 0.0f))
                    points[count++] = { i, o, want[i][o] };
                else
                    x = want[i][o];        // not audible: no need to glide
            }

        for (size_t i = 0; i < (size_t) kMaxIn; ++i) if (std::fabs (smIn[i] - s.inGain[i]) < kThere) smIn[i] = s.inGain[i];
        for (size_t o = 0; o < (size_t) kMaxOut; ++o) if (std::fabs (smOut[o] - s.outGain[o]) < kThere) smOut[o] = s.outGain[o];
        if (std::fabs (smMaster - s.master) < kThere) smMaster = s.master;

        for (int n = 0; n < numSamples; ++n)
        {
            for (int i = 0; i < numIn;  ++i) smIn[(size_t) i]  += (s.inGain[(size_t) i]  - smIn[(size_t) i])  * coeff;
            if (! sumOnly)
            {
                for (int o = 0; o < numOut; ++o) smOut[(size_t) o] += (s.outGain[(size_t) o] - smOut[(size_t) o]) * coeff;
                smMaster += (s.master - smMaster) * coeff;
            }

            float acc[kMaxOut] = {};
            for (int k = 0; k < count; ++k)
            {
                const Point& p = points[k];
                float& x = cross[p.in][p.out];
                x += (p.target - x) * coeff;
                acc[p.out] += x * smIn[(size_t) p.in] * vscIn[p.in][n];
            }
            for (int o = 0; o < numOut; ++o)
            {
                // Something that is no number, as a faulty app can send it, would stay in the filters
                // behind for good. Nor is 80 dB above full scale a sound.
                if (! (std::fabs (acc[o]) < 1.0e4f)) acc[o] = 0.0f;
                if (out[o] != nullptr) out[o][n] = sumOnly ? acc[o] : acc[o] * smOut[(size_t) o] * smMaster;
            }
        }
    }

    // Right after process (…, true), on the channels of the device.
    void finish (float* const* out, int numOut, int numSamples) noexcept
    {
        const Snapshot& s = published.get();
        numOut = numOut < kMaxLast ? numOut : kMaxLast;
        for (int n = 0; n < numSamples; ++n)
        {
            smMaster += (s.master - smMaster) * coeff;
            for (int o = 0; o < numOut; ++o)
            {
                smFinal[(size_t) o] += (s.last[(size_t) o] - smFinal[(size_t) o]) * coeff;
                if (out[o] != nullptr) out[o][n] *= smFinal[(size_t) o] * smMaster;
            }
        }
    }

private:
    // So close to where it goes, it is there: float would stop a little before it, and 1:1 would not be the same bits.
    static constexpr float kThere = 5e-5f;

    struct Snapshot
    {
        std::array<float, kMaxIn>  inGain {}, inSign {};       // sign: the phase, +1 / -1
        std::array<float, kMaxLast> outGain {}, outSign {}, last {};      // last: with the phase
        float master = 1.0f;
        float cross[kMaxIn][kMaxOut] {};      // 0 = not wired, otherwise +1 / -1 (phase)
        float sum[kMaxIn][kMaxOut] {};        // the same without the phase of the output
    };

    void publish()   // call with mtx held: several HTTP threads may write
    {
        Snapshot s;
        s.inGain = current.inGain;  s.outGain = current.outGain;  s.master = current.master;
        for (size_t i = 0; i < (size_t) kMaxIn; ++i) s.inSign[i] = current.inPhase[i] ? -1.0f : 1.0f;
        for (size_t o = 0; o < (size_t) kMaxLast; ++o) { s.outSign[o] = current.outPhase[o] ? -1.0f : 1.0f; s.last[o] = s.outSign[o] * current.outGain[o]; }
        for (size_t o = 0; o < (size_t) kMaxOut; ++o)
        {
            for (size_t i = 0; i < (size_t) kMaxIn; ++i)
            {
                s.sum[i][o] = ! current.wire[i][o] || blocked[o] ? 0.0f : s.inSign[i];
                s.cross[i][o] = s.outSign[o] * s.sum[i][o];
            }
        }
        published.write (s);
    }

    TripleBuffer<Snapshot> published;

    Config current;
    OutputMask blocked {};
    mutable std::mutex mtx;

    // audio-thread-owned smoothed gains. A device can start with a mix: nothing sounds before it, so it only fades in
    std::array<float, kMaxIn>  smIn;
    std::array<float, kMaxLast> smOut, smFinal;
    float smMaster = 1.0f;
    float cross[kMaxIn][kMaxOut] {};
    float coeff = 0.005f;
};
