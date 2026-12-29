#include "Formats.h"

#include <algorithm>
#include <cmath>
#include <initializer_list>
#include <utility>

namespace
{
    using namespace formats;
    constexpr int L = Upmix::left, R = Upmix::right, C = Upmix::centre, Sub = Upmix::sub, Ls = Upmix::sideL, Rs = Upmix::sideR, Lb = Upmix::backL, Rb = Upmix::backR,
                  Tl = Upmix::topL, Tr = Upmix::topR, Tbl = Upmix::topBackL, Tbr = Upmix::topBackR, Tml = Upmix::topMidL, Tmr = Upmix::topMidR, Lw = Upmix::wideL, Rw = Upmix::wideR,
                  Cs = backC, Tc = topC, Tfc = topFrontC;
    constexpr float kHalf = 0.70710678f;

    struct Format { const char* name; std::vector<int> roles; };       // in the order that is called SMPTE, which Dolby and most programs use
    const std::vector<Format>& all()
    {
        static const std::vector<Format> list {
            { "1.0", { C } },
            { "2.0", { L, R } },
            { "3.0", { L, R, C } },
            { "3.1", { L, R, C, Sub } },
            { "4.0", { L, R, Ls, Rs } },
            { "LCRS", { L, R, C, Cs } },
            { "5.0", { L, R, C, Ls, Rs } },
            { "5.1", { L, R, C, Sub, Ls, Rs } },
            { "6.1", { L, R, C, Sub, Ls, Rs, Cs } },
            { "7.0", { L, R, C, Ls, Rs, Lb, Rb } },
            { "7.1", { L, R, C, Sub, Ls, Rs, Lb, Rb } },
            { "5.1.2", { L, R, C, Sub, Ls, Rs, Tl, Tr } },
            { "5.1.4", { L, R, C, Sub, Ls, Rs, Tl, Tr, Tbl, Tbr } },
            { "7.1.2", { L, R, C, Sub, Ls, Rs, Lb, Rb, Tl, Tr } },
            { "7.1.4", { L, R, C, Sub, Ls, Rs, Lb, Rb, Tl, Tr, Tbl, Tbr } },
            { "9.1.4", { L, R, C, Sub, Ls, Rs, Lb, Rb, Lw, Rw, Tl, Tr, Tbl, Tbr } },
            { "9.1.6", { L, R, C, Sub, Ls, Rs, Lb, Rb, Lw, Rw, Tl, Tr, Tml, Tmr, Tbl, Tbr } },
            { "Auro 10.1", { L, R, C, Sub, Ls, Rs, Tc, Tl, Tr, Tbl, Tbr } },
            { "Auro 11.1", { L, R, C, Sub, Ls, Rs, Tc, Tl, Tfc, Tr, Tbl, Tbr } },
            { "Auro 13.1", { L, R, C, Sub, Ls, Rs, Lb, Rb, Tc, Tl, Tfc, Tr, Tbl, Tbr } } };
        return list;
    }

    constexpr Roles tops = bit (Tl) | bit (Tr) | bit (Tbl) | bit (Tbr) | bit (Tml) | bit (Tmr);
    bool among (int r, std::initializer_list<int> l) { return std::find (l.begin(), l.end(), r) != l.end(); }
}

namespace formats
{
    int roleNamed (const std::string& s) { for (int r = 0; r < numRoles; ++r) if (s == names[r]) return r; return -1; }
    int count() { return (int) all().size(); }
    const char* name (int f) { return all()[(size_t) f].name; }
    int find (const std::string& s) { for (int f = 0; f < count(); ++f) if (s == name (f)) return f; return -1; }

    Channels channels (int f, int order)
    {
        const auto& roles = all()[(size_t) f].roles;
        std::vector<int> v;
        auto take = [&] (std::initializer_list<int> some) { for (int r : some) if (std::find (roles.begin(), roles.end(), r) != roles.end()) v.push_back (r); };
        // The beginning of each. What is not in it follows as in the usual one.
        if (order == film)     take ({ L, C, R, Lw, Rw, Ls, Rs, Lb, Rb, Cs, Sub });
        else if (order == dts) take ({ L, R, Ls, Rs, C, Sub });
        else if (order == wav) take ({ L, R, C, Sub, Lb, Rb, Cs, Ls, Rs });
        for (int r : roles) if (std::find (v.begin(), v.end(), r) == v.end()) v.push_back (r);
        Channels c;
        c.fill (-1);
        std::copy (v.begin(), v.end(), c.begin());
        return c;
    }

    std::vector<int> orders (int f)
    {
        std::vector<int> v;
        for (int o = 0; o < numOrders; ++o)
            if (std::none_of (v.begin(), v.end(), [&] (int had) { return channels (f, had) == channels (f, o); })) v.push_back (o);
        return v;
    }

    int orderOf (int f, const Channels& c)
    {
        for (int o = 0; o < numOrders; ++o) if (channels (f, o) == c) return o;
        return -1;
    }

    Roles rolesOf (const Channels& c) { Roles s = 0; for (int r : c) s |= bit (r); return s; }
    Roles rolesOf (const Upmix::Shape& shape) { Roles s = 0; for (int c = 0; c < shape.count; ++c) s |= bit (shape.role[(size_t) c]); return s; }

    float weight (int r) { return r == Sub ? 0.0f : among (r, { Ls, Rs, Lw, Rw }) ? 1.41253754f : 1.0f; }

    Mix mix (Roles source, Roles to, bool spread)
    {
        // One row for each channel of the source, over everything there can be.
        std::array<std::array<float, numRoles>, numRoles> m {};
        for (int r = 0; r < numRoles; ++r) if ((source & bit (r)) != 0) m[(size_t) r][(size_t) r] = 1.0f;
        auto move = [&m] (int from, std::initializer_list<int> there, float gain)
        {
            for (auto& row : m)
            {
                const float x = std::exchange (row[(size_t) from], 0.0f);
                for (int t : there) row[(size_t) t] += gain * x;
            }
        };
        auto pair = [&move] (int l, std::initializer_list<int> there, float gain)            // left ones, and the right ones next to them
        {
            for (int side : { 0, 1 }) { if (there.size() == 1) move (l + side, { *there.begin() + side }, gain); else move (l + side, { *there.begin() + side, *(there.begin() + 1) + side }, gain); }
        };
        auto has = [] (Roles s, int r) { return (s & bit (r)) != 0; };
        const bool sides = has (to, Ls), backs = has (to, Lb);

        // One channel for a pair is the pair: that is how such formats are meant.
        if (has (source, Cs)) { if (has (source, Ls)) move (Cs, { Lb, Rb }, kHalf); else move (Cs, { Ls, Rs }, kHalf); }
        if (has (source, Tc)) { if (has (to, Tml)) move (Tc, { Tml, Tmr }, kHalf); else if (has (to, Tbl) || ((to & tops) == 0 && sides)) move (Tc, { Tl, Tr, Tbl, Tbr }, 0.5f); else move (Tc, { Tl, Tr }, kHalf); }
        if (has (source, Tfc)) { if ((to & tops) != 0) move (Tfc, { Tl, Tr }, kHalf); else move (Tfc, { C }, kHalf); }

        // Top. A single pair is above the seat, so with two of them it is between both.
        const bool single = (source & (tops | bit (Tc) | bit (Tfc)) & ~(bit (Tl) | bit (Tr))) == 0;
        if ((to & tops) == 0)
        {
            pair (Tl, { L }, kHalf);
            for (int t : { Tml, Tbl }) pair (t, { sides ? Ls : L }, kHalf);
        }
        else if (has (to, Tml))
        {
            if (single) pair (Tl, { Tml }, 1.0f);
            else if (spread && ! has (source, Tml))
                for (int t : { Tl, Tbl }) for (auto& row : m) for (int side : { 0, 1 })
                {
                    float& x = row[(size_t) (t + side)];
                    row[(size_t) (Tml + side)] += x * 0.57735027f;
                    x *= 0.81649658f;
                }
        }
        else if (has (to, Tbl))
        {
            if (single) for (auto& row : m) for (int side : { 0, 1 }) row[(size_t) (Tbl + side)] += (row[(size_t) (Tl + side)] *= kHalf);
            pair (Tml, { Tl, Tbl }, kHalf);
        }
        else for (int t : { Tml, Tbl }) pair (t, { Tl }, kHalf);

        // Wide, back and side.
        if (! has (to, Lw)) { if (sides) pair (Lw, { L, Ls }, kHalf); else pair (Lw, { L }, kHalf); }
        if (! sides) for (int s : { Lb, Ls }) pair (s, { L }, kHalf);
        else if (! backs) pair (Lb, { Ls }, kHalf);
        else if (spread && ! has (source, Lb) && ! has (source, Cs))
            for (auto& row : m) for (int side : { 0, 1 }) row[(size_t) (Lb + side)] += (row[(size_t) (Ls + side)] *= kHalf);

        if (! has (to, C)) move (C, { L, R }, kHalf);
        if (! has (to, Sub)) move (Sub, {}, 0.0f);

        Mix out {};
        for (size_t r = 0; r < numRoles; ++r) for (size_t t = 0; t < (size_t) Upmix::numRoles; ++t) out[r][t] = m[r][t];
        return out;
    }
}
