#include "MidiDevices.h"
#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <fstream>
#include <map>

struct MidiDevices::Input : juce::MidiInputCallback
{
    Input (MidiDevices& o, juce::String i, int n) : owner (o), id (std::move (i)), index (n) {}
    ~Input() override { if (input != nullptr) input->stop(); }
    void handleIncomingMidiMessage (juce::MidiInput*, const juce::MidiMessage& m) override
    {
        const auto* d = m.getRawData();
        if (m.getRawDataSize() == 3 && d[0] >= 0x80 && d[0] < 0xf0) owner.put (index, d[0], d[1], d[2]);
    }
    MidiDevices& owner;
    const juce::String id;
    const int index;
    std::unique_ptr<juce::MidiInput> input;
};

// VSC_TEST_MIDI is a file that grows, one line for each event: "+ id|name" plugs a device in,
// "- id" out, "> id b0 07 40" is a message. In a test without sound there are no devices unless it is
// set; "real" stands for those of the computer.
MidiDevices::MidiDevices() : alive (std::make_shared<bool> (true))
{
    const char* const test = std::getenv ("VSC_TEST_MIDI");
    if (test != nullptr) testFile = test;
    silent = test == nullptr && std::getenv ("VSC_TEST_NO_AUDIO") != nullptr;
    if (testFile == "real") testFile.clear();
}
MidiDevices::~MidiDevices() { stop(); }

void MidiDevices::start()
{
    if (! thread.joinable()) thread = std::thread ([this] { run(); });
}

void MidiDevices::stop()
{
    alive = std::make_shared<bool> (true);                    // what is still on its way to the message thread is dropped
    connection.reset();
    inputs.clear();
    { const std::lock_guard<std::mutex> lk (mtx); quit = true; }
    cv.notify_all();
    if (thread.joinable()) thread.join();
}

void MidiDevices::want (bool shouldOpen)
{
    { const std::lock_guard<std::mutex> lk (mtx); if (wanted == shouldOpen || silent) return; wanted = shouldOpen; }
    cv.notify_all();
    if (! testFile.empty()) return;
    refreshSoon();
}

void MidiDevices::refreshSoon()
{
    juce::MessageManager::callAsync ([this, still = std::weak_ptr<bool> (alive)] { if (! still.expired()) refresh(); });
}

void MidiDevices::refresh()
{
    bool on; { const std::lock_guard<std::mutex> lk (mtx); on = wanted; }
    std::vector<Device> now;
    if (! on) { connection.reset(); inputs.clear(); return setOpen ({}); }
    if (! connection) connection = juce::MidiDeviceListConnection::make ([this] { refreshSoon(); });      // not at once: that may end the connection

    std::vector<std::unique_ptr<Input>> before;
    before.swap (inputs);
    std::map<juce::String, int> same;
    for (auto& d : juce::MidiInput::getAvailableDevices())
    {
       #if JUCE_LINUX
        // Not devices but parts of the system: they pass on what programs send to each other.
        if (d.name.startsWith ("Midi Through") || d.name.containsIgnoreCase ("PipeWire")) continue;
       #endif
        const int n = ++same[d.name];
        const Device one { d.identifier.toStdString(), (n == 1 ? d.name : d.name + " " + juce::String (n)).toStdString() };
        const int index = indexOf (one);
        const auto was = std::find_if (before.begin(), before.end(), [&] (auto& i) { return i != nullptr && i->id == d.identifier && i->index == index; });
        auto in = was != before.end() ? std::move (*was) : std::make_unique<Input> (*this, d.identifier, index);
        if (in->input == nullptr)
        {
            in->input = juce::MidiInput::openDevice (d.identifier, in.get());
            if (in->input == nullptr) continue;
            in->input->start();
        }
        inputs.push_back (std::move (in));
        now.push_back (one);
    }
    setOpen (std::move (now));
}

int MidiDevices::indexOf (const Device& d)
{
    const std::lock_guard<std::mutex> lk (mtx);
    for (size_t i = 0; i < known.size(); ++i) if (known[i].id == d.id && known[i].name == d.name) return (int) i;
    known.push_back (d);
    return (int) known.size() - 1;
}

void MidiDevices::setOpen (std::vector<Device> now)
{
    { const std::lock_guard<std::mutex> lk (mtx); open = std::move (now); devicesDue = true; }
    cv.notify_all();
}

std::vector<MidiDevices::Device> MidiDevices::list() const { const std::lock_guard<std::mutex> lk (mtx); return open; }
MidiDevices::Device MidiDevices::deviceOf (int index) const
{
    const std::lock_guard<std::mutex> lk (mtx);
    return index >= 0 && index < (int) known.size() ? known[(size_t) index] : Device();
}

void MidiDevices::put (int device, int status, int a, int b)
{
    {
        const std::lock_guard<std::mutex> lk (mtx);
        if (waiting.size() > 4096) return;                    // nobody turns a knob that fast
        waiting.push_back ({ device, status, a, b });
    }
    cv.notify_all();
}

void MidiDevices::run()
{
    using namespace std::chrono_literals;
    auto next = std::chrono::steady_clock::now();
    std::unique_lock<std::mutex> lk (mtx);
    while (! quit)
    {
        if (! testFile.empty() && testOpen != wanted) { testOpen = wanted; open = wanted ? testDevices : std::vector<Device>(); devicesDue = true; }
        auto due = [this] { return quit || devicesDue || ! waiting.empty() || (! testFile.empty() && testOpen != wanted); };
        if (testFile.empty() || ! wanted) cv.wait (lk, due);
        else if (! cv.wait_for (lk, 5ms, due)) { lk.unlock(); readTestFile(); lk.lock(); }
        if (quit) return;
        if (std::exchange (devicesDue, false)) { lk.unlock(); if (onDevices) onDevices(); lk.lock(); }
        if (waiting.empty()) continue;

        // Fine faders send each position in two messages. They come within 2 ms, even over a MIDI cable.
        const auto at = std::max (next, std::chrono::steady_clock::now() + 2ms);
        if (cv.wait_until (lk, at, [this] { return quit; })) return;
        std::vector<Message> batch;
        batch.swap (waiting);
        lk.unlock();
        if (onMessages) onMessages (batch);
        next = std::chrono::steady_clock::now() + 20ms;
        lk.lock();
    }
}

void MidiDevices::readTestFile()
{
    std::ifstream in (testFile);
    in.seekg (testRead);
    bool changed = false;
    for (std::string line; std::getline (in, line) && ! in.eof();)
    {
        testRead = (long) in.tellg();
        const auto rest = line.size() > 2 ? line.substr (2) : std::string();
        const auto bar = rest.find ('|');
        if (line[0] == '+') { testDevices.push_back ({ rest.substr (0, bar), rest.substr (bar + 1) }); changed = true; }
        if (line[0] == '-') { testDevices.erase (std::remove_if (testDevices.begin(), testDevices.end(), [&] (auto& d) { return d.id == rest; }), testDevices.end()); changed = true; }
        unsigned s = 0, a = 0, b = 0;
        const auto gap = rest.find (' ');
        if (line[0] == '>' && gap != std::string::npos && std::sscanf (rest.c_str() + gap, "%x %x %x", &s, &a, &b) == 3)
            for (auto& d : testDevices) if (d.id == rest.substr (0, gap)) put (indexOf (d), (int) s, (int) (a & 127), (int) (b & 127));
    }
    if (changed) setOpen (testDevices);
}
