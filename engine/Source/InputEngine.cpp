#include "InputEngine.h"
#include "CoreAudioUtil.h"
#include "MessageThread.h"
#include "Permissions.h"

InputEngine::InputEngine()
{
    // Default mixer: inject mic ch1/ch2 into VSC output channels 3/4 (0-indexed
    // 2/3) so the processed input is DAW-recordable but not monitored by the
    // output path (which defaults to VSC 1/2). Persisted state overrides this.
    Router::Config c;
    if (Router::kMaxOut > 3) { c.wire[0][2] = true; c.wire[1][3] = true; }
    else                     { c.wire[0][0] = true; }
    routerIn.setConfig (c);

    dm.addChangeListener (this);
}

InputEngine::~InputEngine()
{
    dm.removeChangeListener (this);
    stop();
}

juce::String InputEngine::switchInput (const juce::String& inputUid)
{
    juce::String err;
    const bool ran = messagethread::call ([&]
    {
        stop();
        const bool off = inputUid.isEmpty() || inputUid.equalsIgnoreCase ("none");
        if (off) { preferredUid = {}; status = "input: off"; }
        else     { err = openInput (inputUid); if (err.isEmpty()) preferredUid = inputUid; }
        publish();
    });
    return ran ? err : juce::String ("Shutting down");
}

void InputEngine::restoreInput (const juce::String& inputUid)
{
    messagethread::call ([&] { preferredUid = inputUid; lastFailure = 0; checkDevice(); publish(); });
}

void InputEngine::reopen()
{
    const auto uid = currentInputUid;
    stop();
    openInput (uid);
    publish();
}

void InputEngine::checkDevice()
{
    if (preferredUid.isEmpty() || permissions::microphone() != permissions::State::granted) return;
    bool present = false;
    for (auto& d : listInputs()) present = present || d.uid == preferredUid;

    if (active && ! present)
    {
        stop();
        status = "input: off (device disconnected)";
        juce::Logger::writeToLog (status);
        publish();
    }
    else if (! active && present && (lastFailure == 0 || juce::Time::getMillisecondCounter() - lastFailure > 3000))
    {
        lastFailure = openInput (preferredUid).isEmpty() ? 0 : juce::jmax (1u, juce::Time::getMillisecondCounter());
        publish();
    }
}

void InputEngine::publish()
{
    std::lock_guard<std::mutex> lk (stateMtx);
    pubUid = currentInputUid;
    pubPreferred = preferredUid;
    pubStatus = status;
}

juce::String InputEngine::openInput (juce::String inputUid)
{
    if (std::getenv ("VSC_TEST_NO_AUDIO") != nullptr) return status = "input: off (test without audio)";

    // Resolve the chosen physical input device and the virtual one.
    const auto micName  = devicelist::juceName (inputUid, true);
    const auto loopName = devicelist::juceName (juce::String (coreaudio::loopbackUid()), false);
    if (micName.isEmpty() || loopName.isEmpty())
    {
        status = micName.isEmpty() ? "Unknown input device: " + inputUid : juce::String ("The virtual audio device is missing");
        juce::Logger::writeToLog (status);
        return status;
    }

    if (dm.getAvailableDeviceTypes().isEmpty())
        dm.initialiseWithDefaultDevices (256, 256);
    for (auto* type : dm.getAvailableDeviceTypes())
        type->scanForDevices();

    // Set our identity BEFORE opening: setAudioDeviceSetup(..., true) fires
    // audioDeviceAboutToStart synchronously, which computes routingSafe from
    // chosenInputName — so it must already be the mic's name, or the callback
    // would refuse to route (no processing, no meters).
    chosenInputName = micName;
    physInChannels  = juce::jmax (1, coreaudio::channels (coreaudio::deviceForUid (inputUid.toStdString()), true));
    currentInputUid = inputUid;

    auto setup = dm.getAudioDeviceSetup();
    setup.inputDeviceName  = micName;        // physical mic / interface
    setup.outputDeviceName = loopName;       // inject into the loopback
    setup.useDefaultInputChannels  = false;
    setup.useDefaultOutputChannels = false;
    setup.inputChannels.clear();  setup.inputChannels.setRange  (0, 64, true);
    setup.outputChannels.clear(); setup.outputChannels.setRange (0, 64, true);
    if (reqSampleRate > 0.0) setup.sampleRate = reqSampleRate;
    if (reqBufferSize > 0)   setup.bufferSize = reqBufferSize;

    const auto err = dm.setAudioDeviceSetup (setup, true);
    if (err.isNotEmpty())
    {
        chosenInputName = {}; currentInputUid = {}; physInChannels = 0;
        status = "Failed to open " + micName + " -> " + loopName + ": " + err;
        juce::Logger::writeToLog (status);
        return status;
    }

    dm.addAudioCallback (this);
    active = true;
    status = "Input: " + micName + " -> " + loopName;
    juce::Logger::writeToLog (status);
    return {};
}

void InputEngine::stop()
{
    routingSafe.store (false, std::memory_order_relaxed);
    analyzerRaw.stop();
    analyzerProc.stop();
    dm.removeAudioCallback (this);
    dm.closeAudioDevice();
    active = false;
    currentInputUid = {};
    chosenInputName = {};
    physInChannels = 0;
}

void InputEngine::changeListenerCallback (juce::ChangeBroadcaster*) { checkDevice(); }

void InputEngine::audioDeviceAboutToStart (juce::AudioIODevice*)
{
    const double sr = dm.getCurrentAudioDevice() != nullptr
                        ? dm.getCurrentAudioDevice()->getCurrentSampleRate() : 48000.0;
    meterTau = PeakMeter::fallSeconds * sr;
    routerIn.prepare (sr);
    eqIn.prepare (sr);
    analyzerRaw.prepare (sr);  analyzerRaw.start();
    analyzerProc.prepare (sr); analyzerProc.start();
    const int block = dm.getCurrentAudioDevice() != nullptr
                        ? dm.getCurrentAudioDevice()->getCurrentBufferSizeSamples() : 1024;
    scratch.setSize (Router::kMaxIn, juce::jmax (1024, block), false, false, true);
    plugin.prepare (sr, block);
    // Safe to route only when the open input really is the device we chose.
    routingSafe.store (dm.getAudioDeviceSetup().inputDeviceName == chosenInputName
                       && chosenInputName.isNotEmpty(), std::memory_order_relaxed);
}

void InputEngine::audioDeviceStopped()
{
    routingSafe.store (false, std::memory_order_relaxed);
    plugin.stopped();
    analyzerRaw.stop();
    analyzerProc.stop();
}

void InputEngine::audioDeviceIOCallbackWithContext (const float* const* inputChannelData,
                                                    int numInputChannels,
                                                    float* const* outputChannelData,
                                                    int numOutputChannels,
                                                    int numSamples,
                                                    const juce::AudioIODeviceCallbackContext&)
{
    const juce::ScopedNoDenormals noDenormals;

    // Start from silence on every VSC output channel.
    for (int ch = 0; ch < numOutputChannels; ++ch)
        if (outputChannelData[ch] != nullptr)
            juce::FloatVectorOperations::clear (outputChannelData[ch], numSamples);

    if (! routingSafe.load (std::memory_order_relaxed))
        return;   // input isn't the chosen device — never inject anything

    auto peak = [numSamples] (const float* p) -> float
    {
        if (p == nullptr) return 0.0f;
        auto r = juce::Range<float>::findMinAndMax (p, numSamples);
        return juce::jmax (std::abs (r.getStart()), std::abs (r.getEnd()));
    };

    // Gather the physical input (mic) channels.
    const float* mic[Router::kMaxIn] = {};
    int nMic = 0;
    const int wantIn = juce::jmin (physInChannels.load (std::memory_order_relaxed), numInputChannels, Router::kMaxIn);
    for (int i = 0; i < wantIn; ++i) { mic[i] = inputChannelData[i]; nMic = i + 1; }

    // VSC destination channels (its 16 outputs; Router addresses up to kMaxOut).
    const int busN = juce::jlimit (0, Router::kMaxOut, numOutputChannels);
    float* vscOut[Router::kMaxOut] = {};
    for (int o = 0; o < busN; ++o) vscOut[o] = outputChannelData[o];

    // mic -> input EQ (per input channel) -> plugin -> input mixer -> VSC out. EQ runs on a
    // writable copy of the mic so per-channel EQ maps to the INPUT channels.
    const int ns = juce::jmin (numSamples, scratch.getNumSamples());
    float* scr[Router::kMaxIn] = {};
    for (int i = 0; i < nMic; ++i)
    {
        scratch.copyFrom (i, 0, mic[i], ns);
        scr[i] = scratch.getWritePointer (i);
    }
    // Raw spectrum (mono sum of the mic, pre-EQ).
    const float invN = nMic > 0 ? 1.0f / (float) nMic : 0.0f;
    for (int n = 0; n < ns; ++n)
    {
        float s = 0.0f; for (int i = 0; i < nMic; ++i) s += scr[i][n];
        analyzerRaw.pushSample (s * invN);
    }
    eqIn.process (scr, nMic, ns);
    // Processed spectrum (mono sum, post-EQ, before the plugin).
    for (int n = 0; n < ns; ++n)
    {
        float s = 0.0f; for (int i = 0; i < nMic; ++i) s += scr[i][n];
        analyzerProc.pushSample (s * invN);
    }
    plugin.process (scr, nMic, ns);
    routerIn.process (const_cast<const float* const*> (scr), nMic, vscOut, busN, ns);

    // Meters (peak with decay).
    const float decay = (float) std::exp (-numSamples / meterTau);   // same fall at any buffer size
    for (int i = 0; i < Router::kMaxIn; ++i)
    {
        const float p = (i < nMic) ? peak (mic[i]) : 0.0f;
        auto& m = inMeter[(size_t) i];
        m.store (juce::jmax (p, m.load (std::memory_order_relaxed) * decay), std::memory_order_relaxed);
    }
    for (int o = 0; o < Router::kMaxOut; ++o)
    {
        const float p = (o < busN) ? peak (vscOut[o]) : 0.0f;
        auto& m = outMeter[(size_t) o];
        m.store (juce::jmax (p, m.load (std::memory_order_relaxed) * decay), std::memory_order_relaxed);
    }
}
