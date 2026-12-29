#include "AudioEngine.h"
#include "SystemAudio.h"
#include "MessageThread.h"
#include "Permissions.h"
#include "Platform.h"
#include <algorithm>
#include <cstring>
#include <cmath>

AudioEngine::AudioEngine()
{
    // Device hot-plug / removal, see checkDevices().
    deviceManager.addChangeListener (this);
    router.onChange = [this] (const Router::Config* coming) { updateMicBlock (coming); };
    updateMicBlock();
    roomEq.setGlobal ({});
    if (std::getenv ("VSC_TEST_NO_AUDIO") != nullptr)
    {
        eq.prepare (48000.0); roomEq.prepare (48000.0);
        measure.simulate = [this] (float* const* bus, int channels, int samples)
        {
            const auto plan = outputPatch.get();
            if (measure.isThroughAll() && plan.signals && samples <= 256)
            {
                float space[Router::kMaxOut][256];
                float* signals[Router::kMaxOut];
                for (int c = 0; c < Router::kMaxOut; ++c) signals[c] = space[c];
                if (measure.isAtStart()) { bass.prepare (48000); signalPatch.prepare (48000); signalPatch.start (plan); }
                measure.render (signals, Router::kMaxOut, samples, nullptr);
                if (plan.sub) bass.process (signals, Router::kMaxOut, samples, plan.split);
                signalPatch.process (signals, Router::kMaxOut, bus, channels, samples);
            }
            else measure.render (bus, channels, samples, nullptr);
            if (measure.isThroughEq()) { eq.process (bus, channels, samples); roomEq.process (bus, channels, samples); }
        };
        if (std::getenv ("VSC_TEST_SIGNAL") != nullptr) testSignal = std::thread ([this] { runTestSignal(); });
    }
}

AudioEngine::~AudioEngine()
{
    stop();
    deviceManager.removeChangeListener (this);
}

static juce::String str (const std::string& s) { return juce::String::fromUTF8 (s.c_str(), (int) s.size()); }

// Empty if the virtual device may be read.
static juce::String permissionProblem()
{
    switch (permissions::microphone())
    {
        case permissions::State::granted: return {};
        case permissions::State::undecided:
            return "Waiting for you to allow microphone access. macOS uses this name for any audio input; VSC only reads its own virtual device.";
        case permissions::State::denied: break;
    }
    return "macOS blocks audio input for VSC. Allow it in System Settings > Privacy & Security > Microphone, then start VSC again.";
}

static bool contains (const std::vector<devicelist::DeviceInfo>& v, const juce::String& uid)
{
    return uid.isNotEmpty() && std::any_of (v.begin(), v.end(), [&uid] (auto& d) { return d.uid == uid; });
}

// Test hook: a file with one made-up output per line, "uid" or "uid|channels". Nothing is opened then.
static const char* testOutputs() { return std::getenv ("VSC_TEST_OUTPUTS"); }

std::vector<devicelist::DeviceInfo> AudioEngine::listOutputs()
{
    if (testOutputs() == nullptr) return devicelist::outputs();
    std::vector<devicelist::DeviceInfo> v;
    for (auto& line : juce::StringArray::fromLines (juce::File (juce::String (testOutputs())).loadFileAsString()))
        if (line.isNotEmpty())
        {
            devicelist::DeviceInfo d;
            d.uid = line.upToFirstOccurrenceOf ("|", false, false);
            d.name = "Test " + d.uid;
            d.outputChannels = line.containsChar ('|') ? line.fromFirstOccurrenceOf ("|", false, false).getIntValue() : 2;
            v.push_back (d);
        }
    return v;
}

juce::String AudioEngine::pickDefaultOutputUid()
{
    auto outs = listOutputs();
    // So that the first run makes sound without the user having to pick a device.
    const auto usual = str (systemaudio::usualOutput());
    for (auto& d : outs)
        if (d.uid.equalsIgnoreCase (usual))
            return d.uid;
    // Else the first plain device; an aggregate only if there is nothing else.
    for (auto& d : outs)
        if (! d.isAggregate)
            return d.uid;
    return outs.empty() ? juce::String() : outs.front().uid;
}

juce::String AudioEngine::start()
{
    started = true;   // enables hot-plug handling
    systemaudio::begin();
    const auto folder = platform::settingsFolder();
    folder.createDirectory();
    const auto note = folder.getChildFile ("output-switched-on-quit").getFullPathName().toStdString();
    OutputGuard::restoreVirtualOutput (note);
    outputGuard.start (platform::outputGuard().getFullPathName().toStdString(), systemaudio::loopbackUid(), note);
    devicelist::removeOldAggregates();
    checkDevices();
    startTimer (1000);
    if (permissions::microphone() == permissions::State::undecided)
        permissions::requestMicrophone ([alive = std::weak_ptr<int> (aliveToken), this]
                                        { if (! alive.expired()) { checkDevices(); input.checkDevice(); } });
    return currentPhysUid.isNotEmpty() ? juce::String() : status;
}

juce::String AudioEngine::switchOutput (const juce::String& uid)
{
    juce::String err;
    const bool ran = messagethread::call ([&]
    {
        err = moveTo (uid);
        if (err.isEmpty()) preferredUid = uid;
        publish();
    });
    return ran ? err : juce::String ("VSC is quitting.");
}

void AudioEngine::restoreOutput (const juce::String& uid)
{
    messagethread::call ([&] { preferredUid = uid; checkDevices(); });
}

juce::String AudioEngine::setAudioParams (double sampleRate, int bufferSize)
{
    juce::String err;
    const bool ran = messagethread::call ([&]
    {
        const auto oldRate = reqSampleRate.load();
        const auto oldSize = reqBufferSize.load();
        const auto uid = currentPhysUid;
        auto apply = [this, uid] (double rate, int size)
        {
            reqSampleRate = rate;
            reqBufferSize = size;
            input.setAudioParams (rate, size);             // keep both paths in sync
            if (! started || permissionProblem().isNotEmpty()) return juce::String();   // used when it opens
            closeDevices();
            return openOutput (uid);
        };
        err = apply (std::isfinite (sampleRate) ? juce::jmax (0.0, sampleRate) : 0.0, juce::jmax (0, bufferSize));
        if (err.isNotEmpty()) apply (oldRate, oldSize);    // the device refused: back to what worked
        if (input.isActive()) input.reopen();
        publish();
    });
    return ran ? err : juce::String ("VSC is quitting.");
}

// Device hot-plug / removal handler (message thread).
void AudioEngine::changeListenerCallback (juce::ChangeBroadcaster*) { checkDevices(); }

void AudioEngine::setMicMonitoring (bool on)
{
    if (micMonitoring.exchange (on) == on) return;
    juce::Logger::writeToLog (on ? "Microphone monitoring on" : "Microphone monitoring off");
    updateMicBlock();
}

// While the output is being rewired, both the present and the coming wires count, so
// the microphone is never open to a channel that is still, or already, played.
void AudioEngine::updateMicBlock (const Router::Config* coming)
{
    std::lock_guard<std::mutex> lk (micBlockMtx);
    const auto now = router.getConfig();
    Router::OutputMask blocked {};
    if (! micMonitoring.load())
        for (size_t ch = 0; ch < blocked.size(); ++ch)
            for (size_t o = 0; o < now.wire[ch].size(); ++o)
                blocked[ch] = blocked[ch] || now.wire[ch][o] || (coming != nullptr && coming->wire[ch][o])
                           || mixNow[ch][o] != 0.0f || mixBefore[ch][o] != 0.0f;
    input.getRouter().setBlocked (blocked);
}

void AudioEngine::timerCallback()
{
    if (retry && juce::Time::getMillisecondCounter() - lastFailure > 3000) checkDevices();
    appWriter.keepRunning();
    input.checkDevice();
    // A howl needs a microphone that can hear the speakers.
    feedbackGuard.setArmed (input.isActive() || systemaudio::microphoneInUseByOthers());
}

// The input is ALWAYS the virtual device: if JUCE fell back to another one (the
// built-in mic, say, when the output vanished) this closes it. The output is the
// device the user chose whenever it is connected; otherwise the one that is open,
// else the built-in speakers, else none.
void AudioEngine::checkDevices()
{
    if (! started || reactingToChange) return;
    if (const auto problem = permissionProblem(); problem.isNotEmpty())
    {
        status = problem;
        publish();
        return;
    }
    if (retry && juce::Time::getMillisecondCounter() - lastFailure <= 3000) return;   // the timer comes back to it

    const auto outs = listOutputs();
    const auto want = contains (outs, preferredUid)   ? preferredUid
                    : contains (outs, currentPhysUid) ? currentPhysUid : pickDefaultOutputUid();
    const auto name = devicelist::juceName (str (systemaudio::loopbackUid()), true);
    const bool open = loopbackName.isNotEmpty() && name == loopbackName
                   && deviceManager.getCurrentAudioDevice() != nullptr
                   && deviceManager.getAudioDeviceSetup().inputDeviceName == loopbackName;

    if (! open || want != currentPhysUid)
    {
        closeDevices();
        openOutput (want);
        appWriter.keepRunning();
    }
    publish();
}

juce::String AudioEngine::moveTo (const juce::String& uid)
{
    if (! contains (listOutputs(), uid)) return "This output is not connected.";
    if (testOutputs() != nullptr)
    {
        for (auto& d : listOutputs()) if (d.uid == uid) currentPhysOutChannels = d.outputChannels;
        if (chooseOutputPlan) takePlan (chooseOutputPlan (uid));
        currentPhysUid = uid;
        return {};
    }
    if (const auto problem = permissionProblem(); problem.isNotEmpty()) return status = problem;
    const auto before = currentPhysUid;
    const auto planBefore = outputPatch.get();
    closeDevices();
    const auto err = openOutput (uid);
    if (err.isNotEmpty() && before != uid)
    {
        closeDevices();
        openOutput (before, &planBefore);                  // better the old output than silence
    }
    return err;
}

void AudioEngine::setOutputPlan (const OutputPatch::Plan& p)
{
    if (outputPatch.get() != p) measure.outputStopped();   // it would go on with other loudspeakers
    takePlan (p);
}

// The microphone is kept from the channels before they are connected, and until they no longer are.
void AudioEngine::setSourceMix (const SourceMix::Config& c, const std::array<int, Router::kMaxIn>& channels)
{
    {
        const std::lock_guard<std::mutex> lk (micBlockMtx);
        for (size_t i = 0; i < mixNow.size(); ++i) for (size_t o = 0; o < mixNow[i].size(); ++o) if (mixNow[i][o] != 0.0f) mixBefore[i][o] = 1.0f;
        mixNow = c.on ? c.gain : SourceMix::Gains {};
        mixed = c.on;
        carried = channels;
    }
    updateMicBlock();
    sourceMix.set (c);
}

void AudioEngine::takePlan (const OutputPatch::Plan& p)
{
    std::array<int, Router::kMaxIn> channels;
    bool named;
    { const std::lock_guard<std::mutex> lk (micBlockMtx); channels = carried; named = mixed; mixBefore = {}; }
    systemaudio::setLoopbackChannels (channels, named);
    outputPatch.set (p);
    updateMicBlock();
}

void AudioEngine::closeDevices()
{
    // Closing sends change messages; they arrive later and find nothing to do.
    clockLock.stop();
    deviceManager.removeAudioCallback (this);
    deviceManager.closeAudioDevice();
}

// Opens the virtual device as the input and the chosen device as the output;
// JUCE connects the two. The engine never writes to the virtual device here, so
// its loopback stays intact. ClockLock keeps the two devices in step.
juce::String AudioEngine::openOutput (juce::String uid, const OutputPatch::Plan* plan)
{
    const juce::ScopedValueSetter<bool> guard (reactingToChange, true);
    auto fail = [this] (const juce::String& text)
    {
        status = text;
        retry = true;
        lastFailure = juce::Time::getMillisecondCounter();
        juce::Logger::writeToLog (status);
        return text;
    };

    // Fine on headphones, a howl on the speakers they fall back to when unplugged.
    if (uid != currentPhysUid) setMicMonitoring (false);

    currentPhysUid = {};
    currentPhysOutChannels = 0;
    loopbackName = {};

    const auto loopback = systemaudio::loopbackDevice();
    if (loopback == systemaudio::noDevice)
        return fail (systemaudio::loopbackMissing());
    const bool adjustable = ClockLock::prepare (loopback);

    if (deviceManager.getAvailableDeviceTypes().isEmpty())
        deviceManager.initialiseWithDefaultDevices (256, 256);
    for (auto* type : deviceManager.getAvailableDeviceTypes())
        type->scanForDevices();

    const auto inName  = devicelist::juceName (str (systemaudio::uid (loopback)), true);
    const auto outName = uid.isNotEmpty() ? devicelist::juceName (uid, false) : juce::String();
    if (uid.isNotEmpty() && outName.isEmpty()) return fail ("This output is not connected.");

    auto setup = deviceManager.getAudioDeviceSetup();
    setup.inputDeviceName  = inName;
    setup.outputDeviceName = outName;                      // empty: the input runs on, nothing is played
    setup.useDefaultInputChannels  = false;
    setup.useDefaultOutputChannels = false;
    setup.inputChannels.clear();  setup.inputChannels.setRange (0, 64, true);
    setup.outputChannels.clear();
    if (outName.isNotEmpty()) setup.outputChannels.setRange (0, 64, true);
    if (reqSampleRate.load() > 0.0) setup.sampleRate = reqSampleRate.load();
    if (reqBufferSize.load() > 0)   setup.bufferSize = reqBufferSize.load();

    // audioDeviceAboutToStart runs inside setAudioDeviceSetup and needs both.
    loopbackName = inName;
    const auto device = systemaudio::deviceForUid (uid.toStdString());
    if (uid.isNotEmpty()) currentPhysOutChannels = juce::jmax (1, systemaudio::channels (device, false));
    if (plan != nullptr)       takePlan (*plan);
    else if (chooseOutputPlan) takePlan (chooseOutputPlan (uid));

    const auto err = deviceManager.setAudioDeviceSetup (setup, true);
    if (err.isNotEmpty())
    {
        loopbackName = {};
        currentPhysOutChannels = 0;
        return fail ((outName.isEmpty() ? inName : outName) + " cannot be opened: " + err);
    }

    deviceManager.addAudioCallback (this);
    currentPhysUid = uid;
    retry = false;
    status = uid.isEmpty() ? juce::String ("No output device connected") : "Running: " + inName + " -> " + outName;
    if (uid.isNotEmpty() && adjustable) clockLock.start (loopback, device);
    juce::Logger::writeToLog (status);
    return {};
}

void AudioEngine::publish()
{
    DeviceState s;
    s.status = status;
    s.outputUid = currentPhysUid;
    s.preferredOutputUid = preferredUid.isNotEmpty() ? preferredUid : currentPhysUid;
    s.sampleRate = reqSampleRate;
    s.bufferSize = reqBufferSize;
    if (auto* d = deviceManager.getCurrentAudioDevice())
    {
        s.sampleRate = d->getCurrentSampleRate();
        s.bufferSize = d->getCurrentBufferSizeSamples();
        for (auto v : d->getAvailableSampleRates()) s.sampleRates.push_back (v);
        for (auto v : d->getAvailableBufferSizes()) s.bufferSizes.push_back (v);
    }
    { std::lock_guard<std::mutex> lk (stateMtx); state = std::move (s); }

    if (started) outputGuard.setOutput (currentPhysUid.toStdString());
    if (currentPhysUid != reportedUid)
    {
        reportedUid = currentPhysUid;
        if (onOutputChanged) onOutputChanged (currentPhysUid);
    }
}

void AudioEngine::stop()
{
    stopTimer();
    started = false;
    measure.cancel();
    stopTestSignal = true;
    if (testSignal.joinable()) testSignal.join();
    outputGuard.release();             // the Mac plays through its own output again
    clockLock.stop();

    // Order matters on quit: stop the writer callback first (nothing pulls the
    // per-app rings any more), then tear the taps down deterministically, and only
    // then close the devices. Leaving the taps to the destructor meant tap teardown
    // raced the device shutdown while audio was still flowing.
    appWriter.stop();
    appMixer.shutdown();
    input.stop();
    analyzerIn.stop();
    analyzerOutMono.stop();
    analyzerOutL.stop();
    analyzerOutR.stop();
    deviceManager.removeAudioCallback (this);
    deviceManager.closeAudioDevice();
    plugins.shutdown();
}

void AudioEngine::audioDeviceAboutToStart (juce::AudioIODevice* device)
{
    // The input must be the virtual device; if it is not, the callback refuses to
    // route. This covers the moment in which JUCE falls back to another input.
    routingSafe.store (loopbackName.isNotEmpty()
                       && deviceManager.getAudioDeviceSetup().inputDeviceName == loopbackName,
                       std::memory_order_relaxed);


    prepareAll (device->getCurrentSampleRate(), device->getCurrentBufferSizeSamples());
}

void AudioEngine::prepareAll (double sr, int blockSize)
{
    router.prepare (sr);
    plugin.prepare (sr, blockSize);
    eq.prepare (sr);
    roomEq.prepare (sr);
    analyzerIn.prepare (sr);       analyzerIn.start();
    monitor.prepare (sr);
    outputPatch.prepare (sr);
    sourceMix.prepare (sr);
    upmix.prepare (sr);
    bass.prepare (sr);
    signalPatch.prepare (sr);
    noise.prepare (sr);
    for (auto* list : { front, signal })
        for (int c = 0; c < Router::kMaxOut; ++c) list[c].assign ((size_t) juce::jmax (4096, blockSize), 0.0f);
    feedbackGuard.prepare (sr);
    meterTau = PeakMeter::fallSeconds * sr;
    analyzerOutMono.prepare (sr);  analyzerOutMono.start();
    analyzerOutL.prepare (sr);     analyzerOutL.start();
    analyzerOutR.prepare (sr);     analyzerOutR.start();
}

// Test hook: the whole chain without a device. Input 1/2 get noise that is alike in both
// (a phantom centre) and, 10 dB below, noise of their own; input 3 a noise 20 dB below.
void AudioEngine::runTestSignal()
{
    constexpr int block = 256, most = 16;
    std::vector<std::vector<float>> in (16, std::vector<float> (block)), out (most, std::vector<float> (block));
    const float* i[16]; float* o[most];
    for (size_t c = 0; c < 16; ++c) i[c] = in[c].data();
    for (size_t c = 0; c < most; ++c) o[c] = out[c].data();
    prepareAll (48000.0, block);
    routingSafe = true;
    juce::Random random (1);
    auto some = [&random] (float level) { return level * (random.nextFloat() - 0.5f); };
    const bool all = std::strcmp (std::getenv ("VSC_TEST_SIGNAL"), "all") == 0;        // in every channel something of its own
    for (auto next = std::chrono::steady_clock::now(); ! stopTestSignal; next += std::chrono::microseconds (5333))
    {
        for (int n = 0; n < block; ++n)
        {
            const float same = some (0.3f);
            in[0][(size_t) n] = same + some (0.1f); in[1][(size_t) n] = same + some (0.1f); in[2][(size_t) n] = some (0.03f);
            if (all) for (auto& c : in) c[(size_t) n] = some (0.1f);
        }
        audioDeviceIOCallbackWithContext (i, 16, o, juce::jmin (most, currentPhysOutChannels.load()), block, {});
        std::this_thread::sleep_until (next);
    }
}

void AudioEngine::audioDeviceStopped()
{
    measure.outputStopped();
    routingSafe.store (false, std::memory_order_relaxed);
    plugin.stopped();
    analyzerIn.stop();
    analyzerOutMono.stop();
    analyzerOutL.stop();
    analyzerOutR.stop();
}

void AudioEngine::audioDeviceIOCallbackWithContext (const float* const* inputChannelData,
                                                    int numInputChannels,
                                                    float* const* outputChannelData,
                                                    int numOutputChannels,
                                                    int numSamples,
                                                    const juce::AudioIODeviceCallbackContext& context)
{
    const juce::ScopedNoDenormals noDenormals;

    // Start from silence on every output channel.
    for (int ch = 0; ch < numOutputChannels; ++ch)
        if (outputChannelData[ch] != nullptr)
            juce::FloatVectorOperations::clear (outputChannelData[ch], numSamples);

    // Safety: if the open input isn't VSC (e.g. JUCE briefly fell back to the mic
    // during an output hot-plug), never route it — leave outputs silent.
    if (! routingSafe.load (std::memory_order_relaxed))
    {
        lastNumIn.store  (numInputChannels,  std::memory_order_relaxed);
        lastNumOut.store (numOutputChannels, std::memory_order_relaxed);
        callbackCount.fetch_add (1, std::memory_order_relaxed);
        return;
    }

    auto peak = [numSamples] (const float* p) -> float
    {
        if (p == nullptr) return 0.0f;
        auto r = juce::Range<float>::findMinAndMax (p, numSamples);
        return juce::jmax (std::abs (r.getStart()), std::abs (r.getEnd()));
    };

    // Diagnostics: peak across ALL input channels.
    float inMax = 0.0f;
    for (int c = 0; c < numInputChannels; ++c)
        inMax = juce::jmax (inMax, peak (inputChannelData[c]));

    // Gather the 16 channels of the virtual device.
    const float* vscIn[Router::kMaxIn] = {};
    int numVscIn = 0;
    for (int i = 0; i < Router::kMaxIn; ++i)
        if (i < numInputChannels) { vscIn[i] = inputChannelData[i]; numVscIn = i + 1; }

    // The output bus: all channels of the device, or the pair that was chosen.
    float* outBus[OutputPatch::kMaxBus] = {};
    int busN = outputPatch.connect (outputChannelData, juce::jmin (currentPhysOutChannels.load (std::memory_order_relaxed), numOutputChannels),
                                          outBus, OutputPatch::kMaxBus);
    const auto& plan = outputPatch.playing();
    const bool began = outputPatch.began();
    if (began) noise.skip();                                                 // its channels were those of the plan before
    if (began) sourceMix.start (plan);
    if (began && plan.signals) { upmix.start (plan.layout, plan.sub); bass.start(); signalPatch.start (plan); }
    if (plan.signals && numSamples > (int) front[0].size()) busN = 0;       // more than the device said: cannot happen, but must not crash

    // Route: VSC 16 in -> N out (per-in/out gain + phase, wire sum or the mix of the source, master).
    // During a measurement the sweep takes the place of all that. Mono, dim, mute
    // and the howling protection (which would take the sweep for a howl) stay out
    // of its way; its level is limited instead. So does the plugin: what is measured
    // and corrected are the loudspeakers.
    const bool measuring = measure.begin();
    const bool whole = measuring && measure.isThroughAll() && plan.signals;          // the sweep takes the place of one signal instead
    const bool bussed = plan.signals && busN >= 1 && (! measuring || whole);
    const auto shape = Upmix::shape (plan.layout, plan.sub);
    float* frontBus[OutputPatch::kMaxBus];
    for (int c = 0; c < OutputPatch::kMaxBus; ++c) frontBus[c] = ! bussed ? outBus[c] : c < Router::kMaxOut ? front[c].data() : nullptr;
    float* signals[Router::kMaxOut] = {};
    if (bussed) for (int c = 0; c < shape.count; ++c) if (shape.role[(size_t) c] >= 0) signals[c] = signal[c].data();
    if (measuring) { measure.render (whole ? signals : outBus, whole ? shape.count : busN, numSamples, &context); plugin.skip(); upmix.skip(); noise.skip(); }
    else
    {
        const int frontN = bussed ? shape.count : busN;
        const bool mixes = sourceMix.isOn();
        float level = 1.0f;
        if (mixes)
        {
            sourceMix.listen (vscIn, numVscIn, numSamples);
            level = sourceMix.level (router.pullInputs(), plan.upmix ? upmix.getGrowth() : 1.0f);
        }
        router.process (vscIn, numVscIn, frontBus, frontN, numSamples, bussed, mixes ? &sourceMix.gains() : nullptr, level,
                        bussed && plan.layout == Upmix::two ? 2 : Router::kMaxOut);          // 2.1 has wires for left and right only
        plugin.process (frontBus, frontN, numSamples);
        if (! bussed) noise.process (outBus, busN, numSamples);
        if (bussed)
        {
            monitor.foldFront (frontBus, numSamples);
            if (plan.upmix) upmix.process (frontBus, frontN, signals, frontN, numSamples);
            else for (int c = 0; c < shape.count; ++c)
                if (signals[c] != nullptr) std::copy (frontBus[c], frontBus[c] + numSamples, signals[c]);
        }
    }
    float peaks[Router::kMaxOut] = {};
    if (bussed)
    {
        if (plan.sub) bass.process (signals, shape.count, numSamples, plan.split);
        signalPatch.process (signals, shape.count, outBus, busN, numSamples);
        if (! measuring) noise.process (outBus, busN, numSamples);
        router.finish (outBus, busN, numSamples);
        for (int c = 0; c < shape.count; ++c)
            if (signals[c] != nullptr) peaks[c] = juce::jmax (peak (signals[c]), plan.upmix && ! measuring ? upmix.getAlone (c) : 0.0f);
    }
    const bool useEq = ! measuring || measure.isThroughEq();
    measure.end();

    if (busN > 0 && outBus[0] != nullptr)
    {
        float* a = outBus[0];
        float* b = (busN > 1 && outBus[1] != nullptr) ? outBus[1] : outBus[0];

        // Pre-EQ (after routing and plugin) spectrum, mono-summed.
        const float* const c = bussed && ! measuring ? frontBus[0] : a;
        const float* const d = bussed && ! measuring ? frontBus[1] : b;
        for (int i = 0; i < numSamples; ++i) analyzerIn.pushSample (0.5f * (c[i] + d[i]));

        if (useEq)
        {
            eq.process (outBus, busN, numSamples);
            roomEq.process (outBus, busN, numSamples);
        }

        // Mono / dim / mute, before the meters, spectrum and guard, so all of them
        // reflect what actually leaves the device.
        if (measuring) {}
        else if (bussed) monitor.levelOnly (outBus, busN, numSamples);
        else monitor.process (outBus, busN, numSamples);

        // Post-EQ spectrum: mono downmix + per channel (a/b now hold EQ'd audio).
        const int own = bussed ? signalPatch.centreOutput() : -1;                                       // the centre, on a channel of its own
        const float* const middle = own >= 0 && own < busN ? outBus[own] : nullptr;
        for (int i = 0; i < numSamples; ++i) analyzerOutMono.pushSample (0.5f * (a[i] + b[i]) + (middle != nullptr ? 0.7071f * middle[i] : 0.0f));
        for (int i = 0; i < numSamples; ++i) analyzerOutL.pushSample (a[i]);
        for (int i = 0; i < numSamples; ++i) analyzerOutR.pushSample (b[i]);

        // Last stage before the device: catch and tame acoustic feedback so a
        // howl can't reach the speakers/ears. Works on every output channel in place.
        if (! measuring) feedbackGuard.process (outBus, busN, numSamples);
        else for (int o = 0; o < busN; ++o)
            if (outBus[o] != nullptr) juce::FloatVectorOperations::clip (outBus[o], outBus[o], -0.8f, 0.8f, numSamples);
    }

    outputPatch.fade (outBus, busN, numSamples);

    // Per-channel meters (peak with decay): VSC inputs pre-route, outputs post-EQ.
    const float decay = (float) std::exp (-numSamples / meterTau);   // same fall at any buffer size
    for (int i = 0; i < Router::kMaxIn; ++i)
    {
        const float p = (i < numVscIn) ? peak (vscIn[i]) : 0.0f;
        auto& m = inMeter[(size_t) i];
        m.store (juce::jmax (p, m.load (std::memory_order_relaxed) * decay), std::memory_order_relaxed);
    }
    for (int o = 0; o < OutputPatch::kMaxBus; ++o)
    {
        const float p = (o < busN) ? peak (outBus[o]) : 0.0f;
        auto& m = outMeter[(size_t) o];
        m.store (juce::jmax (p, m.load (std::memory_order_relaxed) * decay), std::memory_order_relaxed);
        if (o >= Router::kMaxOut) continue;
        auto& u = signalMeter[(size_t) o];
        u.store (juce::jmax (peaks[o], u.load (std::memory_order_relaxed) * decay), std::memory_order_relaxed);
    }

    inPeak.store (inMax, std::memory_order_relaxed);
    outPeak.store (juce::jmax (peak (outBus[0]), peak (busN > 1 ? outBus[1] : outBus[0])), std::memory_order_relaxed);
    lastNumIn.store (numInputChannels, std::memory_order_relaxed);
    lastNumOut.store (numOutputChannels, std::memory_order_relaxed);
    callbackCount.fetch_add (1, std::memory_order_relaxed);
}
