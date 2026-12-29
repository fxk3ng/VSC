#include "Upmix.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace
{
    constexpr float kPi = 3.14159265358979f, kHalf = 0.70710678f;

    // The estimator. Chosen by measuring centre, side and room parts separately in known mixes,
    // and how much each signal differs from the same parts mixed with fixed gains (2f-model).
    constexpr float kFloor = 1.0e-3f, kTiny = 1.0e-9f;
    constexpr double kWindows = 5.0;                        // the averages last that many windows
    constexpr float kAmbienceTime = 1.2f, kCompactTime = 0.03f;          // s
    constexpr float kShared = 0.5f;                         // of the ambience, on a loudspeaker of the front, for each 100 % above the first
    constexpr float kTop = 0.25f;                           // the top against left and right: -12 dB, about what a ceiling sends back
    constexpr double kTopHz = 5000.0;                       // and it is duller, or voices would be pulled up
    constexpr double kTopMidMs = 2.5, kTopBackMs = 5.0;     // how much later it comes from further back
    constexpr float kTopOfSide = 0.355f;                    // what the last pair has of a surround of the source: -9 dB
    constexpr double kTopOfSideMs = 8.0;
    constexpr float kWide = 0.316f;                         // the side walls: -10 dB, 4 ms
    constexpr double kWideMs = 4.0, kWideHz = 8000.0, kThinHz = 120.0;

    // Later than the front, so that what is panned there is also heard there (precedence effect).
    // It is also the room that the all-pass filters need.
    constexpr double kLateMs[3] = { 10.0, 16.0, 8.0 };      // sides, back, top

    // Loudness: averaged over 3 s, only what is above -70 dB, and nothing absurd.
    constexpr double kEvenTime = 3.0, kQuiet = 1.0e-7, kAbsurd = 10.0;
    constexpr float kLeast = 0.4f, kMost = 1.7f;            // the gain never needs more: -8 to +4.6 dB

    // The K-weighting of ITU-R BS.1770, as power. Its two filters are given for 48 kHz.
    double loudnessAt (double hz)
    {
        const double w = 2.0 * juce::MathConstants<double>::pi * std::min (hz, 23900.0) / 48000.0;
        auto power = [w] (double b0, double b1, double b2, double a1, double a2)
        {
            const std::complex<double> z = std::polar (1.0, -w);
            return std::norm (b0 + z * (b1 + z * b2)) / std::norm (1.0 + z * (a1 + z * a2));
        };
        return power (1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585)
             * power (1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621);
    }

    float hann (int i, int n) { return 0.5f - 0.5f * std::cos (2.0f * kPi * ((float) i + 0.5f) / (float) n); }

    // In a loudspeaker shared with the front the ambience plays already. Above 1 a little more, or the slider would do nothing.
    float dryOf (float surround) { return kShared * std::max (0.0f, surround - 1.0f); }
}

//==============================================================================
Upmix::Shape Upmix::shape (int layout, bool withSub)
{
    Shape s;
    s.role.fill (-1);
    auto put = [&s, at = 0] (int l, int r) mutable { s.role[(size_t) at++] = l; s.role[(size_t) at++] = r; };
    const bool backs = layout == seven || layout >= sevenTwo, wides = layout == nineFour || layout == nineSix;
    const int tops = layout == height || layout == sevenTwo ? 1 : layout == nineSix ? 3 : layout == fiveFour || layout == sevenFour || layout == nineFour ? 2 : 0;
    put (left, right);
    put (layout != four && layout != two ? (int) centre : -1, withSub ? (int) sub : -1);
    if (layout != three && layout != two) put (sideL, sideR);
    if (backs) put (backL, backR);
    if (wides) put (wideL, wideR);
    if (tops > 0)  put (topL, topR);
    if (tops == 3) put (topMidL, topMidR);
    if (tops > 1)  put (topBackL, topBackR);
    for (int c = 0; c < kMaxOut; ++c) if (s.role[(size_t) c] >= 0) s.count = c + 1;
    return s;
}

// A pair that the source has is not mixed with one that is made: it is either all of the surround, or all of the top.
unsigned Upmix::makes (int layout, unsigned given)
{
    unsigned all = 0, m = 0;
    for (int r : shape (layout, false).role) if (r >= 0) all |= 1u << r;
    for (unsigned group : { 1u << centre, 1u << sideL | 1u << sideR | 1u << backL | 1u << backR,
                            1u << topL | 1u << topR | 1u << topBackL | 1u << topBackR | 1u << topMidL | 1u << topMidR, 1u << wideL | 1u << wideR })
        if ((given & group) == 0) m |= all & group;
    return m;
}

void Upmix::set (const Settings& s)
{
    const std::lock_guard<std::mutex> lk (mtx);
    wanted = s;
    published.write (s);
}

void Upmix::prepare (double sampleRate)
{
    fs = sampleRate > 0.0 ? sampleRate : 48000.0;
    const int scale = fs > 50000.0 ? 2 : 1;
    hop = 256 * scale;
    longest = 4096 * scale;
    const int bins = longest / 2 + 1;

    res.clear();
    for (int size = longest; size >= 2 * hop && size >= longest / 8; size /= 2)
    {
        res.emplace_back();
        auto& r = res.back();
        r.size = size;
        r.bins = size / 2 + 1;
        r.fft = std::make_unique<Transform> (juce::roundToInt (std::log2 (size)));
        const int rising = size - hop;
        r.window.resize ((size_t) size);
        for (int i = 0; i < size; ++i)
            r.window[(size_t) i] = std::sqrt (i < rising ? hann (i, 2 * rising) : hann (i - rising + hop, 2 * hop));

        for (auto* v : { &r.ll, &r.rr, &r.lr, &r.p1, &r.p2, &r.p3, &r.mag, &r.compact, &r.g1, &r.g2 }) v->assign ((size_t) r.bins, 0.0f);
        r.half.resize ((size_t) r.bins); r.wide.resize ((size_t) r.bins);
        const double tau = std::clamp (kWindows * size / fs, 0.03, 0.75);
        r.step = (float) (1.0 - std::exp (-hop / (tau * fs)));
        for (int k = 0; k < r.bins; ++k)
        {
            const double critical = 24.7 * (1.0 + 0.00437 * k * fs / size) / (fs / size);           // in bins
            const double width = std::clamp (0.25 * critical, 1.0, 60.0);
            r.half[(size_t) k] = (int) std::nearbyint ((width - 1.0) / 2.0);
            r.wide[(size_t) k] = (int) std::nearbyint ((std::clamp (2.0 * critical, 3.0 * size / 1024, 400.0) - 1.0) / 2.0);
        }
        r.index.resize ((size_t) bins); r.frac.resize ((size_t) bins); r.weight.resize ((size_t) bins);
        const double best = 120.0 * std::pow (3.75, std::log2 (0.0853 / (size / fs)));       // 120, 450, 1700, 6300 Hz
        for (int k = 0; k < bins; ++k)
        {
            const double at = (double) k * size / longest, far = std::log2 (std::max (k * fs / longest, 20.0) / best) / 2.5;
            const int i = std::min ((int) at, size / 2 - 1);
            r.index[(size_t) k] = i;
            r.frac[(size_t) k] = (float) (at - i);
            r.weight[(size_t) k] = (float) (std::exp (-0.5 * far * far) + 1.0e-6);
        }
    }
    // Fits the longest analysis window: together they are a Hann window of two hops, which adds up to 1.
    synthesis.resize ((size_t) (2 * hop));
    for (int i = 0; i < 2 * hop; ++i) synthesis[(size_t) i] = hann (i, 2 * hop) / res[0].window[(size_t) (longest - 2 * hop + i)];

    for (auto* v : { &frame, &spectrum, &bins2 }) v->assign ((size_t) longest, {});
    for (auto* v : { &xl, &xr, &inL, &inR }) v->assign ((size_t) bins, {});
    double energy = 0;
    for (float w : res[0].window) energy += (double) w * w;
    loudness.resize ((size_t) bins);                         // so that their sum is the mean square of the signal
    for (int k = 0; k < bins; ++k) loudness[(size_t) k] = (float) (loudnessAt (k * fs / longest) * (k == 0 || k == bins - 1 ? 1.0 : 2.0) / (energy * longest));
    evenStep = 1.0 - std::exp (-hop / (kEvenTime * fs));
    powers = {};
    for (auto* v : { &all, &arr, &wide1, &wide2, &gainC1, &gainC2, &votes, &cutC, &cutA }) v->assign ((size_t) bins, 0.0f);
    running.assign ((size_t) bins + 1, 0.0);
    tmp.assign ((size_t) bins, 0.0f);
    wideHalf.resize ((size_t) bins);
    for (int k = 0; k < bins; ++k)
        wideHalf[(size_t) k] = (int) std::nearbyint ((std::clamp (2.0 * 24.7 * (1.0 + 0.00437 * k * fs / longest) / (fs / longest), 1.0, 400.0) - 1.0) / 2.0);
    wideStep = (float) (1.0 - std::exp (-hop / (kAmbienceTime * fs)));
    compactStep = (float) (1.0 - std::exp (-hop / (kCompactTime * fs)));

    // The surround: delayed, left and right 90 degrees apart, both done in the spectrum.
    // There is room for the delay, because the window looks back much further than that.
    for (int pair = 0; pair < 3; ++pair)
    {
        const int delay = juce::roundToInt (kLateMs[pair] * 0.001 * fs);
        lateWindow[pair].resize ((size_t) (2 * hop));
        for (int i = 0; i < 2 * hop; ++i) lateWindow[pair][(size_t) i] = hann (i, 2 * hop) / res[0].window[(size_t) (longest - 2 * hop + i - delay)];
        for (int side : { 0, 1 }) turn[2 * pair + side].resize ((size_t) bins);
        for (int k = 0; k < bins; ++k)
        {
            const double turns = std::fmod ((double) k * delay / longest, 1.0);
            for (int side : { 0, 1 })
            {
                const double eighth = (pair == 0) == (side == 0) ? -0.125 : 0.125;                   // back and top the other way round than the sides
                const double at = 2.0 * juce::MathConstants<double>::pi * (eighth - turns);
                const double loud = pair == 2 ? 1.0 / std::hypot (1.0, k * fs / longest / kTopHz) : 1.0;
                turn[2 * pair + side][(size_t) k] = { (float) (loud * std::cos (at)), (float) (loud * std::sin (at)) };
            }
        }
    }

    wideShape.resize ((size_t) bins);
    for (int k = 0; k < bins; ++k)
    {
        const double hz = k * fs / longest;
        wideShape[(size_t) k] = (float) (1.0 / (1.0 + hz * hz / (kWideHz * kWideHz)) * hz * hz / (hz * hz + kThinHz * kThinHz));
    }
    auto pole = [this] (double hz) { return (float) (1.0 - std::exp (-2.0 * juce::MathConstants<double>::pi * hz / fs)); };
    dullWide = pole (kWideHz); dullTop = pole (kTopHz); thin = pole (kThinHz);

    auto line2 = [] (std::vector<float>& v, int least) { int size = 1; while (size < least) size *= 2; v.assign ((size_t) size, 0.0f); return size - 1; };
    for (auto& v : ring) ringMask = line2 (v, longest);
    for (auto& v : direct) directMask = line2 (v, 2 * hop + (int) (kTopOfSideMs * 0.001 * fs) + 2);
    for (auto& v : topRing) topMask = line2 (v, (int) (kTopBackMs * 0.001 * fs) + 2);
    for (auto& v : overlap) v.assign ((size_t) (2 * hop), 0.0f);
    for (auto& v : ready) v.assign ((size_t) hop, 0.0f);
    glide = (float) (1.0 - std::exp (-1.0 / (0.01 * fs)));
    start (layout, withSub);
}

void Upmix::reset() noexcept
{
    auto clear = [] (auto& v) { std::fill (v.begin(), v.end(), typename std::decay_t<decltype (v)>::value_type {}); };
    for (auto& r : res) for (auto* v : { &r.ll, &r.rr, &r.lr, &r.compact }) clear (*v);
    for (auto* v : { &all, &arr }) clear (*v);
    for (auto& v : ring) clear (v);
    for (auto& v : direct) clear (v);
    for (auto& v : topRing) clear (v);
    for (auto* f : { wideFilter, topFilter }) for (int side : { 0, 1 }) f[side] = {};
    for (auto& v : overlap) clear (v);
    for (auto& v : ready) clear (v);
    now = 0; fill = 0;
    settling = 2 * hop + (int) (0.02 * fs); smProgram = 0;      // the first sound comes out of a full buffer, then it fades in
    stale = false;
}

void Upmix::start (int newLayout, bool sub_) noexcept
{
    layout = std::clamp (newLayout, 0, numLayouts - 1);
    withSub = sub_;
    bus = shape (layout, withSub);
    place.fill (-1);
    for (int c = 0; c < bus.count; ++c) if (bus.role[(size_t) c] >= 0) place[(size_t) bus.role[(size_t) c]] = c;

    reset();
    published.pull();
    const auto& s = published.get();                        // nothing to glide from
    const auto a = amounts (s);
    smCentre = a.centre; smAmb = a.surround; smTop = a.top; smWide = a.wide;
    smDryAmb = dryOf (smAmb);
    for (size_t p = 0; p < smDry.size(); ++p) smDry[p] = s.dry[p] ? 1.0f : 0.0f;
    for (size_t p = 0; p < smJoined.size(); ++p) smJoined[p] = s.joined[p] ? 1.0f : 0.0f;
    balance();                                              // the powers belong to the music, so they are still good
    smLevel = s.even ? evenGain / s.lift : kHalf;
    cutUsed = -1;
}

Upmix::Amounts Upmix::amounts (const Settings& s) const noexcept
{
    const unsigned made = makes (layout, s.given);
    const float much = std::clamp (s.surround, 0.0f, 2.0f);
    auto is = [made] (int r) { return (made >> r & 1u) != 0; };
    return { is (centre) ? std::clamp (s.centre, 0.0f, 1.0f) : 0.0f, is (sideL) ? much : 0.0f, is (topL) ? much : 0.0f, is (wideL) ? much : 0.0f };
}

//==============================================================================
// A small triangle against the ripple of single bins, then the mean over a width that
// grows with frequency. In double: the bass is a million times stronger than the treble.
void Upmix::average (std::vector<float>& p, const std::vector<int>& half, int bins, bool triangle) noexcept
{
    float* const v = p.data();
    float* const t = tmp.data();
    if (triangle)
    {
        t[0] = 0.5f * v[0] + 0.5f * v[1];
        for (int k = 1; k < bins - 1; ++k) t[k] = 0.25f * v[k - 1] + 0.5f * v[k] + 0.25f * v[k + 1];
        t[bins - 1] = 0.5f * v[bins - 1] + 0.5f * v[bins - 2];
    }
    else std::copy (v, v + bins, t);
    double* const c = running.data();
    c[0] = 0;
    for (int k = 0; k < bins; ++k) c[k + 1] = c[k] + (double) t[k];
    for (int k = 0; k < bins; ++k)
    {
        const int h = half[(size_t) k];
        if (h == 0) { v[k] = t[k]; continue; }
        const int a = std::max (0, k - h), b = std::min (bins, k + h + 1);
        v[k] = (float) ((c[b] - c[a]) / (b - a));
    }
}

// Both channels in one transform: left is its even part, right the odd one.
void Upmix::spectra (Resolution& r) noexcept
{
    const float* const l = ring[0].data();
    const float* const rr = ring[1].data();
    const float* const w = r.window.data();
    unsigned at = now - (unsigned) r.size;
    for (int i = 0; i < r.size; ++i, ++at)
        frame[(size_t) i] = { w[i] * l[at & (unsigned) ringMask], w[i] * rr[at & (unsigned) ringMask] };
    r.fft->perform (frame.data(), spectrum.data(), false);
    for (int k = 0; k < r.bins; ++k)
    {
        const Cpx a = spectrum[(size_t) k], b = std::conj (spectrum[(size_t) ((r.size - k) & (r.size - 1))]);
        const Cpx s = a + b, d = a - b;
        xl[(size_t) k] = 0.5f * s;
        xr[(size_t) k] = { 0.5f * d.imag(), -0.5f * d.real() };
    }
}

void Upmix::analyse (Resolution& r) noexcept
{
    spectra (r);
    for (int k = 0; k < r.bins; ++k)
    {
        const Cpx a = xl[(size_t) k], b = xr[(size_t) k];
        r.p1[(size_t) k] = a.real() * a.real() + a.imag() * a.imag();
        r.p2[(size_t) k] = b.real() * b.real() + b.imag() * b.imag();
        r.p3[(size_t) k] = a.real() * b.real() + a.imag() * b.imag();
        wide1[(size_t) k] = r.p1[(size_t) k] + r.p2[(size_t) k];
        r.mag[(size_t) k] = std::sqrt (wide1[(size_t) k]);
    }
    average (r.p1, r.half, r.bins);
    average (r.p2, r.half, r.bins);
    average (r.p3, r.half, r.bins);
    average (wide1, r.wide, r.bins, false);
    average (r.mag, r.wide, r.bins, false);

    float* const ll = r.ll.data(); float* const rr = r.rr.data(); float* const lr = r.lr.data();
    const float* const p1 = r.p1.data(); const float* const p2 = r.p2.data(); const float* const p3 = r.p3.data();
    const float* const power = wide1.data(); const float* const mag = r.mag.data(); float* const compact = r.compact.data();
    float* const g1 = r.g1.data(); float* const g2 = r.g2.data();
    const float step = r.step;
    for (int k = 0; k < r.bins; ++k)
    {
        ll[k] += step * (p1[k] - ll[k]);
        rr[k] += step * (p2[k] - rr[k]);
        lr[k] += step * (p3[k] - lr[k]);
        // The sum of both that keeps what is alike in them and has the least of everything else.
        const float e = ll[k] + rr[k] + kTiny, in = std::max (0.0f, lr[k]);
        const float a = std::max (0.0f, rr[k] - in) + kFloor * e, b = std::max (0.0f, ll[k] - in) + kFloor * e;
        // How alike they are, 0 to 1, and a fixed curve for it.
        const float other = 1.0f - std::min (1.0f, in / (std::min (ll[k], rr[k]) + 1.0e-6f * e));
        const float g = (1.0f - other * other * std::sqrt (std::sqrt (other))) / (a + b);
        g1[k] = g * a;
        g2[k] = g * b;
        compact[k] += compactStep * (power[k] / (mag[k] * mag[k] + kTiny) - compact[k]);
    }
}

// Nothing goes to the surround in the bass, and without a subwoofer the centre stays in
// left and right there.
void Upmix::cutoffs() noexcept
{
    const float want = published.get().crossover;
    const bool limit = published.get().bassInFront;
    if (std::fabs (want - cutUsed) < 1.0e-3f && limit == limitUsed) return;
    cutUsed = want; limitUsed = limit;
    auto ramp = [this] (std::vector<float>& v, float f0)
    {
        for (int k = 0; k < (int) v.size(); ++k)
        {
            const float x = f0 <= 0.0f ? 1.0f : std::clamp (std::log2 (std::max (1.0f, (float) (k * (fs / longest))) / f0) + 0.5f, 0.0f, 1.0f);
            v[(size_t) k] = 0.5f - 0.5f * std::cos (kPi * x);
        }
    };
    ramp (cutC, limit ? want : 0.0f);
    ramp (cutA, std::max (120.0f, want));
}

// x, c and a of this frame, and what the top and the wide ones play. Without ambience (3.0) that is 0.
void Upmix::weigh() noexcept
{
    const float* const w = loudness.data();
    const Cpx* const c = spectrum.data();
    const bool surround = has (sideL), top = has (topL), wide = has (wideL);
    Powers p;
    for (const bool isRight : { false, true })
    {
        const Cpx* const x = isRight ? inR.data() : inL.data();
        const Cpx* const a = isRight ? xr.data() : xl.data();
        const Cpx* const t = turn[4].data();
        float tt = 0, ww = 0, xx = 0, cc = 0, aa = 0, xc = 0, xa = 0, ca = 0;
        auto of = [] (Cpx m, Cpx n) { return m.real() * n.real() + m.imag() * n.imag(); };
        for (int k = 0; k < longest / 2 + 1; ++k)
        {
            const float g = w[k];
            xx += g * of (x[k], x[k]); cc += g * of (c[k], c[k]); xc += g * of (x[k], c[k]);
            if (surround) { aa += g * of (a[k], a[k]); xa += g * of (x[k], a[k]); ca += g * of (c[k], a[k]); }
            if (top) tt += g * of (x[k], x[k]) * of (t[k], t[k]) * cutA[(size_t) k] * cutA[(size_t) k];
            if (wide) ww += g * of (x[k], x[k]) * wideShape[(size_t) k];
        }
        p.xx += xx; p.cc += cc; p.aa += aa; p.xc += xc; p.xa += xa; p.ca += ca; p.tt += tt; p.ww += ww;
    }
    if (! (p.xx > kQuiet && p.xx < kAbsurd)) return;        // silence says nothing
    auto follow = [this] (double& s, double v) { s += evenStep * (v - s); };
    follow (powers.xx, p.xx); follow (powers.cc, p.cc); follow (powers.aa, p.aa);
    follow (powers.xc, p.xc); follow (powers.xa, p.xa); follow (powers.ca, p.ca); follow (powers.tt, p.tt); follow (powers.ww, p.ww);
}

// Front: x - C c on each side, and D a from what shares a loudspeaker with it, as in process().
// Then the centre with 2 C^2 c^2, the ambience elsewhere, the top and the wide ones. The little that
// the top has of a surround of the source does not count (0.1 dB at most).
void Upmix::balance() noexcept
{
    const Settings& s = published.get();
    if (! s.hold)
    {
        const auto made = amounts (s);
        const double C = s.centreInFront ? 0.0 : made.centre, amb = made.surround;
        const double shared = has (backL) ? (s.dry[0] ? 0.5 : 0.0) + (s.dry[1] ? 0.5 : 0.0) : s.dry[0] ? 1.0 : 0.0;
        const double D = shared * (double) dryOf ((float) amb), top = ! s.dry[2] && ! s.joined[1] ? kTop * made.top : 0.0, wide = s.dry[0] ? 0.0 : kWide * made.wide;
        const auto& p = powers;
        const double after = p.xx + C * C * p.cc + D * D * p.aa - 2.0 * (C * p.xc - D * p.xa + C * D * p.ca)
                           + C * C * p.cc + amb * amb * (1.0 - shared) * p.aa + topPairs() * top * top * p.tt + wide * wide * p.ww;     // cc counts both sides already
        growth = p.xx > 0.0 && after > 0.0 ? std::clamp ((float) (after / p.xx), 0.1f, 10.0f) : 1.0f;
        evenGain = s.before ? 1.0f : std::clamp (1.0f / std::sqrt (growth), kLeast, kMost);
    }
    evenDb.store (s.even ? juce::Decibels::gainToDecibels (evenGain / (s.lift * kHalf)) : 0.0f, std::memory_order_relaxed);
}

void Upmix::runHop() noexcept
{
    cutoffs();
    const int bins = longest / 2 + 1;
    for (auto* v : { &gainC1, &gainC2, &votes }) std::fill (v->begin(), v->end(), 0.0f);
    for (auto r = res.rbegin(); r != res.rend(); ++r)       // the longest last: its spectra are the ones that get filtered
    {
        analyse (*r);
        const int* const at = r->index.data();
        const float* const f = r->frac.data(); const float* const w = r->weight.data(); const float* const compact = r->compact.data();
        const float* const g1 = r->g1.data(); const float* const g2 = r->g2.data();
        for (int k = 0; k < bins; ++k)
        {
            const int i = at[k];
            float v = compact[i] + f[k] * (compact[i + 1] - compact[i]);
            v *= v; v *= v; v *= v * w[k];
            votes[(size_t) k] += v;
            gainC1[(size_t) k] += v * (g1[i] + f[k] * (g1[i + 1] - g1[i]));
            gainC2[(size_t) k] += v * (g2[i] + f[k] * (g2[i + 1] - g2[i]));
        }
    }
    for (int k = 0; k < bins; ++k)
    {
        const float sum = 1.0f / (votes[(size_t) k] + 1.0e-12f);
        gainC1[(size_t) k] *= sum; gainC2[(size_t) k] *= sum;
    }

    std::copy (xl.begin(), xl.end(), inL.begin());
    std::copy (xr.begin(), xr.end(), inR.begin());
    const bool surround = has (sideL);
    for (int k = 0; k < bins; ++k)                          // wide1, wide2 = power of l and r
    {
        const Cpx c = gainC1[(size_t) k] * xl[(size_t) k] + gainC2[(size_t) k] * xr[(size_t) k];
        const Cpx l = xl[(size_t) k] - c, r = xr[(size_t) k] - c;
        wide1[(size_t) k] = l.real() * l.real() + l.imag() * l.imag();
        wide2[(size_t) k] = r.real() * r.real() + r.imag() * r.imag();
        spectrum[(size_t) k] = c * cutC[(size_t) k];
        xl[(size_t) k] = l; xr[(size_t) k] = r;
    }
    if (surround)
    {
        average (wide1, wideHalf, bins);
        average (wide2, wideHalf, bins);
        for (int k = 0; k < bins; ++k)
        {
            // What sits on one side is much louder there: 1 for as loud on both, 0 for one side alone.
            const float ll = all[(size_t) k] += wideStep * (wide1[(size_t) k] - all[(size_t) k]);
            const float rr = arr[(size_t) k] += wideStep * (wide2[(size_t) k] - arr[(size_t) k]);
            const float g = cutA[(size_t) k] * 2.0f * std::sqrt (ll * rr) / (ll + rr + kTiny);
            xl[(size_t) k] *= g;
            xr[(size_t) k] *= g;
        }
    }

    weigh();
    balance();

    // Back: two signals in each transform, as its real and its imaginary part.
    Cpx* const to = bins2.data();
    auto pack = [bins, to, this] (auto&& a, auto&& b)
    {
        for (int k = 0; k < bins; ++k)
        {
            const Cpx x = a (k), y = b (k);
            to[k] = { x.real() - y.imag(), x.imag() + y.real() };
            if (k > 0 && k < bins - 1) to[longest - k] = { x.real() + y.imag(), y.real() - x.imag() };
            else to[k] = { x.real(), y.real() };
        }
        res[0].fft->perform (to, frame.data(), true);
    };
    auto add = [this] (int track, const std::vector<float>& window, bool imaginary)
    {
        float* const o = overlap[track].data();
        const Cpx* const y = frame.data() + (longest - 2 * hop);
        const float* const w = window.data();
        if (imaginary) for (int i = 0; i < 2 * hop; ++i) o[i] += w[i] * y[i].imag();
        else           for (int i = 0; i < 2 * hop; ++i) o[i] += w[i] * y[i].real();
        std::memcpy (ready[track].data(), o, sizeof (float) * (size_t) hop);
        std::memmove (o, o + hop, sizeof (float) * (size_t) hop);
        std::memset (o + hop, 0, sizeof (float) * (size_t) hop);
    };
    const Cpx* const c = spectrum.data(); const Cpx* const l = xl.data(); const Cpx* const r = xr.data();
    const Cpx* const il = inL.data(); const Cpx* const ir = inR.data(); const float* const cut = cutA.data();
    pack ([c] (int k) { return c[k]; }, [l, surround] (int k) { return surround ? l[k] : Cpx(); });
    add (0, synthesis, false);
    if (! surround) return;
    add (1, synthesis, true);
    pack ([r] (int k) { return r[k]; }, [] (int) { return Cpx(); });
    add (2, synthesis, false);
    for (int kind = 0; kind < 3; ++kind)
    {
        if ((kind == 1 && ! has (backL)) || (kind == 2 && ! has (topL))) continue;
        const Cpx* const tl = turn[2 * kind].data(); const Cpx* const tr = turn[2 * kind + 1].data();
        auto times = [] (Cpx a, Cpx b) { return Cpx (a.real() * b.real() - a.imag() * b.imag(), a.real() * b.imag() + a.imag() * b.real()); };
        if (kind < 2) pack ([=] (int k) { return times (l[k], tl[k]); }, [=] (int k) { return times (r[k], tr[k]); });
        else          pack ([=] (int k) { return cut[k] * times (il[k], tl[k]); }, [=] (int k) { return cut[k] * times (ir[k], tr[k]); });
        add (3 + 2 * kind, lateWindow[kind], false);
        add (4 + 2 * kind, lateWindow[kind], true);
    }
}

//==============================================================================
void Upmix::process (const float* const* in, int numIn, float* const* out, int numOut, int numSamples) noexcept
{
    if (stale) reset();
    published.pull();
    const Settings& s = published.get();

    const auto to = amounts (s);
    const float dryAmb = dryOf (to.surround);
    float level = s.even ? evenGain / s.lift : kHalf;                   // else -3 dB for all: a centre with the power of two loudspeakers would clip
    auto land = [near = 6.0e-8f / glide] (float& x, float there) { if (std::fabs (there - x) < near) x = there; };   // a glide in floats never quite gets there
    land (smCentre, to.centre); land (smAmb, to.surround); land (smTop, to.top); land (smWide, to.wide); land (smDryAmb, dryAmb); land (smProgram, 1.0f); land (smLevel, level);
    for (size_t p = 0; p < smDry.size(); ++p) land (smDry[p], s.dry[p] ? 1.0f : 0.0f);
    for (size_t p = 0; p < smJoined.size(); ++p) land (smJoined[p], s.joined[p] ? 1.0f : 0.0f);
    // Side and back share the ambience. Squared where they add up in one loudspeaker.
    const int ambient = has (backL) ? 2 : has (sideL) ? 1 : 0, overhead = topPairs();       // pairs
    const float share = ambient == 2 ? kHalf : 1.0f;
    std::array<float, kMaxOut> heard {};
    auto listen = [&heard, this] (int r, float x) { auto& h = heard[(size_t) place[(size_t) r]]; h = std::max (h, std::fabs (smLevel * x)); };

    const unsigned late = (unsigned) (2 * hop);
    auto samples = [this] (double ms) { return (unsigned) std::lround (ms * 0.001 * fs); };
    const unsigned lateWide = late + samples (kWideMs), lateSide = late + samples (kTopOfSideMs), lateMid = samples (kTopMidMs), lateBack = samples (kTopBackMs);
    auto filter = [this] (OnePole& f, float x, float dull) { f.high += dull * (x - f.high); f.low += thin * (f.high - f.low); return f.high - f.low; };
    const int count = std::min (bus.count, numOut), behind = overhead > 1 && ambient > 0 ? place[has (backL) && (s.given >> backL & 1u) != 0 ? backL : sideL] : -1;

    for (int done = 0; done < numSamples;)
    {
        const int n = std::min (numSamples - done, hop - fill);
        for (int i = done; i < done + n; ++i, ++now, ++fill)
        {
            const unsigned t = now;
            ring[0][t & (unsigned) ringMask] = in[0][i];
            ring[1][t & (unsigned) ringMask] = in[1][i];
            const float dl = ring[0][(t - late) & (unsigned) ringMask], dr = ring[1][(t - late) & (unsigned) ringMask];

            smLevel += (level - smLevel) * glide;
            smCentre += (to.centre - smCentre) * glide;
            smAmb += (to.surround - smAmb) * glide;
            smTop += (to.top - smTop) * glide;
            smWide += (to.wide - smWide) * glide;
            smDryAmb += (dryAmb - smDryAmb) * glide;
            for (size_t p = 0; p < smDry.size(); ++p) smDry[p] += ((s.dry[p] ? 1.0f : 0.0f) - smDry[p]) * glide;
            for (size_t p = 0; p < smJoined.size(); ++p) smJoined[p] += ((s.joined[p] ? 1.0f : 0.0f) - smJoined[p]) * glide;
            if (settling > 0) --settling;
            else smProgram += (1.0f - smProgram) * glide;

            const size_t at = (size_t) fill;
            const float c = smCentre * ready[0][at];
            float role[numRoles] = {};
            role[left]  = dl - c;
            role[right] = dr - c;
            role[centre] = 2.0f * kHalf * c;                // one loudspeaker with the power of two
            for (int pair = 0; pair < ambient; ++pair)
                for (int side : { 0, 1 })
                {
                    const float asSide = ready[3 + side][at], own = share * ready[3 + 2 * pair + side][at];
                    const float wet = smAmb * (ambient == 2 ? own + smJoined[0] * (share * share * asSide - own) : own), dry = share * share * smDryAmb * ready[1 + side][at];
                    const int r = (pair == 0 ? sideL : backL) + side;
                    role[r] = wet + smDry[(size_t) pair] * (dry - wet);
                    listen (r, wet);
                }
            if (overhead > 0)
                for (int side : { 0, 1 })
                {
                    // On a surround loudspeaker, or one of the front, the front would be heard from there.
                    const float much = smTop * kTop, open = (1.0f - smJoined[1]) * (1.0f - smDry[2]), own = ready[7 + side][at];
                    auto& r = topRing[side];
                    r[t & (unsigned) topMask] = own;
                    auto put = [&] (int to_, float x) { listen (to_ + side, x); role[to_ + side] = open * x; };
                    put (topL, much * own);
                    if (overhead > 2) put (topMidL, much * r[(t - lateMid) & (unsigned) topMask]);
                    if (overhead > 1)
                    {
                        const float x = behind >= 0 ? filter (topFilter[side], direct[behind + side][(t - lateSide) & (unsigned) directMask], dullTop) : 0.0f;
                        put (topBackL, much * r[(t - lateBack) & (unsigned) topMask] + smTop * kTopOfSide * x);
                    }
                }
            if (has (wideL))
                for (int side : { 0, 1 })
                {
                    const float x = smWide * kWide * filter (wideFilter[side], ring[side][(t - lateWide) & (unsigned) ringMask], dullWide);
                    listen (wideL + side, x);
                    role[wideL + side] = (1.0f - smDry[0]) * x;
                }

            for (int k = 0; k < count; ++k)
            {
                const int r = bus.role[(size_t) k];
                if (r < 0) continue;
                float o = smLevel * role[r];
                if (k >= 2 && k < numIn && in[k] != nullptr)          // straight from the routing
                {
                    direct[k][t & (unsigned) directMask] = in[k][i];
                    o += smLevel * direct[k][(t - late) & (unsigned) directMask];
                }
                out[k][i] = smProgram * o;
            }
        }
        done += n;
        if (fill == hop) { runHop(); fill = 0; if (s.even) level = evenGain / s.lift; }
    }
    for (size_t k = 0; k < heard.size(); ++k) alone[k].store (heard[k], std::memory_order_relaxed);
}
