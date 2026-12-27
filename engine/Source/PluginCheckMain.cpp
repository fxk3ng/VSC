// vsc-plugin-check — looks at one plugin, so that a plugin that crashes or
// hangs takes this little program with it and not the sound of the whole Mac.
//
// usage: vsc-plugin-check <plugin.vst3 or AudioUnit:...> <answer.xml> [<id>]
// Without an id it lists the plugins in the file. With one it runs that plugin the
// way VSC would. What is wrong ends up in the attribute "problem" of the answer.
#include <CoreFoundation/CoreFoundation.h>
#include <unistd.h>
#include "PluginHost.h"

// macOS says why it would not load the file; JUCE only says that it did not work.
// It is loaded here once, because macOS may ask the user about it, and JUCE would try
// several times.
static juce::String loadProblem (const juce::String& path)
{
    const auto url = CFURLCreateFromFileSystemRepresentation (nullptr, (const UInt8*) path.toRawUTF8(), (CFIndex) path.getNumBytesAsUTF8(), true);
    const auto bundle = url != nullptr ? CFBundleCreate (nullptr, url) : nullptr;
    if (bundle == nullptr) return "This is not a plugin, or it is damaged.";
    CFErrorRef error = nullptr;
    if (CFBundlePreflightExecutable (bundle, &error))
    {
        if (CFBundleLoadExecutable (bundle)) return {};
        const auto blocked = PluginHost::blockedText (path);
        return blocked.isNotEmpty() ? blocked : juce::String ("macOS does not load it.");
    }
    if (error != nullptr && CFErrorGetCode (error) == 3585)   // NSExecutableArchitectureMismatchError
       #if JUCE_ARM
        return "It is made for Intel Macs only. Its maker may have a version for Apple silicon.";
       #else
        return "It is not made for Intel Macs.";
       #endif
    return "macOS does not load it" + (error != nullptr ? ": " + juce::String::fromCFString (CFErrorCopyDescription (error)) : juce::String ("."));
}

static juce::String run (juce::AudioPluginFormat& format, const juce::PluginDescription& d, const juce::String& file)
{
    juce::String reason;
    auto p = format.createInstanceFromDescription (d, 48000.0, 512, reason);
    if (p == nullptr)
    {
        const auto problem = loadProblem (file);              // is it macOS, or the plugin itself?
        return problem.isNotEmpty() ? problem : juce::String ("The plugin itself reports an error when it starts. Its maker may have a newer version.");
    }
    if (! PluginSlot::arrange (*p, true)) return "It does not take in one or two channels and return as many.";
    p->setRateAndBufferSizeDetails (48000.0, 512);
    p->prepareToPlay (48000.0, 512);
    juce::AudioBuffer<float> b (juce::jmax (2, p->getTotalNumInputChannels(), p->getTotalNumOutputChannels()), 512);
    juce::MidiBuffer midi;
    juce::Random noise (1);
    for (int k = 0; k < 20; ++k)
    {
        for (int c = 0; c < b.getNumChannels(); ++c)
            for (int i = 0; i < b.getNumSamples(); ++i) b.setSample (c, i, 0.1f * (noise.nextFloat() - 0.5f));
        midi.clear();
        p->processBlock (b, midi);
    }
    juce::MemoryBlock state;
    p->getStateInformation (state);
    p->setStateInformation (state.getData(), (int) state.getSize());
    p->releaseResources();
    return {};
}

int main (int argc, char** argv)
{
    if (argc < 3) return 2;
    const juce::ScopedJuceInitialiser_GUI juceIsUp;
    const auto path = juce::String::fromUTF8 (argv[1]);
    juce::XmlElement answer ("PLUGINS");
    juce::OwnedArray<juce::PluginDescription> found;
    juce::String problem, file = path;
    std::unique_ptr<juce::AudioPluginFormat> format;
    if (audiounits::is (path))
    {
        format = std::make_unique<juce::AudioUnitPluginFormat>();
        for (auto& u : audiounits::all())
            if (u.d.fileOrIdentifier == path) { found.add (new juce::PluginDescription (u.d)); file = u.file; break; }
        if (found.isEmpty()) problem = "It is not installed any more.";
    }
    else
    {
        format = std::make_unique<juce::VST3PluginFormat>();
        problem = loadProblem (path);
        if (problem.isEmpty()) format->findAllTypesForFile (found, path);
        if (problem.isEmpty() && found.isEmpty()) problem = "There is no VST3 plugin in it that VSC can load.";
    }
    for (auto* d : found)
    {
        if (argc < 4) answer.addChildElement (d->createXml().release());
        else if (PluginHost::idOf (*d) == juce::String::fromUTF8 (argv[3])) problem = run (*format, *d, file);
    }
    if (problem.isNotEmpty()) answer.setAttribute ("problem", problem);
    answer.writeTo (juce::File (juce::String::fromUTF8 (argv[2])));
    ::_exit (0);                                              // nothing of the plugin's clean-up at exit
}
