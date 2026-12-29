#pragma once

#include <array>
#include <string>
#include <vector>
#include "Upmix.h"

//==============================================================================
// Formats: what comes in on the 16 channels of VSC, and how it is mixed to the loudspeakers
// that are there. Mono to 9.1.6, in the channel orders that programs use, or in any other one.
//
// The mix is the usual one (ITU-R BS.775): a channel without a loudspeaker of its own plays from
// the nearest one or two, 3 dB down on each, and the LFE plays only on a subwoofer. It is made in
// steps from the source to the smaller format, each for whole pairs: first the top, then wide,
// back and side, then the centre. How loud all of it is together, see SourceMix.h.
//==============================================================================
namespace formats
{
    // What a channel of a source can be: all loudspeakers, and three that no layout here has.
    enum Extra : int { backC = Upmix::numRoles, topC, topFrontC, numRoles };
    inline constexpr const char* names[] = { "L", "R", "C", "Sub", "Ls", "Rs", "Lb", "Rb", "Tl", "Tr", "Tbl", "Tbr", "Tml", "Tmr", "Lw", "Rw", "Cs", "Tc", "Tfc" };
    static_assert (std::size (names) == numRoles);
    int roleNamed (const std::string&);                     // -1: none

    constexpr int kChannels = 16;                           // of VSC
    using Channels = std::array<int, kChannels>;            // what each of them carries, -1: nothing
    using Mix = std::array<std::array<float, Upmix::numRoles>, numRoles>;      // [of the source][loudspeaker]

    enum Order : int { smpte, film, dts, wav, numOrders };
    inline constexpr const char* orderNames[] = { "smpte", "film", "dts", "wav" };
    static_assert (std::size (orderNames) == numOrders);

    int count();
    const char* name (int format);
    int find (const std::string& name);                     // -1: none
    Channels channels (int format, int order);
    std::vector<int> orders (int format);                   // those that make a difference, the usual one first
    int orderOf (int format, const Channels&);              // -1: another one

    using Roles = unsigned;                                 // one bit for each
    constexpr Roles bit (int role) { return role >= 0 ? 1u << role : 0u; }
    Roles rolesOf (const Channels&);
    Roles rolesOf (const Upmix::Shape&);

    // spread: also on the loudspeakers behind or between those of the source, which would else be
    // silent: a surround on side and back. That is all the upmix needs to do there.
    Mix mix (Roles source, Roles loudspeakers, bool spread);

    // How much a loudspeaker counts in the loudness of a programme (ITU-R BS.1770), as power.
    float weight (int role);
}
