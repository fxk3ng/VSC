#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <mutex>
#include "TripleBuffer.h"

//==============================================================================
// OutputPatch: which channels of the open device the output bus plays on. Either
// all of them, as the router is wired, or one pair, so that headphones on 3/4 and
// loudspeakers on 1/2 of the same interface get the same left and right. Or, with a
// subwoofer or more than two loudspeakers, a list of channels: SignalPatch says which
// signals each of them plays.
//
// A change fades out (8 ms), stays silent for 25 ms, in which the EQ of the other
// one settles, and fades in on the new channels. Nothing is ever faded across: at
// no time do both play. Until the first set() it is silent, because at launch the
// device opens before anyone has read which channels are the right ones.
//==============================================================================
class OutputPatch
{
public:
    static constexpr int kMaxBus = 16;              // of a list
    static constexpr int kRouted = 8;               // of all channels: as far as the router leads

    struct Plan
    {
        int first = 0;                              // 0: all channels. From 1: left on this channel, right on the next one
        bool signals = false, upmix = false;        // signals: one for each loudspeaker, see SignalPatch. upmix: made from left and right, else as they come
        bool sub = false, split = false;            // sub: there is a signal for it. split: it plays, the others leave the bass to it
        int layout = 0;                             // Upmix::Layout
        int count = 0;                              // of the list, 0 without signals
        std::array<int, kMaxBus> channel {};        // from 1, left and right of the correction first

        bool operator== (const Plan& o) const noexcept
        {
            return first == o.first && signals == o.signals && upmix == o.upmix && sub == o.sub && split == o.split && layout == o.layout
                && count == o.count && channel == o.channel;
        }
        bool operator!= (const Plan& o) const noexcept { return ! (*this == o); }
    };

    void set (int first) { Plan p; p.first = std::max (0, first); set (p); }
    void set (const Plan& p)
    {
        const std::lock_guard<std::mutex> lk (mtx);
        wanted = p;
        published.write ({ p, true });
        bus.store (p.count > 0 ? p.count : p.first > 0 ? 2 : 0, std::memory_order_relaxed);
    }
    Plan get() const { const std::lock_guard<std::mutex> lk (mtx); return wanted; }

    // How many channels EQ, routing and meters deal with.
    int busChannels (int deviceChannels) const noexcept { const int n = bus.load (std::memory_order_relaxed); return n > 0 ? n : std::min (deviceChannels, kRouted); }

    // While no callback runs.
    void prepare (double sampleRate) noexcept
    {
        const double fs = sampleRate > 0.0 ? sampleRate : 48000.0;
        step = (float) (1.0 / (0.008 * fs));
        hold = (int) (0.025 * fs);
        published.pull();
        active = published.get();
        gain = 0.0f; silent = hold; fresh = true;
    }

    // At the start of a block: points the bus at the device channels and returns how
    // many there are. None if one of the pair does not exist (an interface can lose
    // channels at a high sample rate): silence is better than the wrong loudspeakers.
    // Of the list, those up to the first that does not exist.
    int connect (float* const* device, int deviceChannels, float** bus_, int maxBus) noexcept
    {
        published.pull();
        const Said& want = published.get();
        if (! active.said && want.said) { active = want; gain = 0.0f; fresh = true; }
        else if (want.plan != active.plan && gain == 0.0f && silent >= hold) { active = want; fresh = true; }
        if (! active.said) return 0;
        const Plan& p = active.plan;
        if (p.count == 0 && p.first == 0)
        {
            const int n = std::clamp (deviceChannels, 0, std::min (maxBus, kRouted));
            for (int c = 0; c < n; ++c) bus_[c] = device[c];
            return n;
        }
        const int all = std::min (maxBus, p.count > 0 ? p.count : 2);
        int n = 0;
        for (; n < all; ++n)
        {
            const int at = p.count > 0 ? p.channel[(size_t) n] : p.first + n;
            if (at < 1 || at > deviceChannels) break;
            bus_[n] = device[at - 1];
        }
        return n < 2 ? 0 : n;
    }

    // Right after connect(): what plays now, and whether that has just begun.
    const Plan& playing() const noexcept { return active.plan; }
    bool began() noexcept { const bool f = fresh; fresh = false; return f; }

    // At the end of the same block, after everything else.
    void fade (float* const* out, int channels, int samples) noexcept
    {
        const bool leaving = published.get().plan != active.plan;
        if (! leaving && gain == 1.0f) return;
        const float before = gain, slope = leaving ? -step : step;
        for (int c = 0; c < channels; ++c)
        {
            float g = before;
            if (out[c] != nullptr)
                for (int i = 0; i < samples; ++i) { g = std::clamp (g + slope, 0.0f, 1.0f); out[c][i] *= g; }
        }
        gain = std::clamp (before + slope * (float) samples, 0.0f, 1.0f);
        silent = gain == 0.0f && before == 0.0f ? std::min (hold, silent + samples) : 0;
    }

private:
    struct Said { Plan plan; bool said = false; };  // false: nobody has said yet
    mutable std::mutex mtx;
    Plan wanted;
    TripleBuffer<Said> published;
    std::atomic<int> bus { 0 };

    Said active;                                    // audio thread, all of these
    bool fresh = true;
    int hold = 1200, silent = 1200;
    float gain = 0.0f, step = 1.0f / 384.0f;
};
