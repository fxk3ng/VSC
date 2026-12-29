// What a Mac needs and Linux does not.
#include "AppMixerWriter.h"
#include "ClockLock.h"
#include "Permissions.h"

// PipeWire runs both devices from one clock.
bool ClockLock::prepare (systemaudio::DeviceId) { return false; }
void ClockLock::start (systemaudio::DeviceId, systemaudio::DeviceId) {}
void ClockLock::stop() {}

// PipeWire turns down the apps itself, so nothing has to be written back into the virtual device.
void AppMixerWriter::keepRunning() {}
void AppMixerWriter::stop() {}
void AppMixerWriter::audioDeviceIOCallbackWithContext (const float* const*, int, float* const*, int, int, const juce::AudioIODeviceCallbackContext&) {}

// An app that is not in a sandbox may listen.
namespace permissions
{
    State microphone() { return State::granted; }
    void requestMicrophone (std::function<void()> answered) { answered(); }
}
