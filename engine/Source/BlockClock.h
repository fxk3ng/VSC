#pragma once

#include <cmath>

//==============================================================================
// How fast a sound device really runs: a straight line through (samples so far,
// system time of the block). It also notices when blocks were lost.
//==============================================================================
class BlockClock
{
public:
    // nominal: the rate the device claims, 0 = do not look for lost blocks.
    explicit BlockClock (double nominalRate = 0) : nominal (nominalRate) {}

    void add (double samplesSoFar, double seconds)
    {
        if (n < 1) t0 = seconds;
        const double t = seconds - t0;
        if (n > 0 && nominal > 0)
        {
            const double expected = (samplesSoFar - lastSamples) / nominal, limit = expected / 2 > 0.003 ? expected / 2 : 0.003;
            if (std::abs (t - lastTime - expected) > limit) ++lost;
        }
        lastSamples = samplesSoFar; lastTime = t;
        n += 1; sx += t; sy += samplesSoFar; sxx += t * t; sxy += t * samplesSoFar;
    }

    double rate() const                                   // samples per second, 0 = too few blocks
    {
        const double d = n * sxx - sx * sx;
        return n < 50 || d <= 0 ? 0 : (n * sxy - sx * sy) / d;
    }
    int gaps() const { return lost; }

private:
    double nominal, n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, t0 = 0, lastSamples = 0, lastTime = 0;
    int lost = 0;
};
