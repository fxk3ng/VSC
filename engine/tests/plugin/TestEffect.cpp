// A VST3 effect for the tests: a gain that can also delay its sound, return invalid
// samples, crash or hang. A file with that name in Contents/Resources of the plugin
// decides about the last two: "crash", "hang", "crash-when-run".
#include <csignal>
#include <unistd.h>
#include <juce_audio_processors/juce_audio_processors.h>

// Like a crash for whoever waits for it, but macOS writes no report about it.
static void die() { ::kill (::getpid(), SIGKILL); }

static bool told (const char* what)
{
    return juce::File::getSpecialLocation (juce::File::currentExecutableFile).getParentDirectory().getSiblingFile ("Resources").getChildFile (what).exists();
}

class TestEffect : public juce::AudioProcessor, private juce::AudioProcessorParameter::Listener
{
public:
    TestEffect() : AudioProcessor (BusesProperties().withInput ("In", juce::AudioChannelSet::stereo()).withOutput ("Out", juce::AudioChannelSet::stereo())
                                                    .withInput ("Side", juce::AudioChannelSet::stereo(), false))
    {
        if (told ("crash")) die();
        if (told ("hang")) for (;;) juce::Thread::sleep (1000);
        addParameter (gain  = new juce::AudioParameterFloat ({ "gain", 1 },  "Gain", 0.0f, 2.0f, 0.5f));
        addParameter (delay = new juce::AudioParameterInt   ({ "delay", 1 }, "Delay", 0, 4800, 0));
        addParameter (bad   = new juce::AudioParameterBool  ({ "bad", 1 },   "Bad", false));
        delay->addListener (this);
    }

    void prepareToPlay (double, int) override { line.setSize (2, 4801); line.clear(); at = 0; }
    void releaseResources() override {}
    void processBlock (juce::AudioBuffer<float>& b, juce::MidiBuffer&) override
    {
        if (crashNow) die();
        const int d = delay->get();
        for (int i = 0; i < b.getNumSamples(); ++i)
        {
            for (int c = 0; c < juce::jmin (2, getMainBusNumInputChannels()); ++c)
            {
                line.setSample (c, at, b.getSample (c, i));
                b.setSample (c, i, bad->get() ? std::numeric_limits<float>::quiet_NaN() : gain->get() * line.getSample (c, (at + 4801 - d) % 4801));
            }
            at = (at + 1) % 4801;
        }
    }

    bool isBusesLayoutSupported (const BusesLayout& l) const override
    {
        return l.getMainInputChannelSet() == l.getMainOutputChannelSet() && ! l.getMainOutputChannelSet().isDisabled() && l.getMainOutputChannelSet().size() <= 2;
    }
    void getStateInformation (juce::MemoryBlock& m) override
    {
        juce::MemoryOutputStream s (m, false);
        s.writeFloat (gain->get()); s.writeInt (delay->get());
    }
    void setStateInformation (const void* data, int size) override
    {
        juce::MemoryInputStream s (data, (size_t) size, false);
        *gain = s.readFloat(); *delay = s.readInt();
    }

    const juce::String getName() const override { return "VSC Test Effect"; }
    bool acceptsMidi() const override  { return false; }
    bool producesMidi() const override { return false; }
    double getTailLengthSeconds() const override { return 0; }
    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const juce::String getProgramName (int) override { return {}; }
    void changeProgramName (int, const juce::String&) override {}
    bool hasEditor() const override { return true; }
    juce::AudioProcessorEditor* createEditor() override { return new juce::GenericAudioProcessorEditor (*this); }

private:
    void parameterValueChanged (int, float) override { setLatencySamples (delay->get()); }
    void parameterGestureChanged (int, bool) override {}
    juce::AudioParameterFloat* gain; juce::AudioParameterInt* delay; juce::AudioParameterBool* bad;
    juce::AudioBuffer<float> line; int at = 0;
    const bool crashNow = told ("crash-when-run");
};

juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new TestEffect(); }
