#pragma once

#include <condition_variable>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>
#include <juce_audio_devices/juce_audio_devices.h>

//==============================================================================
// The MIDI devices of this computer, as far as their inputs go. All of them are open while
// somebody wants them; the system lets other programs use them at the same time. Devices that
// are plugged in or out are noticed.
//
// The system calls back on a thread that must not wait, so that only puts the message down. A
// thread of our own passes them on, together, at most fifty times a second: that is enough for
// a fader, and the first message after a rest goes through at once.
//==============================================================================
class MidiDevices
{
public:
    struct Device { std::string id, name; };                  // name: a second one of the same kind is "… 2"
    struct Message { int device; int status, a, b; };         // device: see nameOf()

    MidiDevices();
    ~MidiDevices();

    // Both are called on the own thread. Set before start().
    std::function<void (const std::vector<Message>&)> onMessages;
    std::function<void()> onDevices;                          // there are others now

    void start();
    void stop();                                              // on the message thread
    void want (bool open);                                    // from any thread, any number of times

    std::vector<Device> list() const;
    Device deviceOf (int index) const;

private:
    struct Input;
    void run();
    void refresh();                                           // on the message thread
    void refreshSoon();                                       // from any thread
    int indexOf (const Device&);
    void put (int device, int status, int a, int b);
    void setOpen (std::vector<Device>);
    void readTestFile();

    mutable std::mutex mtx;
    std::condition_variable cv;
    std::vector<Message> waiting;
    std::vector<Device> open, known;                          // known: all since the start. Their place is their number
    bool devicesDue = false, wanted = false, quit = false;
    std::thread thread;

    // Only used on the message thread.
    std::vector<std::unique_ptr<Input>> inputs;
    std::optional<juce::MidiDeviceListConnection> connection;
    std::shared_ptr<bool> alive;

    // Tests: devices and messages come from a file, see MidiDevices.cpp.
    std::string testFile;
    bool silent = false, testOpen = false;
    long testRead = 0;
    std::vector<Device> testDevices;
};
