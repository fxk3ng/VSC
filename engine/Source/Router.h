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
// them, and finish() the master and the outputs behind. Without an upmix, more than two
// channels of an app go where `direct` says instead: each to its own loudspeaker.
//==============================================================================
class Router
{
public:
    static constexpr int kMaxIn  = 16;
    static constexpr int kMaxOut = 8;                       // of the matrix
    static constexpr int kMaxLast = 16;                     // outputs behind finish()

    struct Config
    {
        std::array<float, kMaxIn>  inGain;
        std::array<bool,  kMaxIn>  inPhase;
        std::array<float, kMaxLast> outGain;
        std::array<bool,  kMaxLast> outPhase;
        float master = 1.0f;
        std::array<std::array<bool, kMaxOut>, kMaxIn> wire, direct;

        Config()
        {
            inGain.fill (1.0f);  inPhase.fill (false);
            outGain.fill (1.0f); outPhase.fill (false);
            for (auto& row : wire) row.fill (false);
            for (auto& row : direct) row.fill (false);
            for (size_t c = 0; c < (size_t) kMaxOut; ++c) direct[c][c] = true;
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
    // Which matrix leads to the signals, see above.
    void useDirect (bool on)
    {
        std::lock_guard<std::mutex> lk (mtx);
        if (std::exchange (direct, on) != on) publish();
    }
    bool usesDirect() const { std::lock_guard<std::mutex> lk (mtx); return direct; }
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
    void process (const float* const* vscIn, int numIn,
                  float* const* out, int numOut, int numSamples, bool sumOnly = false) noexcept
    {
        published.pull();
        const Snapshot& s = published.get();
        const auto& want = sumOnly ? s.sum : s.cross;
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
                if (std::fabs (x - want[i][o]) < 1e-5f) x = want[i][o];
                if (i < numIn && o < numOut && vscIn[i] != nullptr && (x != 0.0f || want[i][o] != 0.0f))
                    points[count++] = { i, o, want[i][o] };
                else
                    x = want[i][o];        // not audible: no need to glide
            }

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
    struct Snapshot
    {
        std::array<float, kMaxIn>  inGain {};
        std::array<float, kMaxLast> outGain {}, last {};      // last: with the phase
        float master = 1.0f;
        float cross[kMaxIn][kMaxOut] {};      // 0 = not wired, otherwise +1 / -1 (phase)
        float sum[kMaxIn][kMaxOut] {};        // the same without the phase of the output
    };

    void publish()   // call with mtx held: several HTTP threads may write
    {
        Snapshot s;
        s.inGain = current.inGain;  s.outGain = current.outGain;  s.master = current.master;
        for (size_t o = 0; o < (size_t) kMaxLast; ++o) s.last[o] = (current.outPhase[o] ? -1.0f : 1.0f) * current.outGain[o];
        for (size_t o = 0; o < (size_t) kMaxOut; ++o)
        {
            const float sign = current.outPhase[o] ? -1.0f : 1.0f;
            for (size_t i = 0; i < (size_t) kMaxIn; ++i)
            {
                auto with = [&] (bool wired) { return ! wired || blocked[o] ? 0.0f : current.inPhase[i] ? -1.0f : 1.0f; };
                s.cross[i][o] = sign * with (current.wire[i][o]);
                s.sum[i][o] = with (direct ? current.direct[i][o] : current.wire[i][o]);
            }
        }
        published.write (s);
    }

    TripleBuffer<Snapshot> published;

    Config current;
    OutputMask blocked {};
    bool direct = false;
    mutable std::mutex mtx;

    // audio-thread-owned smoothed gains
    std::array<float, kMaxIn>  smIn;
    std::array<float, kMaxLast> smOut, smFinal;
    float smMaster = 1.0f;
    float cross[kMaxIn][kMaxOut] {};
    float coeff = 0.005f;
};
