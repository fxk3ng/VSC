#include "ClockLock.h"
#include "CoreAudioUtil.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <mach/mach_time.h>
#include <vector>

namespace
{
    AudioObjectPropertyAddress addr (AudioObjectPropertySelector sel) { return { sel, kAudioObjectPropertyScopeGlobal, 0 }; }

    AudioObjectID findControl (AudioObjectID device, AudioClassID wanted)
    {
        auto a = addr (kAudioObjectPropertyControlList);
        UInt32 size = 0;
        if (AudioObjectGetPropertyDataSize (device, &a, 0, nullptr, &size) != noErr) return 0;
        std::vector<AudioObjectID> ids (size / sizeof (AudioObjectID));
        if (AudioObjectGetPropertyData (device, &a, 0, nullptr, &size, ids.data()) != noErr) return 0;
        for (auto id : ids)
        {
            AudioClassID cls = 0; UInt32 s = sizeof (cls); auto c = addr (kAudioObjectPropertyClass);
            if (AudioObjectGetPropertyData (id, &c, 0, nullptr, &s, &cls) == noErr && cls == wanted) return id;
        }
        return 0;
    }

    // The driver exposes the speed as a "stereo pan" control: 0.5 is neutral, and
    // the full range 0..1 is -1 %..+1 %.
    bool setSpeed (AudioObjectID control, double relative)
    {
        const auto v = (Float32) std::clamp (0.5 + relative * 50.0, 0.0, 1.0);
        auto a = addr (kAudioStereoPanControlPropertyValue);
        return AudioObjectSetPropertyData (control, &a, 0, nullptr, sizeof (v), &v) == noErr;
    }

    double hostSeconds (uint64_t ticks)
    {
        static const double scale = [] { mach_timebase_info_data_t i; mach_timebase_info (&i); return 1e-9 * i.numer / i.denom; }();
        return (double) ticks * scale;
    }

    // Seconds of audio the device has played at host time `now`.
    bool playedSeconds (AudioObjectID d, uint64_t now, double& seconds)
    {
        AudioTimeStamp t {};
        t.mFlags = kAudioTimeStampSampleHostTimeValid;
        if (AudioDeviceGetCurrentTime (d, &t) != noErr) return false;
        const double rate = coreaudio::nominalRate (d);
        if (rate <= 0.0) return false;
        const double dt = now >= t.mHostTime ? hostSeconds (now - t.mHostTime) : -hostSeconds (t.mHostTime - now);
        seconds = t.mSampleTime / rate + dt;
        return true;
    }
}

double ClockLock::Loop::step (double error, double dt)
{
    integral = std::clamp (integral + kW * kW * error * dt, -kMax, kMax);
    return std::clamp (2.0 * kW * error + integral, -kMax, kMax);
}

bool ClockLock::prepare (AudioObjectID device)
{
    if (findControl (device, kAudioStereoPanControlClassID) != 0) return true;

    // BlackHole hides the speed control until its clock source is "adjustable".
    // The sound output has a pan control too on some devices, but not on these.
    const auto source = findControl (device, kAudioClockSourceControlClassID);
    if (source == 0) return false;
    const UInt32 adjustable = 1;
    auto a = addr (kAudioSelectorControlPropertyCurrentItem);
    if (AudioObjectSetPropertyData (source, &a, 0, nullptr, sizeof (adjustable), &adjustable) != noErr) return false;
    for (int i = 0; i < 20; ++i)
    {
        std::this_thread::sleep_for (std::chrono::milliseconds (50));
        if (findControl (device, kAudioStereoPanControlClassID) != 0) return true;
    }
    return false;
}

void ClockLock::start (AudioObjectID virt, AudioObjectID out)
{
    stop();
    const auto control = findControl (virt, kAudioStereoPanControlClassID);
    if (control == 0 || out == 0 || findControl (virt, kAudioClockSourceControlClassID) == 0) return;
    quit = false;
    running = true;
    thread = std::thread ([this, virt, out, control] { run (virt, out, control); });
}

void ClockLock::stop()
{
    { std::lock_guard<std::mutex> lk (mtx); quit = true; }
    cv.notify_all();
    if (thread.joinable()) thread.join();
    running = false;
    ppm = errorUs = worstUs = 0.0;
}

void ClockLock::run (AudioObjectID virt, AudioObjectID out, AudioObjectID control)
{
    Loop loop;
    bool anchored = false;
    double phase0 = 0, last = 0, lastTime = 0, sent = 0, started = 0;

    std::unique_lock<std::mutex> lk (mtx);
    while (! cv.wait_for (lk, std::chrono::milliseconds (500), [this] { return quit; }))
    {
        lk.unlock();
        const auto now = mach_absolute_time();
        const double t = hostSeconds (now);
        double a = 0, b = 0;
        if (playedSeconds (out, now, a) && playedSeconds (virt, now, b))
        {
            const double phase = a - b;
            // A jump means that a device restarted: keep the speed, take a new reference.
            if (! anchored || std::fabs (phase - last) > 0.002) { phase0 = phase; if (! anchored) started = t; anchored = true; }
            else
            {
                const double e = phase - phase0;
                const double rel = loop.step (e, std::min (2.0, t - lastTime));
                if (std::fabs (rel - sent) > 0.01e-6 && setSpeed (control, rel)) sent = rel;
                ppm = rel * 1e6;
                errorUs = e * 1e6;
                if (t - started > 120.0) worstUs = std::max (worstUs.load(), std::fabs (e) * 1e6);
            }
            last = phase; lastTime = t;
        }
        else anchored = false;                     // stopped, or unplugged
        lk.lock();
    }
    setSpeed (control, 0.0);
}
