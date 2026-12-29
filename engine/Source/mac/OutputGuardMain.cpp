// vsc-output-guard <uid of the virtual device> <note file>
// See OutputGuard.h. Reads the engine's current output, one UID per line, until
// the engine is gone.
#include "SystemAudio.h"
#include <CoreAudio/CoreAudio.h>
#include <csignal>
#include <fstream>
#include <iostream>

static AudioObjectID chooseOutput (const std::string& wanted, const std::string& loopback)
{
    if (auto d = systemaudio::deviceForUid (wanted); d != 0 && systemaudio::channels (d, false) > 0) return d;
    if (auto d = systemaudio::deviceForUid ("BuiltInSpeakerDevice")) return d;
    for (auto d : systemaudio::devices())
        if (systemaudio::channels (d, false) > 0 && ! systemaudio::isAggregate (d) && systemaudio::uid (d) != loopback) return d;
    return 0;
}

int main (int argc, char** argv)
{
    if (argc < 3) return 2;
    for (int s : { SIGHUP, SIGINT, SIGTERM }) std::signal (s, SIG_IGN);   // sent to the engine, too

    const std::string loopback = argv[1];
    std::string output;
    for (std::string line; std::getline (std::cin, line);) output = line;

    const auto target = chooseOutput (output, loopback);
    std::string note;
    if (target != 0)
        for (bool alerts : { false, true })
            if (systemaudio::uid (systemaudio::defaultOutput (alerts)) == loopback && systemaudio::setDefaultOutput (target, alerts))
                note += std::string (alerts ? "alerts " : "output ") + systemaudio::uid (target) + "\n";
    if (! note.empty()) std::ofstream (argv[2]) << note;
    return 0;
}
