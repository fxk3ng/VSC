#pragma once

#include <atomic>
#include <cmath>
#include <memory>
#include <thread>
#include <juce_audio_processors/juce_audio_processors.h>

//==============================================================================
// PluginSlot — the place for one plugin in a chain of channels.
//
//  * Exchanging a plugin never clicks: the sound fades out (5 ms), the plugin is
//    exchanged, and the sound fades in again once the new delay has filled up.
//  * A plugin that needs time to look ahead delays its sound. All other channels,
//    and the sound without the plugin, are delayed by the same time. So channels
//    stay together, and switching the plugin off and on compares like with like.
//    The delay goes away when the plugin is taken out.
//  * If it returns something that is not a number, it is switched off at once. One
//    such sample would otherwise stay in the filters behind it for good.
//
// It works on two neighbouring channels, or on one: then it hears that channel on
// both sides, and both sides of what it returns are added up again.
//
// process() is for the audio thread and never waits. prepare(), stopped() and
// exchange() are for the message thread, on which plugins have to be prepared.
//==============================================================================
class PluginSlot
{
public:
    static constexpr int kMaxChannels = 16;

    // Before the device starts, while process() is not being called.
    void prepare (double newRate, int newBlock)
    {
        rate = newRate > 0.0 ? newRate : 48000.0;
        block = juce::jlimit (16, 8192, newBlock);
        if (plugin != nullptr) prepareProcessor (*plugin);
        const juce::SpinLock::ScopedLockType sl (lock);
        fit (plugin.get());
        running = true;
    }
    void stopped() { running = false; }

    double getSampleRate() const { return rate; }
    int getBlockSize() const     { return block; }

    // Asks for two channels in and out and no side chains, or else for one, if that
    // is any use. False if the plugin can do neither.
    static bool arrange (juce::AudioProcessor& p, bool monoIsFine)
    {
        for (auto& set : { juce::AudioChannelSet::stereo(), juce::AudioChannelSet::mono() })
        {
            if (set.size() == 1 && ! monoIsFine) break;
            for (bool sideChains : { false, true })          // some refuse to go without
            {
                auto l = p.getBusesLayout();
                if (l.inputBuses.isEmpty() || l.outputBuses.isEmpty()) return false;
                if (! sideChains)
                    for (auto* buses : { &l.inputBuses, &l.outputBuses })
                        for (int i = 1; i < buses->size(); ++i) buses->getReference (i) = juce::AudioChannelSet::disabled();
                l.inputBuses.getReference (0) = l.outputBuses.getReference (0) = set;
                if ((l == p.getBusesLayout() || p.setBusesLayout (l)) && p.getMainBusNumInputChannels() == set.size()
                    && p.getMainBusNumOutputChannels() == set.size()) return true;
            }
        }
        return false;
    }

    // Puts a plugin in the place of the one that is there; nullptr: none. It has to be
    // arranged already. Returns the old one, which is no longer in use.
    std::unique_ptr<juce::AudioProcessor> exchange (std::unique_ptr<juce::AudioProcessor> next)
    {
        if (next != nullptr) prepareProcessor (*next);
        fadeOut();
        {
            const juce::SpinLock::ScopedLockType sl (lock);
            plugin.swap (next);
            fit (plugin.get());
        }
        open = true;
        if (next != nullptr) next->releaseResources();
        return next;
    }

    // The plugin says that it needs more or less time than before.
    void updateDelay()
    {
        if (plugin == nullptr || latencyOf (*plugin) == delay.load()) return;
        fadeOut();
        { const juce::SpinLock::ScopedLockType sl (lock); fit (plugin.get()); }
        open = true;
    }

    // Any thread.
    void setOn (bool b)              { on = b; }
    void setChannels (int f, int n)  { first = juce::jlimit (0, kMaxChannels - 1, f); count = juce::jlimit (1, 2, n); }
    int getDelay() const             { return delay.load(); }         // samples
    float getLoad() const            { return load.load(); }          // part of the time there is, 1 = all of it
    bool hasFailed() const           { return failed.load(); }

    // Message thread: starts it again after it failed.
    void retry()
    {
        if (! failed.load()) return;
        if (plugin != nullptr) plugin->reset();
        failed = false;
    }

    // ---- audio thread ----

    // Called instead of process() while the channels are used for something else.
    void skip() noexcept { stale = true; }

    void process (float* const* bus, int channels, int samples) noexcept
    {
        blocks.fetch_add (1, std::memory_order_relaxed);
        channels = juce::jmin (channels, kMaxChannels);
        const juce::SpinLock::ScopedTryLockType sl (lock);
        if (! sl.isLocked())                                          // being exchanged: has faded out before
        {
            for (int c = 0; c < channels; ++c) if (bus[c] != nullptr) juce::FloatVectorOperations::clear (bus[c], samples);
            return;
        }
        const bool wantOpen = open.load();
        if (plugin == nullptr && wantOpen && gate >= 1.0f) return;    // most of the time

        if (stale.exchange (false))
        {
            line.clear();
            if (plugin != nullptr) { gate = 0.0f; silent = delay.load(); }
        }
        for (int done = 0; done < samples;)
        {
            const int n = juce::jmin (samples - done, block);
            float* part[kMaxChannels] = {};
            for (int c = 0; c < channels; ++c) if (bus[c] != nullptr) part[c] = bus[c] + done;
            processPart (part, channels, n, wantOpen);
            done += n;
        }
        faded = ! wantOpen && gate <= 0.0f;
    }

private:
    static int latencyOf (const juce::AudioProcessor& p) { return juce::jlimit (0, 1 << 20, p.getLatencySamples()); }

    void prepareProcessor (juce::AudioProcessor& p) const
    {
        p.releaseResources();
        p.setRateAndBufferSizeDetails (rate, block);
        p.prepareToPlay (rate, block);
    }

    // With the lock. Makes room for p, and starts silent until its delay has passed.
    void fit (const juce::AudioProcessor* p)
    {
        const int d = p != nullptr ? latencyOf (*p) : 0;
        delay = d;
        linePos = 0;
        line.setSize (d > 0 ? kMaxChannels : 0, d);
        line.clear();
        work.setSize (p != nullptr ? juce::jmax (2, p->getTotalNumInputChannels(), p->getTotalNumOutputChannels()) : 0, block);
        stereo = p != nullptr && p->getMainBusNumInputChannels() > 1;
        midi.ensureSize (4096);
        step = (float) (1.0 / (0.005 * rate));
        silent = d;
        gate = p != nullptr ? 0.0f : (running ? 0.0f : 1.0f);
        mix = on.load() ? 1.0f : 0.0f;
        failed = false;
        load = 0.0f;
        stale = false;
    }

    // Returns when nothing is heard any more, or when no audio is running anyway.
    void fadeOut()
    {
        faded = false;
        open = false;
        auto seen = blocks.load();
        const auto start = juce::Time::getMillisecondCounter();
        auto moved = start;
        while (running.load() && ! faded.load())
        {
            juce::Thread::sleep (1);
            const auto now = juce::Time::getMillisecondCounter();
            if (const auto b = blocks.load(); b != seen) { seen = b; moved = now; }
            if (now - moved > 250 || now - start > 1000) break;
        }
    }

    void processPart (float* const* bus, int channels, int n, bool wantOpen) noexcept
    {
        const int f = first.load (std::memory_order_relaxed), d = delay.load (std::memory_order_relaxed);
        const bool wide = stereo && count.load (std::memory_order_relaxed) > 1 && f + 1 < channels && bus[f + 1] != nullptr;
        const bool run = plugin != nullptr && ! failed.load (std::memory_order_relaxed) && f < channels && bus[f] != nullptr
                         && runPlugin (bus[f], wide ? bus[f + 1] : bus[f], n);

        if (d > 0)
        {
            int pos = linePos;
            for (int c = 0; c < channels; ++c)
            {
                if (bus[c] == nullptr) continue;
                pos = linePos;
                float* const l = line.getWritePointer (c);
                for (int i = 0; i < n; ++i)
                {
                    std::swap (bus[c][i], l[pos]);
                    if (++pos == d) pos = 0;
                }
            }
            linePos = pos;
        }

        if (run)
        {
            const float target = on.load (std::memory_order_relaxed) ? 1.0f : 0.0f;
            const float* const l = work.getReadPointer (0);
            const float* const r = work.getReadPointer (stereo ? 1 : 0);
            for (int i = 0; i < n; ++i)
            {
                mix = target > mix ? juce::jmin (target, mix + step) : juce::jmax (target, mix - step);
                if (wide) { bus[f][i] += mix * (l[i] - bus[f][i]); bus[f + 1][i] += mix * (r[i] - bus[f + 1][i]); }
                else      bus[f][i] += mix * (0.5f * (l[i] + r[i]) - bus[f][i]);
            }
        }
        else mix = 0.0f;

        if (gate >= 1.0f && wantOpen) return;
        for (int i = 0; i < n; ++i)
        {
            if (! wantOpen)       gate = juce::jmax (0.0f, gate - step);
            else if (silent > 0)  --silent;
            else                  gate = juce::jmin (1.0f, gate + step);
            for (int c = 0; c < channels; ++c) if (bus[c] != nullptr) bus[c][i] *= gate;
        }
    }

    // Leaves the result in `work`. False if there is none.
    bool runPlugin (const float* left, const float* right, int n) noexcept
    {
        const juce::ScopedTryLock held (plugin->getCallbackLock());
        if (! held.isLocked() || plugin->isSuspended()) return false;

        work.clear (0, n);
        work.copyFrom (0, 0, left, n);
        if (stereo) work.copyFrom (1, 0, right, n);
        midi.clear();
        juce::AudioBuffer<float> view (work.getArrayOfWritePointers(), work.getNumChannels(), n);

        const auto start = juce::Time::getHighResolutionTicks();
        plugin->processBlock (view, midi);
        const auto used = (float) (juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks() - start) * rate / n);
        load.store (juce::jmax (used, load.load (std::memory_order_relaxed) * 0.995f), std::memory_order_relaxed);

        float sum = 0.0f;                                             // stays finite only if every sample is
        for (int c = 0; c < (stereo ? 2 : 1); ++c)
            for (int i = 0; i < n; ++i) sum += std::fabs (work.getSample (c, i));
        if (std::isfinite (sum)) return true;
        failed = true;
        return false;
    }

    double rate = 48000.0;
    int block = 512;
    std::atomic<bool> running { false };                              // between prepare() and stopped()

    juce::SpinLock lock;                                              // everything down to `stale`
    std::unique_ptr<juce::AudioProcessor> plugin;
    juce::AudioBuffer<float> work, line;                              // for the plugin; what the delay holds back
    juce::MidiBuffer midi;
    int linePos = 0, silent = 0;                                      // silent: samples to go before fading in
    bool stereo = true;
    float gate = 1.0f, mix = 1.0f, step = 0.004f;                     // mix: 0 without the plugin, 1 with it
    std::atomic<bool> stale { false };

    std::atomic<bool> open { true }, faded { false }, on { true }, failed { false };
    std::atomic<int> first { 0 }, count { 2 }, delay { 0 };
    std::atomic<unsigned> blocks { 0 };
    std::atomic<float> load { 0.0f };
};
