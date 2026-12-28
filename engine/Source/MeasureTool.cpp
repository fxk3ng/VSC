#include "MeasureTool.h"
#include "CoreAudioUtil.h"
#include "DeviceList.h"
#include "MessageThread.h"
#include "Biquad.h"
#include <array>
#include <cmath>

static double now() { return juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks()); }

MeasureTool::~MeasureTool()
{
    stopTimer();
    stopSimulation = true;
    if (simulation.joinable()) simulation.join();
    active = false;
    if (device) { device->stop(); device->close(); }
}

MeasureTool::Status MeasureTool::getStatus() const
{
    const std::lock_guard<std::mutex> lk (mtx);
    auto s = status;
    if (s.state == "running" && ! recording.empty()) s.progress = recorded.load() / (double) recording.size();
    return s;
}

std::vector<float> MeasureTool::getRecording() const
{
    const std::lock_guard<std::mutex> lk (mtx);
    return status.state == "done" ? recording : std::vector<float>();
}

// Nothing is running here: the microphone is closed, and once the last block of
// the output is over it sees that `active` is off.
void MeasureTool::prepare (const Request& r, double inRate, double outRate)
{
    while (rendering.load()) juce::Thread::sleep (1);
    request = r;
    const double T = juce::jlimit (0.5, 22.0, r.seconds);
    const double f1 = 15.0, f2 = juce::jmin (22000.0, 0.46 * inRate, 0.46 * outRate);
    const double L = T / std::log (f2 / f1), gain = std::pow (10.0, juce::jmin (maxLevelDb, r.levelDb) / 20.0);
    sweep.resize ((size_t) (T * outRate));
    for (size_t i = 0; i < sweep.size(); ++i)
    {
        const double t = (double) i / outRate;
        const double fade = juce::jmin (1.0, t / 0.05, (T - t) / 0.01);
        sweep[i] = (float) (gain * (0.5 - 0.5 * std::cos (juce::MathConstants<double>::pi * fade))
                                 * std::sin (juce::MathConstants<double>::twoPi * f1 * L * std::expm1 (t / L)));
    }
    const double every = r.channels.size() > 2 ? juce::jmin (T + pause, juce::jmax (1.5, 2.7 * L)) : T + pause;
    std::vector<double> starts;
    startSamples.clear();
    for (size_t i = 0; i < r.channels.size(); ++i)
    {
        const int after = (int) std::ceil ((double) i * every * outRate - 1e-6);
        startSamples.push_back ((int) (lead * outRate) + after);
        starts.push_back (after / outRate);
    }
    const double all = lead + starts.back() + T + tail;
    recording.assign ((size_t) (all * inRate), 0.0f);
    played = 0; recorded = 0; outputLost = false;
    inClock = BlockClock (simulate ? 0 : inRate); outClock = BlockClock (simulate ? 0 : outRate);
    deadline = juce::Time::getMillisecondCounter() + (juce::uint32) ((all + 4.0) * 1000.0);

    const std::lock_guard<std::mutex> lk (mtx);
    const int id = status.id + 1;
    status = {};
    status.state = "running"; status.id = id;
    status.inRate = inRate; status.outRate = outRate;
    status.f1 = f1; status.f2 = f2; status.seconds = T;
    status.levelDb = juce::jmin (maxLevelDb, r.levelDb);
    status.starts = starts;
}

juce::String MeasureTool::start (const Request& r, double outRate, int outChannels)
{
    const std::lock_guard<std::mutex> one (startMtx);
    if (getStatus().state == "running") return "A measurement is already running.";
    if (r.channels.empty() || (int) r.channels.size() > maxChannels) return "Nothing to measure.";
    for (int c : r.channels) if (c >= (r.throughAll ? 8 : outChannels) || c < -1) return "This output channel does not exist.";

    if (simulate)
    {
        if (simulation.joinable()) simulation.join();
        simulatedChannels = juce::jlimit (2, maxChannels, outChannels);
        prepare (r, 48000.0, 48000.0);
        simulation = std::thread ([this] { runSimulation(); });
        return {};
    }
    if (outRate <= 0) return "No output is open.";

    juce::String err;
    const bool ran = messagethread::call ([&]
    {
        const auto name = devicelist::juceName (r.mic, true);
        if (name.isEmpty()) { err = "This microphone is not connected."; return; }
        type.reset (juce::AudioIODeviceType::createAudioIODeviceType_CoreAudio());
        type->scanForDevices();
        device.reset (type->createDevice ({}, name));
        if (device == nullptr) { err = "The microphone cannot be opened."; return; }

        // As it is: other apps, or VSC itself, may be using it.
        const double rate = device->getCurrentSampleRate();
        const int block = device->getCurrentBufferSizeSamples();
        juce::BigInteger ins, none;
        ins.setRange (0, juce::jmax (1, device->getInputChannelNames().size()), true);
        err = device->open (ins, none, rate, block > 0 ? block : device->getDefaultBufferSize());
        if (err.isNotEmpty()) { device.reset(); return; }
        prepare (r, device->getCurrentSampleRate(), outRate);
        device->start (this);
        active.store (true);
        startTimer (40);
    });
    return ran ? err : juce::String ("VSC is quitting.");
}

void MeasureTool::cancel()
{
    const std::lock_guard<std::mutex> one (startMtx);
    stopSimulation = true;
    if (simulation.joinable()) simulation.join();
    stopSimulation = false;
    messagethread::call ([this] { if (device) finish ("Cancelled"); });
}

void MeasureTool::audioDeviceError (const juce::String& message)
{
    juce::Logger::writeToLog ("Measurement microphone: " + message);
}

void MeasureTool::timerCallback()
{
    if (outputLost.load())
        finish ("The output changed during the measurement.");
    else if (recorded.load (std::memory_order_acquire) >= (int) recording.size())
        finish (played.load() >= startSamples.back() + (int) sweep.size() ? juce::String() : juce::String ("The output did not play."));
    else if (juce::Time::getMillisecondCounter() > deadline)
        finish (recorded.load() == 0 ? "The microphone delivers no sound." : "The measurement was interrupted.");
}

void MeasureTool::finish (const juce::String& reason)
{
    if (device) { stopTimer(); device->stop(); device->close(); device.reset(); }
    active.store (false);
    while (rendering.load()) juce::Thread::sleep (1);     // outClock is read below

    auto error = reason;
    if (error.isEmpty() && inClock.gaps() + outClock.gaps() > 0) error = "The sound was interrupted for a moment. Please measure again.";
    const double in = inClock.rate(), out = outClock.rate();
    const std::lock_guard<std::mutex> lk (mtx);
    status.state = error.isEmpty() ? "done" : "failed";
    status.error = error;
    status.progress = 1;
    status.samples = (int) recording.size();
    // More than 1000 ppm is not a clock but a stalled callback: then trust the nominal rates.
    if (const double q = in > 0 && out > 0 ? (in / status.inRate) / (out / status.outRate) : 1.0; std::abs (q - 1) < 1e-3)
        status.ratio = q;
}

void MeasureTool::render (float* const* bus, int numChannels, int numSamples, const juce::AudioIODeviceCallbackContext* c)
{
    const int at = played.load (std::memory_order_relaxed);
    outClock.add (at, simulate ? at / 48000.0 : c != nullptr && c->hostTimeNs != nullptr ? (double) *c->hostTimeNs * 1e-9 : now());
    for (int ch = 0; ch < numChannels; ++ch)
    {
        if (bus[ch] == nullptr) continue;
        juce::FloatVectorOperations::clear (bus[ch], numSamples);
        auto play = [&] (int from)
        {
            for (int i = juce::jmax (0, from - at); i < numSamples && at + i - from < (int) sweep.size(); ++i)
                bus[ch][i] += sweep[(size_t) (at + i - from)];
        };
        for (size_t k = 0; k < request.channels.size(); ++k)
            if (request.channels[k] == ch || (request.channels[k] < 0 && ch < 2)) play (startSamples[k]);
    }
    played.store (at + numSamples, std::memory_order_release);
}

void MeasureTool::record (const float* in, int numSamples, double time)
{
    const int at = recorded.load (std::memory_order_relaxed), n = juce::jmin (numSamples, (int) recording.size() - at);
    if (n <= 0) return;
    inClock.add (at, time);
    if (in != nullptr) std::copy (in, in + n, recording.begin() + at);
    recorded.store (at + n, std::memory_order_release);
}

void MeasureTool::audioDeviceIOCallbackWithContext (const float* const* in, int numIn, float* const* out, int numOut,
                                                    int numSamples, const juce::AudioIODeviceCallbackContext& c)
{
    for (int ch = 0; ch < numOut; ++ch)
        if (out[ch] != nullptr) juce::FloatVectorOperations::clear (out[ch], numSamples);
    record (request.micChannel >= 0 && request.micChannel < numIn ? in[request.micChannel] : nullptr, numSamples,
            c.hostTimeNs != nullptr ? (double) *c.hostTimeNs * 1e-9 : now());
}

// A small loudspeaker with a peak at 900 Hz and a dip at 3 kHz, a room mode at
// 60 Hz, and two reflections that move with every measurement, as they do when
// the microphone moves. The right loudspeaker is 2 dB louder at 200 Hz, and 12
// samples (9 cm) further away. Every further one is again 12 samples behind.
void MeasureTool::runSimulation()
{
    using T = vsc::FilterType;
    struct Path { std::vector<vsc::Coeffs> c; std::vector<vsc::BiquadState> z; std::vector<double> line = std::vector<double> (4096); };
    std::vector<Path> path ((size_t) simulatedChannels);
    for (size_t ch = 0; ch < path.size(); ++ch)
    {
        auto put = [&path, ch] (T kind, double f, double gain, double q) { path[ch].c.push_back (vsc::computeCoeffs (kind, f, gain, q, 48000)); path[ch].z.emplace_back(); };
        put (T::HighPass, 55, 0, 0.707); put (T::Peaking, 900, 6, 1.5); put (T::Peaking, 3000, -5, 2); put (T::Peaking, 60, 8, 6);
        if (ch == 1) put (T::Peaking, 200, 2, 1);
    }
    const int turn = getStatus().id, direct = 480, first = direct + 170 + 23 * (turn % 7), second = direct + 420 + 41 * (turn % 5);
    size_t w = 0;
    unsigned seed = 1;
    std::vector<std::array<float, 256>> space (path.size());
    std::vector<float*> bus;
    for (auto& s : space) bus.push_back (s.data());
    while (! stopSimulation && recorded.load() < (int) recording.size())
    {
        if (w % 2048 == 0) juce::Thread::sleep (1);        // about 40 times as fast as real
        simulate (bus.data(), (int) bus.size(), 256);
        float mic[256];
        for (int i = 0; i < 256; ++i)
        {
            for (size_t ch = 0; ch < path.size(); ++ch)
            {
                float x = bus[ch][i];
                for (size_t k = 0; k < path[ch].c.size(); ++k) x = path[ch].z[k].process (x, path[ch].c[k]);
                path[ch].line[w % 4096] = 0.25 * x;
            }
            auto at = [&] (int d) { double sum = 0; for (size_t ch = 0; ch < path.size(); ++ch) sum += path[ch].line[(w + 4096 - (size_t) d - 12 * ch) % 4096]; return sum; };
            seed = seed * 1664525u + 1013904223u;
            mic[i] = (float) (at (direct) + 0.45 * at (first) - 0.3 * at (second) + 2e-5 * ((double) (seed >> 9) / 4194304.0 - 1.0));
            ++w;
        }
        record (mic, 256, recorded.load() / 48000.0);      // faster than real, so not by the clock of the Mac
    }
    finish (stopSimulation ? "Cancelled" : juce::String());
}
