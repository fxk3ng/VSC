#pragma once

#include <array>
#include <atomic>
#include <complex>
#include <memory>
#include <mutex>
#include <vector>
#include <juce_dsp/juce_dsp.h>
#include "TripleBuffer.h"
#if JUCE_LINUX
 #include "linux/Fft.h"
#endif

//==============================================================================
// Upmix: stereo to 3, 4, 5, 7 or 9 loudspeakers, with up to 6 more at the top. The bass goes to a
// subwoofer behind it, see BassManager.h. If the source has more channels than two, they play as
// they are, and only what it does not have is made (`given`): from 5.1, just the top.
//
// Per frequency bin:
//  - Centre: c = g1 xL + g2 xR, the sum that leaves alone what is the same in both channels and
//    has the least power otherwise (a minimum-variance beam, Capon 1969, for a source in the
//    middle). Then a fixed curve over how alike the channels are, 0 to 1, as behind microphone
//    arrays (Zelinski 1988) and in the first upmixes of this kind (Avendano and Jot 2002). All
//    from short-time averages of the input. Four window lengths (85 to 11 ms) each give an
//    estimate; every frequency takes a weighted mean: long windows for the bass, and those in
//    which the sound is more compact, long for tones and short for attacks.
//  - Left and right: the input less the centre, and nothing else. So with the centre they are
//    always the input, and errors of the separation cancel.
//  - Surround: added to that. From what is left without the centre, less where one side is
//    louder than the other, because an instrument sits there (panning index, Avendano 2003).
//    The same gain on both sides. At 100 % the front and the surround play as much of it.
//  - Top: a quiet, late and duller copy of left and right, like the first reflection of a
//    ceiling. Nothing is taken apart for it. Further back it comes later, and the last pair also
//    has one of the surround channels, if the source has these.
//  - Wide: the same from the side walls, a little louder and earlier.
//
// Against artefacts ("phasy", "watery"), each measured:
//  - The averages last five windows, so the gains do not flutter. Attacks are left to the
//    short windows; shorter averages there made it worse.
//  - What is left without the centre is in opposite phase on both sides. The surround
//    left and right get 90 degrees between them, at every frequency, so that is gone.
//    Such all-pass filters change no level, unlike short noise filters.
//  - Signals that share a loudspeaker with the front add nothing there, and above 100 % the
//    ambience without delay and all-pass: it is the input again, and not a comb filter.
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
    static constexpr int kMaxOut = 16;
    // top: the only pair up there, or the one in front.
    enum Role : int { left, right, centre, sub, sideL, sideR, backL, backR, topL, topR, topBackL, topBackR, topMidL, topMidR, wideL, wideR, numRoles };
    // two: only the places of left and right, for a subwoofer without an upmix. From fiveFour on: ear level, then top.
    enum Layout : int { three, four, five, seven, height, two, fiveFour, sevenTwo, sevenFour, nineFour, nineSix, numLayouts };

    // The signals in their order, which is also the usual one for sources with as many channels:
    // L R C Sub Ls Rs, then back, wide and top. -1: not there.
    struct Shape { int count = 0; std::array<int, kMaxOut> role {}; };
    static Shape shape (int layout, bool withSub);
    // What it makes for such a layout, one bit for each role, if the source itself plays `given`.
    static unsigned makes (int layout, unsigned given);
    static bool has (int layout, int role) { for (int r : shape (layout, false).role) if (r == role) return true; return false; }

    struct Settings
    {
        float centre = 1.0f;                                // 0: stays in left and right, 1: all of it to the centre
        float surround = 1.0f;                              // 0 to 2. 1: as much room sound as in left and right
        float crossover = 80.0f;                            // Hz. No surround below (and never below 120)
        bool bassInFront = true;                            // no centre below either: there is no subwoofer
        std::array<bool, 3> dry {};                         // sides, back, top: on the same loudspeaker as the front. For the wide ones, like the sides
        std::array<bool, 2> joined {};                      // back, top: on the same one as the sides
        unsigned given = 0;                                 // one bit for each role that the source itself plays: nothing is made for it
        bool even = false;                                  // as loud as stereo, else 3 dB down
        bool before = false;                                // with `even`: the gain comes in front of it, see SourceMix.h, and takes what getGrowth() says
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
    float getGrowth() const noexcept { return growth; }     // audio thread: how much more power there is than in left and right, before any gain
    // Peak of a signal made here in the last block, as its own loudspeaker would play it. For the meters: on a loudspeaker of the front it adds nothing.
    float getAlone (int signal) const { return alone[(size_t) signal].load (std::memory_order_relaxed); }

    // Audio thread. start() while the output is silent.
    void start (int layout, bool withSub) noexcept;
    void skip() noexcept { stale = true; }                  // something else plays: forget what is in the buffers
    // in: what the router made, at least left and right. Further channels are added to the
    // signal in the same place, delayed as much. out: shape().count signals (null: not there).
    void process (const float* const* in, int numIn, float* const* out, int numOut, int numSamples) noexcept;

private:
    using Cpx = std::complex<float>;
   #if JUCE_LINUX
    using Transform = Fft;
   #else
    using Transform = juce::dsp::FFT;
   #endif

    // One window length: from a frame to the two gains of the centre in each of its bins.
    struct Resolution
    {
        int size = 0, bins = 0;
        std::unique_ptr<Transform> fft;
        std::vector<float> window, ll, rr, lr, p1, p2, p3, mag, compact, g1, g2, weight, frac;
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
    std::vector<float> synthesis, lateWindow[3], wideShape; // the same for the surround: of the sides, back and top. wideShape: power of the filter of the wide ones
    std::vector<Cpx> frame, spectrum, xl, xr, inL, inR, bins2, turn[6];    // turn: delay and phase of the surround, left and right of each
    std::vector<double> running;
    std::vector<float> tmp;
    // ambience, on the bins of the longest window
    std::vector<float> all, arr, wide1, wide2, gainC1, gainC2, votes, cutC, cutA;
    std::vector<int> wideHalf;
    float wideStep = 0, compactStep = 0;

    // Averages over both sides: x is the input, c the centre, a the ambience, t the top, w the wide ones.
    struct Powers { double xx = 0, cc = 0, aa = 0, xc = 0, xa = 0, ca = 0, tt = 0, ww = 0; } powers;
    std::vector<float> loudness;                            // of each bin, scaled to the power of the signal
    double evenStep = 0;
    float evenGain = 1.0f, growth = 1.0f;                   // of all signals, before the 3 dB
    std::atomic<float> evenDb { 0.0f };
    std::array<std::atomic<float>, kMaxOut> alone {};

    // From the frames: centre, ambience left and right, then as the surround plays it.
    static constexpr int kTracks = 9;                       // sides from 3, back from 5, top from 7
    std::vector<float> ring[2], direct[kMaxOut], topRing[2], overlap[kTracks], ready[kTracks];
    int ringMask = 0, directMask = 0, topMask = 0;
    unsigned now = 0;                                       // samples since the start
    int fill = 0, settling = 0;                             // settling: samples to go before it is heard

    // How much of each is made. 0 for what the layout does not have, or the source has already.
    struct Amounts { float centre = 0, surround = 0, top = 0, wide = 0; };
    Amounts amounts (const Settings&) const noexcept;
    bool has (int role) const noexcept { return place[(size_t) role] >= 0; }
    int topPairs() const noexcept { return has (topMidL) ? 3 : has (topBackL) ? 2 : has (topL) ? 1 : 0; }

    Shape bus = shape (five, false);
    std::array<int, numRoles> place {};                     // of each role in the shape, or -1
    int layout = five;
    bool withSub = false, stale = true, limitUsed = false;
    float smCentre = 1, smAmb = 1, smTop = 0, smWide = 0, smDryAmb = 0, smProgram = 1, smLevel = 1, cutUsed = -1, glide = 0.002f;
    std::array<float, 3> smDry {};
    std::array<float, 2> smJoined {};
    struct OnePole { float low = 0, high = 0; };
    OnePole wideFilter[2], topFilter[2];
    float dullWide = 0, dullTop = 0, thin = 0;              // of these filters: 8 kHz, 5 kHz and 120 Hz

    mutable std::mutex mtx;
    Settings wanted;
    TripleBuffer<Settings> published;
};
