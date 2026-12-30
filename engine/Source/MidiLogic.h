#pragma once

#include <algorithm>
#include <bitset>
#include <cmath>
#include <map>
#include <optional>
#include <string>

//==============================================================================
// Faders moved by a MIDI device, without the device: which control was moved, what it says,
// and when a fader follows it. No JUCE and no threads in here; see ControlMidi.cpp.
//
// A position is 0 to 1, over the whole way of a fader or knob.
//==============================================================================
namespace midi
{
// The way of a volume fader, as in the web UI (RoutingView.tsx): 0 dB at three quarters, +6 dB
// at the top, and below that evenly down to -70 dB. The very end is silence.
namespace travel
{
    constexpr double unity = 0.75, mostDb = 6.0, leastDb = -70.0;
    inline double toGain (double p)
    {
        if (p <= 0.001) return 0.0;
        const double db = p >= unity ? mostDb * (p - unity) / (1.0 - unity) : leastDb * (unity - p) / unity;
        return std::pow (10.0, std::min (db, mostDb) / 20.0);
    }
    inline double ofGain (double g)
    {
        if (! (g > 0.0002)) return 0.0;
        const double db = 20.0 * std::log10 (g);
        return db >= 0.0 ? std::min (1.0, unity + db / mostDb * (1.0 - unity)) : std::max (0.0, unity * (1.0 - db / leastDb));
    }
}

// Seven bits hardly ever hit 0 dB: the nearest step is 0.2 dB beside it. So the middle of a
// setting holds on a little, for half a step to both sides.
inline double snapped (double p, double to) { return std::fabs (p - to) <= 0.004 ? to : p; }

//------------------------------------------------------------------------------
// One fader or knob of a device.
struct Control
{
    enum class Kind { cc, cc14, bend };             // cc14: the fine part comes as number + 32. bend: motor faders, one for each channel
    enum class Turns { no, signs, offset };         // an endless knob says how far it was turned: 1 and 127 (or 65), or 65 and 63
    int channel = 1, number = 0;
    Kind kind = Kind::cc;
    Turns turns = Turns::no;

    bool same (const Control& o) const
    {
        const bool b = kind == Kind::bend, ob = o.kind == Kind::bend;
        return channel == o.channel && b == ob && (b || number == o.number);
    }
    std::string name() const
    {
        if (kind == Kind::bend) return "Pitch bend " + std::to_string (channel);
        return "CC " + std::to_string (number) + (channel == 1 ? "" : ", channel " + std::to_string (channel));
    }
};

//------------------------------------------------------------------------------
// What the messages of one control say.
class Reader
{
public:
    struct Move { bool turned; double value; };      // turned: by so many steps. Else the position
    std::optional<Move> take (const Control& c, int status, int a, int b)
    {
        if ((status & 15) + 1 != c.channel) return {};
        const int type = status & 0xf0;
        if (c.kind == Control::Kind::bend) { if (type != 0xe0) return {}; return Move { false, (b * 128 + a) / 16383.0 }; }
        if (type != 0xb0) return {};
        if (c.kind == Control::Kind::cc14)
        {
            if (a == c.number) high = b; else if (a == c.number + 32) low = b; else return {};
            if (high < 0) return {};
            return Move { false, (high * 128 + low) / 16383.0 };
        }
        if (a != c.number) return {};
        if (c.turns == Control::Turns::no) return Move { false, b / 127.0 };
        const int steps = c.turns == Control::Turns::offset ? b - 64 : b < 64 ? b : b < 96 ? 64 - b : b - 128;
        return Move { true, (double) steps };
    }

private:
    int high = -1, low = 0;
};

//------------------------------------------------------------------------------
// Finds the control that is being moved. It takes a clear movement: a touch, a worn knob that
// trembles by itself, or a button must not be taken for it.
class Learner
{
public:
    enum class Hint { none, button, turnBack };      // what to tell the user meanwhile
    struct Found { int device; Control control; };

    void clear() { seen.clear(); buttonAt = movedAt = backAt = never; }

    // t: seconds, from any clock
    std::optional<Found> take (int device, int status, int a, int b, double t)
    {
        const int type = status & 0xf0, channel = (status & 15) + 1;
        if (type == 0x90 && b > 0 && (a < 104 || a > 112)) buttonAt = t;       // those say that a finger is on a motor fader
        if (type == 0xe0)
        {
            auto& s = seen[key (device, channel, 128)];
            s.add (b, t); movedAt = t;
            if (s.isWide()) return Found { device, { channel, 0, Control::Kind::bend } };
            return {};
        }
        // Not those with a meaning of their own: data entry, parameter numbers, and what stops all sound.
        if (type != 0xb0 || a == 6 || a == 38 || (a >= 96 && a <= 101) || a >= 120) return {};

        const int base = a < 64 ? a & 31 : a;
        auto& s = seen[key (device, channel, a)];
        s.add (b, t);
        if (s.onlyEnds()) buttonAt = t; else movedAt = t;
        if (a < 64)
        {
            const auto other = seen.find (key (device, channel, a ^ 32));
            auto& coarse = seen[key (device, channel, base)];
            if (other != seen.end() && other->second.count > 0 && t - other->second.at < 0.005) ++coarse.pairs;
            if (coarse.pairs > 1)
            {
                if (coarse.isWide()) return Found { device, { channel, base, Control::Kind::cc14 } };
                return {};
            }
            // The fine part alone, as long as a slow movement does not change the coarse one.
            if (a >= 32 && (coarse.pairs > 0 || s.wrapped || s.values.count() < 12)) return {};
        }
        if (const auto turns = s.turns(); turns != Control::Turns::no) return Found { device, { channel, a, Control::Kind::cc, turns } };
        if (s.isOneWay()) backAt = t;
        if (s.isWide() && s.between) return Found { device, { channel, a } };
        return {};
    }

    // A button says so only once nothing else moved: some faders send one when they are touched.
    Hint hint (double t) const
    {
        if (buttonAt > movedAt && t - buttonAt > 0.25) return Hint::button;
        return backAt > never && backAt >= movedAt ? Hint::turnBack : Hint::none;
    }

private:
    static constexpr double never = -1e9;
    struct Seen
    {
        std::bitset<128> values, recent;
        int count = 0, pairs = 0, last = -1;
        double at = never;
        bool wrapped = false, between = false;           // between: where endless knobs have no values
        int run = 0, repeats = 0, returns = 0;           // shortly after each other: the same again, and one from before
        bool few = false, many = false, below = false, above = false;

        void add (int v, double t)
        {
            if (t - at > 0.5) { run = repeats = returns = 0; few = many = below = above = false; recent.reset(); }
            ++run; ++count;
            if (last == v && run > 1) ++repeats; else if (recent[(size_t) v]) ++returns;
            recent.set ((size_t) v);
            if (last >= 0 && std::abs (v - last) > 64) wrapped = true;
            values.set ((size_t) v); last = v; at = t;
            if (v >= 1 && v <= 15) few = true;
            else if (v >= 113) many = true;
            else if (v >= 49 && v <= 63) below = true;
            else if (v >= 65 && v <= 79) above = true;
            else between = true;
        }
        bool isWide() const
        {
            if (values.count() < 4) return false;
            int low = 0, high = 127;
            while (! values[(size_t) low]) ++low;
            while (! values[(size_t) high]) --high;
            return high - low >= 10;
        }
        bool onlyEnds() const { return values.count() == (size_t) values[0] + (size_t) values[127] && ! (values.count() == 1 && repeats > 0); }
        // The same small numbers over and over.
        bool isTurned() const { return ! between && run >= 6 && (repeats * 3 >= run * 2 - 2 || (repeats > 1 && returns > 1)); }
        Control::Turns turns() const
        {
            if (! isTurned()) return Control::Turns::no;
            if (below && ! few && ! many) return Control::Turns::offset;
            return (few || many) && ! below ? Control::Turns::signs : Control::Turns::no;
        }
        bool isOneWay() const { return isTurned() && above && ! below && ! few && ! many; }        // 65: forwards for some, back for others
    };
    static int key (int device, int channel, int number) { return device * 65536 + channel * 256 + number; }

    std::map<int, Seen> seen;
    double buttonAt = never, movedAt = never, backAt = never;
};

//------------------------------------------------------------------------------
// A control and a fader rarely stand at the same place: the fader was moved on the screen, or
// another preset was loaded. If it jumped to the control, it could get very loud. So the control
// picks the fader up where it is, when it comes past.
class Pickup
{
public:
    // The control is at `at` now, the fader at `now`. Whether the fader follows. jump: at once
    bool moved (double at, double now, bool jump)
    {
        if (held && ! isMine (now)) held = false;
        if (! held && (jump || std::fabs (at - now) <= near || (last >= 0.0 && (last - now) * (at - now) <= 0.0))) { held = true; mine = now; }
        last = at;
        return held;
    }
    // An endless knob has no place, so it moves the fader from where that is.
    double turned (double steps, double now, double most)
    {
        if (! isMine (now)) exact = mine = now;
        return exact = std::clamp (exact + steps * perStep, 0.0, most);
    }
    void put (double now) { mine = now; }                    // where the fader went, after rounding
    void see (double at) { last = at; held = false; }        // it moved, but not for this fader

    bool isWaiting (double now, double most) const { return last >= 0.0 && ! (held && isMine (now)) && std::fabs (std::min (last, most) - now) > near; }
    double where() const { return last; }
    double mineNow() const { return mine; }

private:
    bool isMine (double now) const { return std::fabs (now - mine) <= 5e-4; }
    static constexpr double near = 0.012, perStep = 0.01;    // near: a step and a half of seven bits
    bool held = false;
    double last = -1.0, mine = -1.0, exact = 0.0;
};
}
