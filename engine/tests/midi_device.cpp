// A MIDI device made of nothing, for server_integration.py: it is there as long as this runs, and
// sends what comes in, one message in each line, such as "b0 07 40".
//
// usage: vsc_midi_device <name>
#include <juce_audio_devices/juce_audio_devices.h>
#include <cstdio>

int main (int argc, char** argv)
{
    const juce::ScopedJuceInitialiser_GUI juceIsUp;
    const auto out = juce::MidiOutput::createNewDevice (juce::String::fromUTF8 (argc > 1 ? argv[1] : "VSC Test Device"));
    std::puts (out != nullptr ? "ready" : "none"); std::fflush (stdout);
    char line[64];
    unsigned s = 0, a = 0, b = 0;
    while (out != nullptr && std::fgets (line, sizeof line, stdin) != nullptr)
        if (std::sscanf (line, "%x %x %x", &s, &a, &b) == 3) out->sendMessageNow (juce::MidiMessage ((int) s, (int) a, (int) b));
    return out != nullptr ? 0 : 1;
}
