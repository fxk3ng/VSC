#pragma once

#include "SystemAudio.h"
#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <mutex>
#include <thread>

//==============================================================================
// ClockLock — makes the virtual device run at exactly the speed of the output.
//
// The virtual device is clocked by the CPU's timer, the output by its own quartz.
// They differ by some 10 ppm, so the buffer between them runs empty or full after
// a while and the audio drops out. Resampling would fix that at the cost of CPU,
// latency and a filter in the signal path. Instead we steer the virtual device:
// the BlackHole driver (and VSC's fork of it) has a clock speed control of +-1 %.
//
// Twice a second we compare how many samples both devices have played since the
// start and correct the speed with a slow PI loop. What is held constant is the
// phase, that is the fill of the buffer, not just the speed. Audio is untouched.
//
// Only for a Mac. On Linux PipeWire runs both devices from the clock of the output.
//==============================================================================
class ClockLock
{
public:
    ~ClockLock() { stop(); }

    // Both devices must be running in this process. Returns at once.
    void start (systemaudio::DeviceId virtualDevice, systemaudio::DeviceId outputDevice);
    void stop();                       // back to the neutral speed

    // Make the speed control available. It changes the device configuration, so
    // call it before opening the device. False if the device has none.
    static bool prepare (systemaudio::DeviceId virtualDevice);

    struct Status { bool running = false; double ppm = 0; double errorUs = 0; double worstUs = 0; };
    Status getStatus() const { return { running.load(), ppm.load(), errorUs.load(), worstUs.load() }; }

    // The loop on its own, for tests. Phase error in seconds, positive when the
    // output is ahead; returns the relative speed correction.
    struct Loop
    {
        static constexpr double kW = 0.05;           // natural frequency, rad/s; critically damped
        static constexpr double kMax = 1000e-6;      // far more than any real pair of clocks needs
        double integral = 0.0;
        double step (double error, double dt)
        {
            integral = std::clamp (integral + kW * kW * error * dt, -kMax, kMax);
            return std::clamp (2.0 * kW * error + integral, -kMax, kMax);
        }
    };

private:
    void run (systemaudio::DeviceId virt, systemaudio::DeviceId out, systemaudio::DeviceId control);

    std::thread thread;
    std::mutex mtx;
    std::condition_variable cv;
    bool quit = false;
    std::atomic<bool> running { false };
    std::atomic<double> ppm { 0 }, errorUs { 0 }, worstUs { 0 };
};
