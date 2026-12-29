#include "SoundDevice.h"
#include "Filter.h"
#include "SystemAudio.h"

#include <atomic>
#include <mutex>

namespace pipewire
{
namespace
{
    juce::String str (const std::string& s) { return juce::String::fromUTF8 (s.c_str(), (int) s.size()); }
    constexpr int kMostChannels = 64;

    // What the engine reads of a device, and what it plays into.
    std::vector<Port> portsOf (const Node& n, bool input)
    {
        return input ? n.heard() : n.side (false);
    }

    // What everything runs at while the engine plays, 0 if it does not. The microphone of a
    // measurement joins in: with a size of its own it would change the cycle of all.
    std::atomic<int> runningRate { 0 }, runningSize { 0 };

    //==============================================================================
    class SoundDevice final : public juce::AudioIODevice, private juce::AsyncUpdater, private juce::Timer
    {
    public:
        SoundDevice (const juce::String& outName, const std::string& outUid, const juce::String& inName, const std::string& inUid)
            : AudioIODevice (outName.isNotEmpty() ? outName : inName, "PipeWire"), in (inUid), out (outUid)
        {
            if (const auto n = Graph::get().nodeNamed (in);  n && ! in.empty())  inNames = names (*n, true);
            if (const auto n = Graph::get().nodeNamed (out); n && ! out.empty()) outNames = names (*n, false);
            rate = runningRate > 0 ? runningRate.load() : usualRate();
            if (runningSize > 0) blockSize = runningSize;
        }

        ~SoundDevice() override { close(); }

        juce::StringArray getOutputChannelNames() override { return outNames; }
        juce::StringArray getInputChannelNames() override  { return inNames; }

        juce::Array<double> getAvailableSampleRates() override
        {
            juce::Array<double> v;
            const auto leading = Graph::get().nodeNamed (out.empty() || out == Graph::deviceUid ? in : out);
            for (int r : { 44100, 48000, 88200, 96000, 176400, 192000 })
                if (! leading || leading->plays (r) || r == (int) rate) v.add (r);
            return v;
        }
        juce::Array<int> getAvailableBufferSizes() override { return { 64, 128, 256, 512, 1024, 2048 }; }
        int getDefaultBufferSize() override { return Graph::get().cycleSize(); }          // a smaller one makes every app work more often

        juce::String open (const juce::BigInteger& inputs, const juce::BigInteger& outputs, double wantedRate, int wantedSize) override
        {
            close();
            activeIn = active (inputs, inNames.size());
            activeOut = active (outputs, outNames.size());
            rate = wantedRate > 0 ? wantedRate : usualRate();
            blockSize = wantedSize > 0 ? juce::jlimit (16, 8192, wantedSize) : getDefaultBufferSize();
            return lastError = begin();
        }

        void close() override
        {
            stop();
            cancelPendingUpdate();
            stopTimer();
            resume = nullptr;
            opened = false;
            end();
        }

        bool isOpen() override    { return opened; }
        bool isPlaying() override { return callback != nullptr || resume != nullptr; }

        void start (juce::AudioIODeviceCallback* c) override
        {
            if (! opened || c == callback) return;
            stop();
            if (c == nullptr) return;
            c->audioDeviceAboutToStart (this);
            const std::lock_guard<std::mutex> lk (callbackMtx);
            callback = c;
        }

        void stop() override
        {
            juce::AudioIODeviceCallback* last = nullptr;
            { const std::lock_guard<std::mutex> lk (callbackMtx); std::swap (last, callback); }
            if (last != nullptr) last->audioDeviceStopped();
        }

        juce::String getLastError() override          { return lastError; }
        int getCurrentBufferSizeSamples() override    { return blockSize; }
        double getCurrentSampleRate() override        { return rate; }
        int getCurrentBitDepth() override             { return 32; }
        juce::BigInteger getActiveOutputChannels() const override { return bits (activeOut); }
        juce::BigInteger getActiveInputChannels() const override  { return bits (activeIn); }
        int getOutputLatencyInSamples() override      { return out.empty() ? 0 : cycle.load(); }
        int getInputLatencyInSamples() override       { return in.empty() || in == Graph::deviceUid ? 0 : cycle.load(); }

    private:
        static juce::StringArray names (const Node& n, bool input)
        {
            juce::StringArray v;
            const auto ports = portsOf (n, input);
            for (auto& p : ports) v.add (str (p.channel.empty() ? p.name : p.channel));
            for (int c = v.size(); c < systemaudio::channels (n.serial, input); ++c) v.add ("Channel " + juce::String (c + 1));     // it is still being set up
            return v;
        }
        static std::vector<int> active (const juce::BigInteger& b, int count)
        {
            std::vector<int> v;
            for (int c = 0; c < juce::jmin (count, kMostChannels); ++c) if (b[c]) v.push_back (c);
            return v;
        }
        static juce::BigInteger bits (const std::vector<int>& v) { juce::BigInteger b; for (int c : v) b.setBit (c); return b; }
        static double usualRate() { return Graph::get().rate(); }

        juce::String begin()
        {
            Filter::Setup s;
            const bool microphone = out == Graph::deviceUid, engine = in == Graph::deviceUid;
            s.name = engine ? "vsc_engine" : microphone ? "vsc_microphone" : "vsc_measurement";
            s.description = engine ? "VSC" : microphone ? "VSC Microphone" : "VSC Measurement";
            s.inputs = (int) activeIn.size(); s.outputs = (int) activeOut.size();
            s.rate = juce::roundToInt (rate); s.blockSize = blockSize;
            s.forceRate = s.rate != juce::roundToInt (usualRate());
            changedRate = 0; otherSince = 0;
            if (engine) Graph::get().setCycle (blockSize, s.rate);
            filter = std::make_unique<Filter>();
            filter->process = [this] (const float* const* i, float* const* o, int n, int r, uint64_t t) { run (i, o, n, r, t); };
            filter->wake = [this] { triggerAsyncUpdate(); };
            if (! filter->open (s))
            {
                filter.reset();
                return Graph::get().version().empty() ? juce::String ("PipeWire does not answer.") : juce::String ("PipeWire does not accept the connection.");
            }
            wires = std::make_unique<Graph::Wires>();
            listener = Graph::get().listen ([this] { connectPorts(); });
            connectPorts();
            opened = true;
            if (engine) { runningRate = juce::roundToInt (rate); runningSize = blockSize; }
            return {};
        }

        void end()
        {
            listener.reset();
            if (in == Graph::deviceUid) { runningRate = 0; runningSize = 0; }
            wires.reset();
            filter.reset();
        }

        // Whenever something changes: the ports of a device may come later, and the virtual one
        // may be another. For a moment there are two of those; then both are heard.
        void connectPorts()
        {
            auto& g = Graph::get();
            std::vector<Port> ours;
            for (auto& n : g.nodes()) if (n.id == filter->nodeId()) ours = n.ports;
            std::vector<std::pair<uint32_t, uint32_t>> list;
            auto wire = [&] (const std::string& uid, bool input, const std::vector<int>& channels)
            {
                if (uid.empty()) return;
                std::vector<Node> theirs;
                if (uid == Graph::deviceUid) theirs = g.device();
                else if (auto n = g.nodeNamed (uid)) theirs.push_back (*n);
                for (auto& t : theirs)
                {
                    const auto ports = portsOf (t, input);
                    for (auto& p : ours)
                    {
                        if (p.output == input) continue;
                        const int k = std::atoi (p.name.c_str() + p.name.find ('_') + 1) - 1;           // see addPort
                        if (k < 0 || k >= (int) channels.size() || channels[(size_t) k] >= (int) ports.size()) continue;
                        const auto& q = ports[(size_t) channels[(size_t) k]];
                        list.push_back (input ? std::make_pair (q.id, p.id) : std::make_pair (p.id, q.id));
                    }
                }
            };
            wire (in, true, activeIn);
            wire (out, false, activeOut);
            wires->set (list);
        }

        // Audio thread.
        void run (const float* const* i, float* const* o, int n, int r, uint64_t when) noexcept
        {
            cycle.store (n, std::memory_order_relaxed);
            for (size_t c = 0; c < activeOut.size(); ++c) std::fill (o[c], o[c] + n, 0.0f);
            if (r != juce::roundToInt (rate))
            {
                // For some cycles that is normal, while a rate is being changed. If it stays, PipeWire
                // runs at another one now, and everything has to be calculated for that.
                if (otherSince == 0) otherSince = when;
                if (when > otherSince + 700000000u && changedRate.exchange (r) != r) filter->signal();
                return;
            }
            otherSince = 0;
            const std::lock_guard<std::mutex> lk (callbackMtx);          // only held for the moment in which the callback is set
            if (callback == nullptr) return;
            const float* ins[kMostChannels]; float* outs[kMostChannels];
            for (int at = 0; at < n; at += blockSize)
            {
                for (size_t c = 0; c < activeIn.size(); ++c)  ins[c] = i[c] + at;
                for (size_t c = 0; c < activeOut.size(); ++c) outs[c] = o[c] + at;
                const uint64_t time = when + (uint64_t) (1e9 * at / r);
                juce::AudioIODeviceCallbackContext context;
                context.hostTimeNs = &time;
                callback->audioDeviceIOCallbackWithContext (ins, (int) activeIn.size(), outs, (int) activeOut.size(), juce::jmin (blockSize, n - at), context);
            }
        }

        // Another sample rate, or PipeWire has been started again: open once more, as it is now.
        void handleAsyncUpdate() override
        {
            if (! opened || filter == nullptr) return;
            const int r = changedRate.load();
            if (! filter->hasFailed() && (r == 0 || r == juce::roundToInt (rate))) return;
            { const std::lock_guard<std::mutex> lk (callbackMtx); if (callback != nullptr) resume = callback; }
            stop();
            end();
            if (r > 0) rate = r;
            timerCallback();
        }

        // Until it works again.
        void timerCallback() override
        {
            lastError = begin();
            if (lastError.isNotEmpty()) { end(); startTimer (1000); return; }
            stopTimer();
            juce::Logger::writeToLog ("PipeWire: " + getName() + " goes on at " + juce::String (rate) + " Hz");
            if (auto* c = std::exchange (resume, nullptr)) start (c);
        }

        const std::string in, out;
        juce::StringArray inNames, outNames;
        std::vector<int> activeIn, activeOut;
        double rate = 48000;
        int blockSize = 512;
        bool opened = false;
        juce::String lastError;
        std::atomic<int> cycle { 512 }, changedRate { 0 };
        uint64_t otherSince = 0;                              // audio thread: at another rate than the one that was asked for
        std::unique_ptr<Filter> filter;
        std::unique_ptr<Graph::Wires> wires;
        std::shared_ptr<void> listener;
        std::mutex callbackMtx;
        juce::AudioIODeviceCallback* callback = nullptr;
        juce::AudioIODeviceCallback* resume = nullptr;        // message thread: who gets it back when it works again
    };

    //==============================================================================
    class DeviceType final : public juce::AudioIODeviceType, private juce::AsyncUpdater
    {
    public:
        DeviceType() : AudioIODeviceType ("PipeWire")
        {
            Graph::get().connect();
            listener = Graph::get().listen ([this] { triggerAsyncUpdate(); });
        }
        ~DeviceType() override { listener.reset(); cancelPendingUpdate(); }

        void scanForDevices() override { ins = deviceNames (true); outs = deviceNames (false); scanned = true; }
        juce::StringArray getDeviceNames (bool input) const override { return (input ? ins : outs).names; }
        int getDefaultDeviceIndex (bool input) const override
        {
            return (input ? ins : outs).names.isEmpty() ? -1 : 0;             // the engine always says which one
        }
        int getIndexOfDevice (juce::AudioIODevice* d, bool input) const override { return d == nullptr ? -1 : (input ? ins : outs).names.indexOf (d->getName()); }
        bool hasSeparateInputsAndOutputs() const override { return true; }

        juce::AudioIODevice* createDevice (const juce::String& outName, const juce::String& inName) override
        {
            const int o = outs.names.indexOf (outName), i = ins.names.indexOf (inName);
            if (o < 0 && i < 0) return nullptr;
            return new SoundDevice (outName, o >= 0 ? outs.uids[(size_t) o] : std::string(), inName, i >= 0 ? ins.uids[(size_t) i] : std::string());
        }

    private:
        void handleAsyncUpdate() override
        {
            if (! scanned) return;
            const auto before = std::make_pair (ins.uids, outs.uids);
            scanForDevices();
            if (before != std::make_pair (ins.uids, outs.uids)) callDeviceChangeListeners();
        }

        DeviceNames ins, outs;
        bool scanned = false;
        std::shared_ptr<void> listener;
    };
}

DeviceNames deviceNames (bool input)
{
    DeviceNames d;
    for (auto id : systemaudio::devices())
        if (systemaudio::channels (id, input) > 0)
        {
            d.names.add (str (systemaudio::name (id)));
            d.uids.push_back (systemaudio::uid (id));
        }
    d.names.appendNumbersToDuplicates (false, true);
    return d;
}

std::unique_ptr<juce::AudioIODeviceType> createDeviceType() { return std::make_unique<DeviceType>(); }
}
