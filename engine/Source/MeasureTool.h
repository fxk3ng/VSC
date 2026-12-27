#pragma once

#include <atomic>
#include <functional>
#include <mutex>
#include <thread>
#include <vector>
#include <juce_audio_devices/juce_audio_devices.h>
#include "BlockClock.h"

//==============================================================================
// Plays one exponential sweep on the output and records a microphone meanwhile.
// Several loudspeakers can take turns within one recording: then it also shows which
// of them arrives first, whatever the latency of the devices is.
//
// More than two overlap (Majdak, Balazs and Laback 2007): each starts about 2 s after the
// one before, long before that is over. In the impulse response they still lie apart,
// because a frequency is never played by two at a time. The distance leaves room for
// the decay of the bass and for the harmonics of the next one, which arrive before it:
// the second and third by 0.7 and 1.1 L.
//
// All analysis happens in the interface (webui/src/measure.ts), which knows the
// same formula for the sweep:
//     x(t) = sin (2 pi f1 L (e^(t/L) - 1)),   L = T / ln (f2/f1)
// with cosine fades of 50 ms at the start and 10 ms at the end.
//
// The microphone and the output usually run on different clocks. Both callbacks
// note the system time of each block; a straight line through those gives the
// true ratio of the two rates. On the output side that is the clock of the
// virtual device, which ClockLock keeps at the speed of the real output.
//
// The microphone is opened only for the measurement, at the rate it already has.
//==============================================================================
class MeasureTool : private juce::AudioIODeviceCallback,
                    private juce::Timer
{
public:
    static constexpr double lead = 0.6, tail = 1.6;       // seconds recorded before and after the sweep
    static constexpr double pause = 0.3;                  // between two loudspeakers. Their responses lie a whole sweep apart anyway
    static constexpr int maxChannels = 16;
    static constexpr float maxLevelDb = -6.0f;

    struct Request
    {
        juce::String mic;
        int micChannel = 0;
        std::vector<int> channels { -1 };                 // one after the other. -1: the first two together
        float levelDb = -30.0f;
        double seconds = 5.5;
        bool throughEq = false;                           // to check a correction
        bool throughAll = false;                          // the channels are signals in front of crossover and wires
    };
    struct Status
    {
        juce::String state { "idle" }, error;             // idle, running, done, failed
        int id = 0;
        double progress = 0;
        double inRate = 0, outRate = 0, ratio = 1;        // ratio: true speed of the mic clock against the output clock
        double f1 = 0, f2 = 0, seconds = 0, levelDb = 0;
        std::vector<double> starts;                       // when each loudspeaker begins, from the first one on
        int samples = 0;
    };

    ~MeasureTool() override;

    // Any thread except the audio and the message thread. Empty = started.
    juce::String start (const Request&, double outRate, int outChannels);
    void cancel();                                        // the same; also before the app quits
    Status getStatus() const;
    std::vector<float> getRecording() const;              // once the state is "done"

    // Audio thread. While a measurement runs, the output plays nothing but the
    // sweep. If begin() says so, call render(), and end() in every case.
    bool begin() { rendering.store (true); return active.load(); }
    void end()   { rendering.store (false); }
    bool isThroughEq() const { return request.throughEq; }
    bool isThroughAll() const { return request.throughAll; }
    bool isAtStart() const { return played.load() == 0; }
    void outputStopped() { outputLost.store (true); }
    void render (float* const* bus, int numChannels, int numSamples, const juce::AudioIODeviceCallbackContext*);

    // Test hook: a made-up loudspeaker and room instead of devices.
    std::function<void (float* const* bus, int numChannels, int numSamples)> simulate;
    int simulatedChannels = 2;

private:
    void audioDeviceIOCallbackWithContext (const float* const* in, int numIn, float* const* out, int numOut,
                                           int numSamples, const juce::AudioIODeviceCallbackContext&) override;
    void audioDeviceAboutToStart (juce::AudioIODevice*) override {}
    void audioDeviceStopped() override {}
    void audioDeviceError (const juce::String& message) override;
    void timerCallback() override;

    void prepare (const Request&, double inRate, double outRate);
    void finish (const juce::String& error);              // message thread, or the simulation
    void runSimulation();
    void record (const float* in, int numSamples, double time);

    Request request;
    std::vector<float> sweep, recording;
    std::atomic<bool> active { false }, rendering { false }, outputLost { false };
    std::atomic<int> played { 0 }, recorded { 0 };
    std::vector<int> startSamples;                        // of the output, for each loudspeaker
    BlockClock inClock, outClock;                         // each written by its own audio thread, read after the end

    std::unique_ptr<juce::AudioIODeviceType> type;
    std::unique_ptr<juce::AudioIODevice> device;
    juce::uint32 deadline = 0;
    std::thread simulation;
    std::atomic<bool> stopSimulation { false };

    mutable std::mutex mtx;                               // status; never taken on an audio thread
    std::mutex startMtx;
    Status status;
};
