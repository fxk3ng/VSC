#pragma once

#include <algorithm>
#include <cmath>
#include <vector>

// How loud each tab of a browser is.
//
// A browser mixes its tabs before macOS sees them, so the mixer only knows the level of
// all of them together. As long as one tab plays, that is its level: exact, and it needs
// nothing from the page. Of several tabs the extension measures those that it can, and
// one that it cannot (protected, from another site, or already playing in Firefox) gets
// what is left of the energy. If more than one cannot be measured, nobody knows.
namespace tablevels
{
    constexpr float unknown = -1.0f;
    // The energy is averaged, because what the page measured arrives about 0.1 s late. With
    // music and these values, a tab 10 dB below the others is right within 3 dB.
    constexpr float averageSeconds = 2.0f, reportSeconds = 0.1f;

    struct Browser                          // from the mixer, after the volume of the app
    {
        bool  tapped = false;               // false: its level is not known
        float level = 0, energy = 0;        // peak, and mean square over averageSeconds, reportSeconds ago
        float passes = 1;                   // the volume it is played at
    };
    struct Tab
    {
        bool  heard = false;                // it plays, and is neither muted nor at volume 0
        bool  measured = false;             // by the extension:
        float level = 0, energy = 0;        // peak, and mean square, before the volume of the app
    };

    inline std::vector<float> of (const Browser& b, const std::vector<Tab>& tabs)
    {
        std::vector<float> out (tabs.size(), 0.0f);
        int heard = 0, open = 0;
        float known = 0;
        for (auto& t : tabs)
        {
            if (! t.heard) continue;
            ++heard;
            if (t.measured) known += t.energy * b.passes * b.passes; else ++open;
        }
        const float left = b.energy > 0 ? std::min (1.0f, 1.0f - known / b.energy) : 0.0f;
        for (size_t i = 0; i < tabs.size(); ++i)
        {
            auto& t = tabs[i];
            if (! t.heard) continue;
            if (heard == 1 && b.tapped) out[i] = b.level;
            else if (t.measured)        out[i] = t.level * b.passes;
            else if (b.tapped && open == 1 && left > 0.01f) out[i] = b.level * std::sqrt (left);
            else                        out[i] = unknown;      // also if it is far too quiet beside the others
        }
        return out;
    }
}
