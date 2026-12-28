#pragma once

#include <array>
#include <atomic>
#include <complex>
#include <memory>
#include <mutex>
#include <vector>
#include <juce_dsp/juce_dsp.h>
#include "TripleBuffer.h"

//==============================================================================
// Upmix: stereo to 3, 4, 5, 7 or 5+2 loudspeakers. The bass goes to a subwoofer behind it, see
// BassManager.h.
//
// Model per frequency bin:  xL = c + l,  xR = c + r.  c is what both channels have
// in common (the phantom centre), l and r are the rest: sides and ambience.
//  - Centre: the least-squares estimate c = g1 xL + g2 xR for the powers of c, l
//    and r (Faller 2006; Paulus and Torcoli 2022, eq. 15). The powers come from the
//    short-time covariance. What two unrelated signals may have in common by chance
//    counts little. Four window lengths (85 to 11 ms) each give an estimate; every
//    frequency takes a weighted mean: long windows for the bass, and those in which
//    the sound is more compact, long for tones and short for attacks.
//  - Ambience: from l and r, so after the centre is gone. The part both sides hold
//    with equal power and without correlation (the smaller eigenvalue), plus what is
//    in opposite phase.
//  - Left and right are the input less centre and half of the ambience. So nothing is
//    lost or added: with the surround at 0, all loudspeakers together are the input.
//
// Against artefacts ("phasy", "watery"), each measured:
//  - The averages last five windows, so the gains do not flutter. Attacks are left to the
//    short windows; shorter averages there made it worse.
//  - Half of the ambience stays in front. Taking all of it leaves holes that come and go.
//  - What is left without the centre is in opposite phase on both sides. The surround
//    left and right get 90 degrees between them, at every frequency, so that is gone.
//    Such all-pass filters change no level, unlike short noise filters.
//  - Signals that share a loudspeaker with the front play without delay and all-pass:
//    together they are the input again, and not a comb filter.
// Loudness: a centre with the power of two loudspeakers needs 3 dB of room, so all of it is
// 3 dB down. With `even` it is as loud as the stereo it is made from: all loudspeakers
// together radiate the same power, weighted like loudness in ITU-R BS.1770. A fixed gain
// cannot do that, because the parts are not quite independent (measured: 3.0 to 4.2 dB for
// music, up to 6 with half of the centre). So the powers of input, centre and ambience and
// what they have in common are averaged over 3 s, and the gain follows from them and the
// settings, at once when those change. It never changes with the level of the music.
//
// What comes out are signals, one for each loudspeaker. SignalPatch brings them to the
// channels of the output, which may be fewer.
//
// The analysis window is long, the synthesis window short (Mauler and Martin 2007):
// the delay is 512 samples at 44.1 and 48 kHz (10.7 ms), 1024 above that.
//==============================================================================
class Upmix
{
public:
    static constexpr int kMaxOut = 8;
    enum Role : int { left, right, centre, sub, sideL, sideR, backL, backR, topL, topR, numRoles };
    enum Layout : int { three, four, five, seven, height, two, numLayouts };       // two: only the places of left and right, for a subwoofer without an upmix

    // The signals in their order: L R C Sub Ls Rs, then back or top. Each keeps its place in
    // every layout. -1: not there.
    struct Shape { int count = 0; std::array<int, kMaxOut> role {}; };
    static Shape shape (int layout, bool withSub);

    struct Settings
    {
        float centre = 1.0f;                                // 0: stays in left and right, 1: all of it to the centre
        float surround = 1.0f;                              // 0 to 2. Up to 1 it is moved from the front, above that also louder
        float crossover = 80.0f;                            // Hz. No surround below (and never below 120)
        bool bassInFront = true;                            // no centre below either: there is no subwoofer
        std::array<bool, 2> dry {};                         // sides, back or top: on the same loudspeaker as the front
        bool joined = false;                                // back or top on the same one as the sides
        bool even = false;                                  // as loud as stereo, else 3 dB down
        // For that: the centre plays from left and right, what SignalPatch adds, and whether the
        // gain stays as it is (while one signal plays alone).
        bool centreInFront = false, hold = false;
        float lift = 1.0f;
    };

    void set (const Settings&);                             // any thread but the audio thread
    Settings get() const { const std::lock_guard<std::mutex> lk (mtx); return wanted; }

    void prepare (double sampleRate);                       // allocates; while no callback runs
    int  getLatency() const { return 2 * hop; }             // samples
    float getEvenDb() const { return evenDb.load (std::memory_order_relaxed); }    // what `even` adds

    // Audio thread. start() while the output is silent.
    void start (int layout, bool withSub) noexcept;
    void skip() noexcept { stale = true; }                  // something else plays: forget what is in the buffers
    // in: what the router made, at least left and right. Further channels are added to the
    // signal in the same place, delayed as much. out: shape().count signals (null: not there).
    void process (const float* const* in, int numIn, float* const* out, int numOut, int numSamples) noexcept;

private:
    using Cpx = std::complex<float>;

    // One window length: from a frame to the two gains of the centre in each of its bins.
    struct Resolution
    {
        int size = 0, bins = 0;
        std::unique_ptr<juce::dsp::FFT> fft;
        std::vector<float> window, chance, ll, rr, lr, p1, p2, p3, mag, compact, g1, g2, weight, frac;
        std::vector<int> half, wide, index;                 // widths of the averages; where the bins of the longest window lie
        float step = 0;                                     // of the average over time
    };

    void reset() noexcept;
    void runHop() noexcept;
    void analyse (Resolution&) noexcept;
    void spectra (Resolution&) noexcept;                    // fills xl, xr
    void average (std::vector<float>& p, const std::vector<int>& half, int bins, bool triangle = true) noexcept;
    void cutoffs() noexcept;
    void weigh() noexcept;                                  // the powers of this frame, for `even`
    void balance() noexcept;                                // the gain that follows from them

    double fs = 48000.0;
    int longest = 4096, hop = 256;
    std::vector<Resolution> res;
    std::vector<float> synthesis, lateWindow[3];            // the same for the surround: of the sides, back and top
    std::vector<Cpx> frame, spectrum, xl, xr, inL, inR, bins2, turn[6];    // turn: delay and phase of the surround, left and right of each
    std::vector<double> running;
    std::vector<float> tmp;
    // ambience, on the bins of the longest window
    std::vector<float> all, arr, alr, wide1, wide2, wide3, gainC1, gainC2, votes, cutC, cutA;
    std::vector<int> wideHalf;
    float wideStep = 0, compactStep = 0;

    // Averages over both sides: x is the input, c the centre, a the ambience.
    struct Powers { double xx = 0, cc = 0, aa = 0, xc = 0, xa = 0, ca = 0; } powers;
    std::vector<float> loudness;                            // of each bin, scaled to the power of the signal
    double evenStep = 0;
    float evenGain = 1.0f;                                  // of all signals, before the 3 dB
    std::atomic<float> evenDb { 0.0f };

    // From the frames: centre, ambience left and right, then as the surround plays it.
    static constexpr int kTracks = 7;
    std::vector<float> ring[2], direct[kMaxOut], overlap[kTracks], ready[kTracks];
    int ringMask = 0, directMask = 0;
    unsigned now = 0;                                       // samples since the start
    int fill = 0, settling = 0;                             // settling: samples to go before it is heard

    Shape bus = shape (five, false);
    int layout = five;
    bool withSub = false, stale = true, limitUsed = false;
    float smCentre = 1, smAmb = 1, smTake = 1, smDryAmb = 1, smProgram = 1, smLevel = 1, cutUsed = -1, glide = 0.002f;
    std::array<float, 2> smDry {};
    float smJoined = 0;

    mutable std::mutex mtx;
    Settings wanted;
    TripleBuffer<Settings> published;
};
