// Offline DSP tests: no audio device, no engine. Run: ctest --test-dir engine/build
#include "../Source/BlockClock.h"
#include "../Source/ClockLock.h"
#include "../Source/StereoRing.h"
#include "../Source/EqRack.h"
#include "../Source/FeedbackGuard.h"
#include "../Source/MonitorStage.h"
#include "../Source/OutputPatch.h"
#include "../Source/Router.h"
#include "../Source/SharedList.h"
#include "../Source/SignalPatch.h"
#include "../Source/BassManager.h"
#include "../Source/SpeakerNoise.h"
#include "../Source/SpectrumAnalyzer.h"
#include "../Source/Upmix.h"
#include "../Source/Formats.h"
#include "../Source/SourceMix.h"
#include "../Source/MidiLogic.h"
#include <chrono>
#include <complex>
#include <cstdio>
#include <functional>
#include <limits>
#include <memory>
#include <string>
#include <thread>

namespace
{
    int failures = 0;
    void check (bool ok, const char* what, double value)
    {
        std::printf ("%s  %-66s %9.3f\n", ok ? "ok  " : "FAIL", what, value);
        if (! ok) ++failures;
    }

    constexpr double kPi = 3.14159265358979323846;
    double db (double x) { return 20.0 * std::log10 (std::max (1e-12, x)); }
    using Signal = std::function<double (double t)>;
    Signal sine (double f, double a) { return [=] (double t) { return a * std::sin (2 * kPi * f * t); }; }

    double level (const std::vector<float>& x, size_t from, size_t n, double f, double fs)
    {
        std::complex<double> s;
        for (size_t i = 0; i < n; ++i)
            s += (0.5 - 0.5 * std::cos (2 * kPi * (double) i / (double) n)) * (double) x[from + i]
                 * std::polar (1.0, -2 * kPi * f * (double) i / fs);
        return std::abs (s) * 4.0 / (double) n;
    }
    double peakOf (const std::vector<float>& x, size_t from, size_t to)
    {
        float m = 0; for (size_t i = from; i < to; ++i) m = std::fmax (m, std::fabs (x[i])); return m;
    }
    // Everything above 2 kHz (8th-order high-pass): a click shows up here.
    std::vector<float> clicks (std::vector<float> x, double fs)
    {
        const auto c = vsc::computeCoeffs (vsc::FilterType::HighPass, 2000, 0, 0.707, fs);
        for (int k = 0; k < 4; ++k) { vsc::BiquadState s; for (auto& v : x) v = s.process (v, c); }
        return x;
    }
    MultiBandEq::BandSetting band (vsc::FilterType t, float f, float g, float q)
    {
        MultiBandEq::BandSetting b; b.type = (int) t; b.frequency = f; b.gainDb = g; b.q = q; return b;
    }
    const auto Peak = vsc::FilterType::Peaking;

    // Exact response of the analogue-prototype formulas in long double.
    double expected (const MultiBandEq::BandSetting& b, double f, double fs)
    {
        const long double A = std::pow (10.0L, (long double) b.gainDb / 40), w = 2 * (long double) kPi * b.frequency / fs,
                          al = std::sin (w) / (2 * (long double) b.q), cw = std::cos (w);
        const std::complex<long double> z = std::polar (1.0L, -2 * (long double) kPi * f / fs);
        const auto num = (1 + al * A) - 2 * cw * z + (1 - al * A) * z * z;
        const auto den = (1 + al / A) - 2 * cw * z + (1 - al / A) * z * z;
        return (double) (20 * std::log10 (std::abs (num / den)));
    }

    void eqResponse()
    {
        for (double fs : { 44100.0, 48000.0, 96000.0, 192000.0 })
        {
            double worst = 0;
            for (auto b : { band (Peak, 20, 6, 10), band (Peak, 1000, -9, 2), band (Peak, 16000, 6, 1) })
            {
                MultiBandEq eq; eq.setBands ({ b }); eq.prepare (fs);
                std::vector<float> h ((size_t) (fs * 6));  h[0] = 1.0f;
                float* p = h.data();
                eq.process (&p, 1, (int) h.size());
                for (double r : { 0.8, 1.0, 1.15 })
                {
                    const double f = std::min (b.frequency * r, fs * 0.45);
                    std::complex<double> s;
                    for (size_t i = 0; i < h.size(); ++i) s += (double) h[i] * std::polar (1.0, -2 * kPi * f * (double) i / fs);
                    worst = std::max (worst, std::fabs (db (std::abs (s)) - expected (b, f, fs)));
                }
            }
            char n[80]; std::snprintf (n, sizeof n, "EQ response error at %.0f Hz sample rate (dB)", fs);
            check (worst < 0.02, n, worst);
        }
    }

    double clickLevel (const Signal& sig, std::function<void (EqRack&)> before, std::function<void (EqRack&)> change)
    {
        const double fs = 48000; EqRack r; r.setGlobal ({}); before (r); r.prepare (fs);
        std::vector<float> out;
        for (int k = 0; k < 200; ++k)
        {
            if (k == 100) change (r);
            std::vector<float> x (480);
            for (int i = 0; i < 480; ++i) x[(size_t) i] = (float) sig ((k * 480 + i + 120) / fs);
            float* p = x.data(); r.process (&p, 1, 480);
            out.insert (out.end(), x.begin(), x.end());
        }
        return db (peakOf (clicks (out, fs), 47990, 56000));
    }

    void eqClicks()
    {
        const auto s = sine (100, 0.5);
        using V = std::vector<MultiBandEq::BandSetting>;
        auto set = [] (V v) { return [v] (EqRack& r) { r.setGlobal (v); }; };
        const auto p0 = band (Peak, 100, 0, 1), p12 = band (Peak, 100, 12, 1);
        auto off = p12; off.enabled = false;
        auto t = [&] (const char* n, V a, std::function<void (EqRack&)> b) { const double v = clickLevel (s, set (a), b); check (v < -70, n, v); };
        t ("click: gain 0 -> +12 dB (dBFS above 2 kHz)", { p0 }, set ({ p12 }));
        t ("click: band +12 dB on -> off", { p12 }, set ({ off }));
        t ("click: band off -> on", { off }, set ({ p12 }));
        t ("click: band deleted", { p12 }, set ({}));
        t ("click: bypass", { p12 }, [] (EqRack& r) { r.setBypass (true); });
        t ("click: type low shelf -> high-pass", { band (vsc::FilterType::LowShelf, 200, 9, 0.7f) }, set ({ band (vsc::FilterType::HighPass, 200, 0, 0.7f) }));
        t ("click: frequency 60 -> 400 Hz", { band (Peak, 60, 9, 2) }, set ({ band (Peak, 400, 9, 2) }));
    }

    void eqStaleState()
    {
        const double fs = 48000; auto b = band (Peak, 60, 18, 6); auto off = b; off.enabled = false;
        MultiBandEq e; e.setBands ({ b }); e.prepare (fs);
        std::vector<float> x (480); float* p = x.data(); const auto s = sine (60, 0.25);
        for (int k = 0; k < 100; ++k) { for (int i = 0; i < 480; ++i) x[(size_t) i] = (float) s ((k * 480 + i) / fs); e.process (&p, 1, 480); }
        e.setBands ({ off });
        for (int k = 0; k < 100; ++k) { std::fill (x.begin(), x.end(), 0.f); e.process (&p, 1, 480); }
        e.setBands ({ b });
        double m = 0; for (int k = 0; k < 20; ++k) { std::fill (x.begin(), x.end(), 0.f); e.process (&p, 1, 480); m = std::max (m, peakOf (x, 0, 480)); }
        check (m == 0.0, "band re-enabled in silence stays silent (peak)", m);
    }

    void eqLfoStable()
    {
        auto b = band (Peak, 1000, 12, 8); b.lfoOn = true; b.lfoRateHz = 7; b.lfoDepth = 2;
        MultiBandEq e; e.setBands ({ b }); e.prepare (48000);
        std::vector<float> x (48000); for (size_t i = 0; i < x.size(); ++i) x[i] = (float) sine (300, 0.2) ((double) i / 48000);
        float* p = x.data(); e.process (&p, 1, 48000);
        const double pk = peakOf (x, 0, x.size()); check (pk < 0.9 && pk > 0.15, "LFO sweep stays bounded (peak)", pk);
    }

    void router()
    {
        Router r; Router::Config c; c.wire[0][0] = c.wire[1][0] = c.wire[2][1] = true; c.inGain[1] = 0.5f; c.inPhase[2] = true; c.master = 0.5f;
        r.setConfig (c); r.prepare (48000);
        std::vector<float> in (512, 0.2f), o1 (512), o2 (512); const float* i[3] = { in.data(), in.data(), in.data() }; float* o[2] = { o1.data(), o2.data() };
        r.process (i, 3, o, 2, 512);
        check (std::fabs (o1[511] - 0.15f) < 1e-5f, "router sums wires with gains", o1[511]);
        check (std::fabs (o2[511] + 0.1f) < 1e-5f, "router inverts phase", o2[511]);
        Router::OutputMask block {}; block[0] = true; r.setBlocked (block);
        for (int k = 0; k < 20; ++k) r.process (i, 3, o, 2, 512);
        check (peakOf (o1, 0, 512) == 0.0 && std::fabs (o2[511] + 0.1f) < 1e-5f, "blocked output is silent, the other plays on", peakOf (o1, 0, 512));
        r.setConfig (c); r.process (i, 3, o, 2, 512);
        check (peakOf (o1, 0, 512) == 0.0, "new wiring does not open a blocked output", peakOf (o1, 0, 512));
        r.setBlocked ({}); for (int k = 0; k < 20; ++k) r.process (i, 3, o, 2, 512);
        check (std::fabs (o1[511] - 0.15f) < 1e-5f, "unblocked output plays its wires again", o1[511]);

        auto change = [] (std::function<void (Router::Config&)> f)
        {
            Router q; q.prepare (48000); std::vector<float> all;
            for (int k = 0; k < 200; ++k)
            {
                if (k == 100) { auto cc = q.getConfig(); f (cc); q.setConfig (cc); }
                std::vector<float> x (480), a (480), b (480); for (int n = 0; n < 480; ++n) x[(size_t) n] = (float) sine (100, 0.5) ((k * 480 + n + 120) / 48000.0);
                const float* pi[2] = { x.data(), x.data() }; float* po[2] = { a.data(), b.data() }; q.process (pi, 2, po, 2, 480); all.insert (all.end(), a.begin(), a.end());
            }
            return db (peakOf (clicks (all, 48000), 47990, 56000));
        };
        double v = change ([] (Router::Config& cc) { cc.wire[0][0] = false; });  check (v < -55, "click: wire removed", v);
        v = change ([] (Router::Config& cc) { cc.inPhase[0] = true; });          check (v < -50, "click: phase flipped", v);
    }

    // A faulty app can send samples that are no numbers. One of them must not silence anything for good.
    void notANumber()
    {
        const float nan = std::nanf (""), inf = INFINITY;
        std::vector<float> in (512, 0.2f), other (512, 0.2f), o1 (512), o2 (512);
        const float* i[2] = { in.data(), other.data() }; float* o[2] = { o1.data(), o2.data() };
        Router r; r.prepare (48000);
        for (float bad : { nan, inf, -inf, 1e30f })
        {
            in[100] = bad; r.process (i, 2, o, 2, 512);
            bool clean = true; for (float v : o1) clean = clean && std::isfinite (v) && std::fabs (v) < 1;
            check (clean && o1[100] == 0.0f && o2[100] > 0.19f, "a sample that is no number is silent, only where it is wired to", o1[100]);
        }
        in[100] = 0.2f; r.process (i, 2, o, 2, 512);
        check (std::fabs (o1[511] - 0.2f) < 1e-5f, "and the sound goes on after it", o1[511]);

        SpectrumAnalyzer a; a.prepare (48000); a.start(); a.getMagnitudesDb();
        auto wait = [] (int ms) { std::this_thread::sleep_for (std::chrono::milliseconds (ms)); };
        auto fill = [&a] (float amp, float bad) { for (int n = 0; n < SpectrumAnalyzer::kRing; ++n) a.pushSample (n % 1000 == 7 ? bad : amp * (float) std::sin (2 * kPi * 1000 * n / 48000.0)); };
        auto peak = [&a] { float m = -999; bool ok = true; for (float v : a.getMagnitudesDb()) { ok = ok && std::isfinite (v); m = std::max (m, v); } return ok ? m : std::nanf (""); };
        fill (0.5f, nan); wait (150);
        check (std::isfinite (peak()), "spectrum: no number that is none", peak());
        fill (0.5f, 0.0f); wait (150);
        check (std::fabs (peak() + 9.4f) < 1.0f, "spectrum: and it goes on after it (sine of -6 dBFS, smoothed)", peak());
        check (! a.isAsleep(), "spectrum: works while somebody looks", 0);
        wait (2300);
        check (a.isAsleep(), "spectrum: sleeps when nobody does", 0);
        const float first = peak(); wait (150);
        check (first <= SpectrumAnalyzer::kFloorDb && std::fabs (peak() + 9.4f) < 1.0f, "spectrum: and wakes up again, without an old picture", peak());
        wait (2300);
        const auto t0 = std::chrono::steady_clock::now(); a.stop();
        const double ms = 1000 * std::chrono::duration<double> (std::chrono::steady_clock::now() - t0).count();
        check (ms < 100, "spectrum: can be stopped while it sleeps (ms)", ms);
    }

    void sharedList()
    {
        struct Item { int value; std::atomic<int>& alive; Item (int v, std::atomic<int>& a) : value (v), alive (a) { ++alive; } ~Item() { value = -1; --alive; } };
        std::atomic<int> alive { 0 };
        {
            SharedList<Item> shared; std::atomic<bool> stop { false }; std::atomic<long> wrong { 0 }, seen { 0 };
            std::thread reader ([&] { while (! stop.load()) shared.forEach ([&] (Item& i) { ++seen; for (int k = 0; k < 20; ++k) if (i.value < 0) ++wrong; }); });
            // Much faster than any user: each change drops the objects of the one before.
            const auto until = std::chrono::steady_clock::now() + std::chrono::milliseconds (400);
            for (int n = 0; std::chrono::steady_clock::now() < until; ++n)
            {
                std::vector<std::shared_ptr<Item>> l; for (int k = 0; k < 1 + n % 5; ++k) l.push_back (std::make_shared<Item> (n, alive));
                shared.publish (l);
            }
            stop = true; reader.join();
            check (wrong == 0 && seen > 1000, "shared list: never an object that is gone (visits)", (double) seen);
            shared.publish ({});
            int n = 0; shared.forEach ([&] (Item&) { ++n; });
            check (n == 0 && alive == 0, "shared list: lets go of them once they are out", alive);
        }
    }

    void monitorStage()
    {
        MonitorStage m; m.prepare (48000); std::vector<float> all;
        for (int k = 0; k < 200; ++k)
        {
            if (k == 100) m.mute.store (true);
            std::vector<float> a (480), b (480); for (int n = 0; n < 480; ++n) a[(size_t) n] = b[(size_t) n] = (float) sine (100, 0.5) ((k * 480 + n + 120) / 48000.0);
            float* p[2] = { a.data(), b.data() }; m.process (p, 2, 480); all.insert (all.end(), a.begin(), a.end());
        }
        const double v = db (peakOf (clicks (all, 48000), 47990, 56000)); check (v < -45, "click: mute", v);
        check (peakOf (all, 90000, 96000) == 0.0, "mute reaches true silence", peakOf (all, 90000, 96000));
    }

    void outputPatch()
    {
        OutputPatch p; p.prepare (48000);
        std::vector<std::vector<float>> all (6);
        // Plays a sine on the bus for `blocks` blocks of 480 on a device with 6 channels.
        auto play = [&] (int blocks, int deviceChannels = 6)
        {
            int bus = 0;
            for (int k = 0; k < blocks; ++k)
            {
                std::vector<std::vector<float>> d (6, std::vector<float> (480));
                float* out[6]; for (int c = 0; c < 6; ++c) out[c] = d[(size_t) c].data();
                float* b[8] = {};
                bus = p.connect (out, deviceChannels, b, 8);
                for (int c = 0; c < bus; ++c) if (b[c] != nullptr) for (int n = 0; n < 480; ++n) b[c][n] = (float) sine (100, 0.5) (((int) all[0].size() + n + 120) / 48000.0);
                p.fade (b, bus, 480);
                for (size_t c = 0; c < 6; ++c) all[c].insert (all[c].end(), d[c].begin(), d[c].end());
            }
            return bus;
        };
        auto level = [&] (int c, size_t from) { return peakOf (all[(size_t) c], from, all[(size_t) c].size()); };
        play (20); double sum = 0; for (int c = 0; c < 6; ++c) sum += level (c, 0);
        check (sum == 0.0, "launch: silent until the channels are known", sum);
        p.set (3); check (play (20) == 2 && p.busChannels (6) == 2, "a pair is a stereo bus", p.busChannels (6));
        check (level (2, 14400) > 0.49 && level (3, 14400) > 0.49, "plays on 3/4", level (2, 14400));
        sum = level (0, 0) + level (1, 0) + level (4, 0) + level (5, 0); check (sum == 0.0, "and on no other channel", sum);

        const size_t change = all[0].size(); p.set (1); play (20);
        size_t last = 0, first = 0;
        for (size_t n = change; n < all[0].size(); ++n) { if (all[2][n] != 0.0f || all[3][n] != 0.0f) last = n; if (first == 0 && (all[0][n] != 0.0f || all[1][n] != 0.0f)) first = n; }
        check (first > last, "3/4 to 1/2: never both, silence between them (ms)", ((double) first - (double) last) / 48.0);
        check ((double) (first - change) / 48.0 < 60, "3/4 to 1/2: plays again after (ms)", (double) (first - change) / 48.0);
        for (int c : { 0, 2 }) { const double v = db (peakOf (clicks (all[(size_t) c], 48000), change - 2400, all[0].size() - 2400)); check (v < -45, c ? "click: pair left" : "click: pair entered", v); }

        const size_t back = all[0].size(); p.set (5); play (1); p.set (1); play (20);
        check (level (4, back) == 0.0 && level (0, back + 4800) > 0.49, "changed its mind: never touches the other pair", level (4, back));
        p.set (5); play (20); const size_t gone = all[0].size();
        check (play (5, 4) == 0, "the pair is gone: no bus", 0);
        sum = 0; for (int c = 0; c < 6; ++c) sum += level (c, gone); check (sum == 0.0, "and silence, not other loudspeakers", sum);
        p.set (0); play (20); check (play (1) == 6 && p.busChannels (6) == 6, "all channels again", p.busChannels (6));
        { OutputPatch::Plan l; l.signals = l.upmix = true; l.count = 6; l.channel = { 1, 2, 3, 4, 5, 6 }; p.set (l); play (20); check (play (1, 4) == 4 && play (1) == 6, "upmix: channels the device has lost are left out, the others play", 4); p.set (0); play (20); }

        OutputPatch::Plan u; u.signals = u.upmix = true; u.count = 3; u.channel = { 5, 6, 2 };
        p.began(); p.set (u); play (3); check (! p.began(), "upmix: not begun while the old one fades out", 0);
        const size_t up = all[0].size(); play (20);
        check (p.began() && p.playing().upmix && p.busChannels (6) == 3, "upmix: the channels of the list", p.busChannels (6));
        check (level (4, up + 4800) > 0.49 && level (5, up + 4800) > 0.49 && level (1, up + 4800) > 0.49, "plays on 5, 6 and 2", level (1, up + 4800));
        sum = level (0, up + 4800) + level (2, up + 4800) + level (3, up + 4800); check (sum == 0.0, "and on no other channel", sum);
        check (play (5, 5) == 0, "one of its channels is gone: silence", 0);
    }

    using Channels = std::vector<std::vector<float>>;
    // What the signals become on `outs` outputs, wired as said (one bit for each output).
    Channels patched (const Channels& signals, const std::array<unsigned, SignalPatch::kSignals>& wires, int outs, std::array<float, SignalPatch::kSignals> level = { 1, 1, 1, 1, 1, 1, 1, 1 }, int solo = -1, double fs = 48000,
                      const std::function<void (SignalPatch&, size_t)>& each = {})
    {
        SignalPatch p; p.prepare (fs); auto c = SignalPatch::wire (wires, level, 2, solo); p.set (c); p.start (c.plan);
        Channels out ((size_t) outs, std::vector<float> (signals[0].size()));
        for (size_t at = 0; at < signals[0].size(); at += 256)
        {
            const float* i[8] = {}; float* o[8] = {};
            for (size_t k = 0; k < signals.size(); ++k) i[k] = signals[k].data() + at;
            for (size_t k = 0; k < out.size(); ++k) o[k] = out[k].data() + at;
            if (each) each (p, at);
            p.process (i, (int) signals.size(), o, outs, (int) std::min ((size_t) 256, signals[0].size() - at));
        }
        return out;
    }
    // On two outputs, as the server wires them: the centre on both, no subwoofer.
    static constexpr std::array<unsigned, SignalPatch::kSignals> kShared { 1, 2, 3, 0, 1, 2, 1, 2 };

    // Everything the upmix makes of l and r, without its own delay.
    Channels upmixed (const std::vector<float>& l, const std::vector<float>& r, int layout, bool sub, bool fold, const Upmix::Settings& s, double fs = 48000, int block = 256,
                      const std::function<void (Upmix&, size_t)>& each = {}, const Channels& more = {}, int solo = -1)
    {
        auto u = std::make_unique<Upmix>(); auto wanted = s; wanted.bassInFront = ! sub || fold; u->set (wanted); u->prepare (fs); u->start (layout, sub);
        BassManager b; BassManager::Settings to; to.cut.fill (s.crossover); to.weight[2] = 1.41421356f; b.set (to); b.prepare (fs);
        const size_t late = (size_t) u->getLatency(), settled = (size_t) fs / 2, n = l.size();      // starts with silence until it has faded in
        Channels in (2 + more.size(), std::vector<float> (settled + n + late)), out ((size_t) Upmix::shape (layout, sub).count, std::vector<float> (settled + n + late));
        std::copy (l.begin(), l.end(), in[0].begin() + (long) settled); std::copy (r.begin(), r.end(), in[1].begin() + (long) settled);
        for (size_t c = 0; c < more.size(); ++c) std::copy (more[c].begin(), more[c].end(), in[c + 2].begin() + (long) settled);
        for (size_t p = 0; p < in[0].size(); p += (size_t) block)
        {
            const float* i[16] = {}; float* o[16] = {};
            for (size_t c = 0; c < in.size(); ++c) i[c] = in[c].data() + p;
            for (size_t c = 0; c < out.size(); ++c) o[c] = Upmix::shape (layout, sub).role[c] >= 0 ? out[c].data() + p : nullptr;
            if (each && p >= settled) each (*u, p - settled);
            u->process (i, (int) in.size(), o, (int) out.size(), (int) std::min ((size_t) block, in[0].size() - p));
            if (sub) b.process (o, (int) out.size(), (int) std::min ((size_t) block, in[0].size() - p), ! fold);
        }
        for (auto& c : out) c.erase (c.begin(), c.begin() + (long) (settled + late));
        return fold ? patched (out, kShared, 2, { 1, 1, 1, 1, 1, 1, 1, 1 }, solo, fs) : out;
    }
    double power (const std::vector<float>& x, size_t from = 0) { double s = 0; for (size_t i = from; i < x.size(); ++i) s += (double) x[i] * x[i]; return s; }
    double errorDb (const std::vector<float>& a, const std::vector<float>& b) { double e = 0; for (size_t i = 0; i < a.size(); ++i) e += std::pow ((double) a[i] - b[i], 2); return 0.5 * db (e / std::max (1e-30, power (b))); }
    // How much of a is in x: the factor by which a would have to be taken off to leave the least.
    double shareDb (const std::vector<float>& x, const std::vector<float>& a) { double s = 0; for (size_t i = 0; i < a.size(); ++i) s += (double) x[i] * a[i]; return db (std::abs (s) / power (a)); }
    std::vector<float> mixOf (std::initializer_list<std::pair<const std::vector<float>*, float>> parts)
    {
        std::vector<float> o (parts.begin()->first->size()); for (auto& p : parts) for (size_t i = 0; i < o.size(); ++i) o[i] += p.second * (*p.first)[i]; return o;
    }
    // Power of x in a band a third of an octave wide around f. Two band-passes in a row.
    double band (const std::vector<float>& x, double f, double fs = 48000)
    {
        const double w = 2 * kPi * f / fs, al = std::sin (w) / (2 * 4.32), a0 = 1 + al; double z[4] = {}, sum = 0;
        for (size_t i = 0; i < x.size(); ++i)
        {
            double v = x[i];
            for (int k : { 0, 2 }) { const double y = al / a0 * v + z[k]; z[k] = 2 * std::cos (w) / a0 * y + z[k + 1]; z[k + 1] = -al / a0 * v - (1 - al) / a0 * y; v = y; }
            if (i >= 9600) sum += v * v;
        }
        return sum;
    }
    // Power weighted like loudness, both filters of ITU-R BS.1770 at 48 kHz.
    double loud (const std::vector<float>& x, size_t from = 0, size_t to = ~(size_t) 0)
    {
        double a = 0, b = 0, c = 0, d = 0, sum = 0;
        for (size_t i = 0; i < std::min (to, x.size()); ++i)
        {
            const double y = 1.53512485958697 * x[i] + a; a = -2.69169618940638 * x[i] + 1.69065929318241 * y + b; b = 1.19839281085285 * x[i] - 0.73248077421585 * y;
            const double z = y + c; c = -2 * y + 1.99004745483398 * z + d; d = y - 0.99007225036621 * z; if (i >= from) sum += z * z;
        }
        return sum;
    }
    // How much louder all of y together is than left and right, dB.
    double louder (const Channels& y, const std::vector<float>& l, const std::vector<float>& r, size_t from = 0, size_t to = ~(size_t) 0)
    {
        double s = 0; for (auto& c : y) s += loud (c, from, to); return 0.5 * db (s / (loud (l, from, to) + loud (r, from, to)));
    }
    std::vector<float> noiseOf (unsigned seed, size_t n, float level)
    {
        std::vector<float> x (n); for (auto& v : x) { seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5; v = level * (float) (int) seed * 4.66e-10f; } return x;
    }
    // A made-up player: notes with overtones that fade, or (glide) a voice that slides.
    std::vector<float> player (std::initializer_list<double> notes, double secs, double bright, bool glide, double fs)
    {
        std::vector<float> x ((size_t) (secs * fs)); const std::vector<double> f (notes); double phase = 0;
        for (size_t i = 0; i < x.size(); ++i)
        {
            const double t = (double) i / fs, at = t / 0.42; const size_t k = (size_t) at % f.size(); const double in = at - std::floor (at);
            const double hz = f[k] * (glide ? 1 + 0.03 * std::sin (2 * kPi * 5.2 * t) + 0.1 * in : 1); phase += 2 * kPi * hz / fs;
            const double env = glide ? std::pow (std::sin (kPi * in), 0.6) : std::exp (-5 * in) * std::min (1.0, in * 200);
            double s = 0; for (int h = 1; h * hz < 0.4 * fs && h < 40; ++h) s += std::pow (h, -bright) * std::sin (h * phase + h * h);
            x[i] = (float) (0.1 * env * s);
        }
        return x;
    }

    void upmixing()
    {
        const double fs = 48000; const size_t n = (size_t) (4 * fs);
        const auto voice = player ({ 220, 247, 196, 262, 233 }, 4, 1.0, true, fs), guitar = player ({ 330, 392, 294, 440 }, 4, 1.2, false, fs), piano = player ({ 262, 349, 311, 523, 415 }, 4, 1.4, false, fs);
        const auto roomL = noiseOf (11, n, 0.01f), roomR = noiseOf (77, n, 0.01f); const std::vector<float> none (n);
        const auto L = mixOf ({ { &voice, 1 }, { &guitar, 1 }, { &roomL, 1 } }), R = mixOf ({ { &voice, 1 }, { &piano, 1 }, { &roomR, 1 } });
        auto dry = [] { Upmix::Settings s; s.surround = 0; return s; };

        // Nothing lost, nothing added.
        auto y = upmixed (L, R, Upmix::five, false, true, dry()); double e = std::max (errorDb (y[0], L), errorDb (y[1], R)); check (e < -110, "upmix: on two outputs all signals together are the input (dB)", e);
        for (int layout : { Upmix::five, Upmix::seven, Upmix::height }) for (float much : { 0.6f, 1.0f })
        {
            Upmix::Settings s; s.surround = much; s.dry = { true, true, true }; y = upmixed (L, R, layout, false, true, s); e = std::max (errorDb (y[0], L), errorDb (y[1], R));
            check (e < -110, "upmix: also with the surround, if it shares their loudspeakers (dB)", e);
        }
        y = upmixed (L, R, Upmix::seven, true, true, dry()); e = std::max (errorDb (y[0], L), errorDb (y[1], R)); check (e < -110, "upmix: also with a subwoofer that is not connected (dB)", e);
        for (int layout : { Upmix::three, Upmix::five, Upmix::seven, Upmix::height })
        {
            Upmix::Settings s; s.centre = layout == Upmix::seven ? 0.5f : 1.0f; s.surround = layout == Upmix::five ? 2.0f : 1.0f; y = upmixed (L, R, layout, false, false, s);
            const auto l = mixOf ({ { &y[0], 1.41421356f }, { &y[2], 1.0f } }), r = mixOf ({ { &y[1], 1.41421356f }, { &y[2], 1.0f } });
            e = std::max (errorDb (l, L), errorDb (r, R)); check (e < -110, "upmix: left, right and centre are always the input, 3 dB down (dB)", e);
        }
        for (double rate : { 44100.0, 96000.0, 192000.0 }) { y = upmixed (L, R, Upmix::five, false, true, dry(), rate); e = errorDb (y[0], L); check (e < -110, "upmix: the same at 44.1, 96 and 192 kHz (dB)", e); }
        const auto ref = upmixed (L, R, Upmix::seven, true, false, {});
        for (int block : { 1, 37, 1024 }) { y = upmixed (L, R, Upmix::seven, true, false, {}, fs, block); e = -300; for (size_t c = 0; c < y.size(); ++c) e = std::max (e, errorDb (y[c], ref[c])); check (e < -119, "upmix: the buffer size makes no difference (dB)", e); }

        // The centre.
        auto full = Upmix::Settings(); full.crossover = 0;
        y = upmixed (voice, voice, Upmix::five, false, false, full); e = db (std::sqrt ((power (y[0]) + power (y[1]) + power (y[4]) + power (y[5])) / power (y[2]))); check (e < -50, "upmix: mono plays from the centre alone (dB)", e);
        check (std::fabs (errorDb (y[2], none) - errorDb (voice, none)) < 0.1, "upmix: and as loud as before, 3 dB down", 0.5 * db (power (y[2]) / power (voice)));
        y = upmixed (guitar, none, Upmix::five, false, false, {}); e = db (std::sqrt ((power (y[1]) + power (y[2]) + power (y[4]) + power (y[5])) / power (y[0]))); check (e < -45, "upmix: only left stays left (dB)", e);
        y = upmixed (L, R, Upmix::five, false, false, {});
        e = std::max (shareDb (y[0], voice), shareDb (y[1], voice)); check (e < -18, "upmix: voice that stays in left and right of a mix (dB)", e);
        e = std::max (shareDb (y[2], guitar), shareDb (y[2], piano)); check (e < -13, "upmix: guitar and piano in the centre (dB)", e);
        e = std::max (shareDb (y[4], voice), shareDb (y[5], voice)); check (e < -30, "upmix: voice in the surround (dB)", e);
        y = upmixed (L, R, Upmix::four, false, false, {}); e = shareDb (y[0], voice); check (y.size() == 6 && power (y[2]) <= 0 && std::fabs (e + 3) < 0.7, "upmix: 4.0 leaves the centre in left and right (dB)", e);

        // Gains that flutter are heard as "watery": in steady noise they have to stand still.
        {
            const auto c = noiseOf (5, n, 0.05f), l = noiseOf (6, n, 0.05f), r = noiseOf (7, n, 0.05f); const auto sum = mixOf ({ { &c, 2 }, { &l, 1 }, { &r, 1 } });
            y = upmixed (mixOf ({ { &c, 1 }, { &l, 1 } }), mixOf ({ { &c, 1 }, { &r, 1 } }), Upmix::five, false, false, full);
            double xy = 0, xx = 0; for (size_t i = 48000; i < n; ++i) { xy += (double) y[2][i] * sum[i]; xx += (double) sum[i] * sum[i]; }
            auto still = sum; for (auto& v : still) v *= (float) (xy / xx);
            auto from = [] (const std::vector<float>& v) { return std::vector<float> (v.begin() + 48000, v.end()); }; e = errorDb (from (y[2]), from (still)); check (e < -18, "upmix: the gains do not flutter in steady noise (dB)", e);
        }

        // The ambience.
        double worst = 0;
        y = upmixed (roomL, roomR, Upmix::five, false, false, {}); double front = power (y[0], 9600) + power (y[1], 9600) + power (y[2], 9600), back = power (y[4], 9600) + power (y[5], 9600);
        check (std::fabs (0.5 * db (back / front)) < 1.5, "upmix: a diffuse room plays in front and in the surround alike (dB over front)", 0.5 * db (back / front));
        e = 0.5 * db (front / (0.5 * (power (roomL, 9600) + power (roomR, 9600)))); check (std::fabs (e) < 1.0, "upmix: and the front keeps all of it (dB)", e);
        auto minus = roomL; for (auto& v : minus) v = -v;
        y = upmixed (roomL, minus, Upmix::seven, false, false, {}); back = 0; for (size_t c = 4; c < 8; ++c) back += power (y[c], 9600); front = power (y[0], 9600) + power (y[1], 9600) + power (y[2], 9600);
        check (std::fabs (0.5 * db (back / front)) < 0.1, "upmix: opposite phase plays in the surround as loud as in front (dB)", 0.5 * db (back / front));
        double alike = 0; for (size_t a = 4; a < 8; ++a) for (size_t b = a + 1; b < 8; ++b) { double s = 0; for (size_t i = 9600; i < n; ++i) s += (double) y[a][i] * y[b][i]; alike = std::max (alike, std::abs (s) / std::sqrt (power (y[a], 9600) * power (y[b], 9600))); }
        check (alike < 0.35, "upmix: four surround channels from one signal: worst correlation", alike);

        // What is left of a room beside a voice is in opposite phase. Not so in the surround, and it has no colour.
        y = upmixed (mixOf ({ { &voice, 1 }, { &roomL, 1 } }), mixOf ({ { &voice, 1 }, { &roomR, 1 } }), Upmix::seven, false, false, {});
        auto together = [&] (size_t a, size_t b) { double s = 0; for (size_t i = 9600; i < n; ++i) s += (double) y[a][i] * y[b][i]; return s / std::sqrt (power (y[a], 9600) * power (y[b], 9600)); };
        e = std::max ({ std::abs (together (4, 5)), std::abs (together (6, 7)), std::abs (together (4, 6)) }); check (e < 0.12, "upmix: the surround is not out of phase", e);
        y = upmixed (roomL, minus, Upmix::seven, false, false, {});
        double rough = 0; for (size_t c : { 4u, 6u }) for (double f = 400; f < 12000; f *= 1.26) { const double v = 0.5 * db (band (y[c], f) / band (roomL, f)) + 3.01 + 3.01; rough = std::max (rough, std::abs (v)); }
        check (rough < 0.7, "upmix: the surround has no colour of its own (dB)", rough);

        // 5+2: the top is a copy of left and right, 12 dB below them, duller, 8 ms later, and without bass.
        y = upmixed (roomL, roomR, Upmix::height, false, false, {}); worst = 0;
        for (double f : { 400.0, 1000.0, 3000.0, 5000.0, 10000.0 }) { const double v = 0.5 * db (band (y[6], f) / band (roomL, f)) + 3.01 + 12.04 + 10 * std::log10 (1 + f * f / 25e6); if (std::fabs (v) > std::fabs (worst)) worst = v; }
        check (std::fabs (worst) < 0.4, "upmix: the top is a quiet and duller copy (dB)", worst); e = 0.5 * db (band (y[6], 60) / band (roomL, 60)); check (e < -40, "upmix: and has no bass (dB)", e);
        std::vector<float> click (n); click[96000] = 0.5f; y = upmixed (click, click, Upmix::height, false, false, {});
        { const size_t at = (size_t) (std::max_element (y[6].begin(), y[6].end(), [] (float a, float b) { return std::fabs (a) < std::fabs (b); }) - y[6].begin()); check (std::labs ((long) at - 96000 - 384) <= 3, "upmix: and 8 ms later (ms)", ((double) at - 96000) / 48); }
        // What shares a loudspeaker with the front adds nothing there, but its meter shows it.
        {
            auto u = std::make_unique<Upmix>(); Upmix::Settings s; s.dry = { true, true, true }; u->set (s); u->prepare (fs); u->start (Upmix::seven, false); Channels d (8, std::vector<float> (256)); float* o[8]; for (size_t i = 0; i < 8; ++i) o[i] = d[i].data();
            double most = 0, seen = 0; for (size_t p = 0; p + 256 <= n; p += 256) { const float* i[2] = { roomL.data() + p, roomR.data() + p }; u->process (i, 2, o, 8, 256); most = std::max (most, peakOf (d[4], 0, 256)); seen = std::max (seen, (double) u->getAlone (4)); }
            check (most <= 0 && seen > 0.003 && u->getAlone (0) <= 0, "upmix: a surround on a loudspeaker of the front is silent, its meter is not", seen);
        }

        // Subwoofer: with the loudspeaker it is split from it adds up evenly.
        worst = 0;
        for (double f : { 30.0, 50.0, 70.0, 80.0, 95.0, 130.0, 250.0 })
        {
            std::vector<float> x (n); for (size_t i = 0; i < n; ++i) x[i] = (float) sine (f, 0.2) ((double) i / fs);
            y = upmixed (x, none, Upmix::five, true, false, {}); std::vector<float> all (n); for (auto& c : y) for (size_t i = 0; i < n; ++i) all[i] += c[i];
            const double v = db (level (all, 96000, 48000, f, fs) / (0.2 * 0.70710678)); if (std::fabs (v) > std::fabs (worst)) worst = v;
        }
        check (std::fabs (worst) < 0.15, "upmix: subwoofer and loudspeaker add up evenly (dB)", worst);
        y = ref; check (0.5 * db (power (clicks (y[3], fs)) / power (y[3])) < -60, "upmix: no treble in the subwoofer (dB)", 0.5 * db (power (clicks (y[3], fs)) / power (y[3])));

        // Switches, sliders, loudspeaker setup.
        std::vector<float> tone (n); for (size_t i = 0; i < n; ++i) tone[i] = (float) sine (100, 0.4) ((double) i / fs + 0.0025);
        y = upmixed (tone, tone, Upmix::five, false, false, {}, fs, 256, [] (Upmix& u, size_t at) { if (at / 256 == 300) { Upmix::Settings s; s.centre = 0; s.surround = 0; u.set (s); } });
        e = -300; for (auto& c : y) e = std::max (e, db (peakOf (clicks (c, fs), 48000, 144000))); check (e < -60, "click: upmix settings", e);
        std::vector<float> high (n), low (n); for (size_t i = 0; i < n; ++i) { high[i] = (float) sine (300, 0.3) ((double) i / fs); low[i] = -high[i]; }
        y = upmixed (high, low, Upmix::seven, false, false, {}, fs, 256, [] (Upmix& u, size_t at) { if (at / 256 == 300) { Upmix::Settings s; s.dry = { true, false, false }; u.set (s); } if (at / 256 == 500) { Upmix::Settings s; s.joined = { true, false }; u.set (s); } });
        e = -300; for (auto& c : y) e = std::max (e, db (peakOf (clicks (c, fs), 48000, 160000))); check (e < -55, "click: wires that bring the surround to the front", e);
        {
            auto u = std::make_unique<Upmix>(); u->prepare (fs); u->start (Upmix::five, false); std::vector<float> c;
            for (int k = 0; k < 200; ++k) { Channels d (6, std::vector<float> (256)); float* o[6]; for (size_t i = 0; i < 6; ++i) o[i] = d[i].data(); const float* i[2] = { tone.data() + k * 256, tone.data() + k * 256 }; if (k == 100) u->skip(); u->process (i, 2, o, 6, 256); c.insert (c.end(), d[2].begin(), d[2].end()); }
            e = db (peakOf (clicks (c, fs), 0, 24000)); check (e < -55, "click: upmix begins", e);
        }
        y = upmixed (L, R, Upmix::five, false, true, {}, fs, 256, {}, {}, 2); check (errorDb (y[0], y[1]) < -119 && shareDb (y[0], voice) > -1.5, "upmix: solo of the centre, on two outputs", shareDb (y[0], voice));
        y = upmixed (L, R, Upmix::five, true, true, {}, fs, 256, {}, {}, 3); const auto bass = upmixed (L, R, Upmix::five, true, false, {});
        check (errorDb (y[0], y[1]) < -119 && std::fabs (0.5 * db (power (y[0]) / power (bass[3]))) < 0.1, "upmix: solo of a signal that is not connected is heard on both", 0.5 * db (power (y[0]) / power (bass[3])));
        y = upmixed (none, none, Upmix::five, false, false, {}, fs, 256, {}, { piano, none, none, guitar }); e = std::max (std::fabs (shareDb (y[2], piano) + 3.01), std::fabs (shareDb (y[5], guitar) + 3.01)); check (e < 0.01, "upmix: further channels of the routing play along, in time", e);

        // As loud as stereo: with the powers of these very sounds, whatever the sliders say. Half a second to settle.
        {
            const size_t from = 24000; const auto mixL = mixOf ({ { &L, 1 }, { &roomL, 1 } }), mixR = mixOf ({ { &R, 1 }, { &roomR, 1 } }); double most = 0, before = 0;
            for (int layout : { Upmix::three, Upmix::four, Upmix::five, Upmix::seven, Upmix::height }) for (float centre : { 1.0f, 0.5f }) for (float room : { 0.0f, 1.0f, 2.0f })
            {
                if (layout != Upmix::five && (centre < 1 || std::fabs (room - 1) > 0.1f)) continue;
                Upmix::Settings s; s.centre = centre; s.surround = room; before = std::min (before, louder (upmixed (mixL, mixR, layout, false, false, s), mixL, mixR, from));
                s.even = true; const double v = louder (upmixed (mixL, mixR, layout, false, false, s), mixL, mixR, from); if (std::fabs (v) > std::fabs (most)) most = v;
            }
            check (std::fabs (most) < 0.3, "even: every layout and slider as loud as stereo (dB)", most); check (before < -4, "even: without it, up to (dB)", before);
            auto s = full; s.even = true; y = upmixed (voice, voice, Upmix::five, false, false, s); e = louder (y, voice, voice, from); check (std::fabs (e) < 0.1, "even: a voice alone in the centre (dB)", e);
            // Two outputs play the original anyway, as wired by the server: nothing to make up for. Above 100 % there is more room sound.
            s = {}; s.even = true; s.dry = { true, true, true }; s.centreInFront = true; s.lift = 1.41421356f; y = upmixed (L, R, Upmix::seven, false, true, s); e = std::max (errorDb (y[0], L), errorDb (y[1], R)); check (e < -90, "even: two outputs stay the original (dB)", e);
            s.surround = 2; y = upmixed (roomL, roomR, Upmix::seven, false, true, s); e = louder (y, roomL, roomR, from); s.even = false; const double off = louder (upmixed (roomL, roomR, Upmix::seven, false, true, s), roomL, roomR, from); check (std::fabs (e) < 0.3 && off > 1, "even: on two outputs also with more room sound (dB)", e);
            // The gain knows what a slider does before it is heard: no dip while it settles.
            s = full; s.even = true; const size_t turned = 400 * 256; y = upmixed (voice, voice, Upmix::five, false, false, s, fs, 256, [&s] (Upmix& u, size_t at) { if (at == turned) { auto t = s; t.centre = 0.5f; u.set (t); } });
            e = louder (y, voice, voice, turned + 2400, turned + 26400); check (std::fabs (e) < 0.15, "even: at once after a slider was moved (dB)", e);
            y = upmixed (tone, tone, Upmix::five, false, false, {}, fs, 256, [] (Upmix& u, size_t at) { Upmix::Settings t; if (at == 300 * 256) { t.even = true; u.set (t); } if (at == 450 * 256) { t.even = true; t.centre = 0.3f; u.set (t); } });
            e = -300; for (auto& c : y) e = std::max (e, db (peakOf (clicks (c, fs), 48000, 144000))); check (e < -58, "click: even on, then a slider", e);
            // Not from the level of the music: half as loud comes out half as loud. And silence changes nothing.
            auto steps = L, other = R; for (size_t i = n / 2; i < n; ++i) { steps[i] *= 0.1f; other[i] *= 0.1f; } s = {}; s.even = true; y = upmixed (steps, other, Upmix::five, false, false, s); e = louder (y, steps, other, n / 2 + 4800); check (std::fabs (e) < 0.5, "even: leaves loud and quiet as they are (dB)", e);
            auto odd = L; odd[50000] = 1e9f; y = upmixed (odd, R, Upmix::five, false, false, s); e = louder (y, L, R, 100000); check (std::fabs (e) < 0.3, "even: recovers from an absurd sample (dB)", e);
        }

        // What it costs, and that nothing odd in the input stays.
        for (double rate : { 48000.0, 192000.0 })
        {
            auto u = std::make_unique<Upmix>(); u->prepare (rate); u->start (Upmix::seven, true); Channels d (8, std::vector<float> (64)); float* o[8]; for (size_t i = 0; i < 8; ++i) o[i] = d[i].data();
            double slowest = 0, all = 0; int blocks = 0;
            for (size_t p = 0; p + 64 <= n; p += 64, ++blocks) { const float* i[2] = { L.data() + p, R.data() + p }; const auto t0 = std::chrono::steady_clock::now(); u->process (i, 2, o, 8, 64); const double t = std::chrono::duration<double> (std::chrono::steady_clock::now() - t0).count(); all += t; slowest = std::max (slowest, t); }
            std::printf ("info  upmix load, 7.1 at %3.0f kHz (%% of one core), slowest block (ms) %6.2f %6.3f\n", rate / 1000, 100 * all / (blocks * 64 / rate), 1000 * slowest);
        }
        auto bad = L; bad[50000] = 1e9f; y = upmixed (bad, R, Upmix::five, false, false, {}); e = 0; for (auto& c : y) e = std::max (e, peakOf (c, 150000, n)); check (e < 2 && e > 0.01, "upmix: recovers from an absurd sample", e);
    }

    //---- sources with a format -------------------------------------------------
    // A second opinion on loudness: the K-weighting of ITU-R BS.1770 with the numbers that are printed there, for 48 kHz.
    std::vector<float> weighted (const std::vector<float>& x)
    {
        std::vector<float> y (x.size()); double a1 = 0, a2 = 0, b1 = 0, b2 = 0, c1 = 0, c2 = 0;
        for (size_t i = 0; i < x.size(); ++i)
        {
            const double in = x[i], u = 1.53512485958697 * in - 2.69169618940638 * a1 + 1.19839281085285 * a2 + 1.69065929318241 * b1 - 0.73248077421585 * b2;
            const double v = u - 2 * b1 + b2 + 1.99004745483398 * c1 - 0.99007225036621 * c2;
            a2 = a1; a1 = in; b2 = b1; b1 = u; c2 = c1; c1 = v; y[i] = (float) v;
        }
        return y;
    }
    // LKFS of a programme without gating; `roles` says how much each channel counts.
    double lkfs (const Channels& x, const std::vector<int>& roles, size_t from = 0)
    {
        double sum = 0;
        for (size_t c = 0; c < x.size(); ++c) if (roles[c] >= 0) sum += (double) formats::weight (roles[c]) * power (weighted (x[c]), from) / (double) (x[c].size() - from);
        return -0.691 + db (sum) ;
    }

    // A programme for a format: something in every channel, some of it in several.
    Channels programme (const formats::Channels& roles, size_t n)
    {
        const auto common = noiseOf (5, n, 0.12f), room = noiseOf (17, n, 0.05f); Channels c;
        for (size_t i = 0; i < roles.size(); ++i)
        {
            const auto own = noiseOf (100 + 31 * (unsigned) i, n, 0.03f + 0.011f * (float) (i % 5));
            const int r = roles[i]; std::vector<float> x (n);
            if (r >= 0) for (size_t k = 0; k < n; ++k)
                x[k] = own[k] + (r == Upmix::left || r == Upmix::right || r == Upmix::centre ? common[k] : r == Upmix::sub ? 0.0f : room[k] * (i % 2 ? 1.0f : 0.6f));
            c.push_back (x);
        }
        return c;
    }
    // Source, router and patch, wired as the server does it for one output for each loudspeaker, or for left and right only.
    struct Mixed { Channels out; std::vector<int> roles; float db = 0; };
    Mixed mixed (const Channels& in, const formats::Channels& roles, const Upmix::Shape& shape, bool even, int block = 256, double fs = 48000,
                 const std::function<void (Router::Config&, size_t)>& each = {}, bool spread = false)
    {
        const auto mix = formats::mix (formats::rolesOf (roles), formats::rolesOf (shape), spread);
        SourceMix::Config c; c.on = true; c.even = even;
        for (size_t i = 0; i < 16; ++i)
        {
            if (roles[i] < 0) continue;
            c.weight[i] = formats::weight (roles[i]);
            for (int o = 0; o < shape.count; ++o)
                if (shape.role[(size_t) o] >= 0) { c.gain[i][(size_t) o] = mix[(size_t) roles[i]][(size_t) shape.role[(size_t) o]]; if (roles[i] != Upmix::sub) c.heard[i][(size_t) o] = c.gain[i][(size_t) o]; }
        }
        for (int o = 0; o < shape.count; ++o) c.counts[(size_t) o] = shape.role[(size_t) o] >= 0 ? formats::weight (shape.role[(size_t) o]) : 0.0f;
        auto m = std::make_unique<SourceMix>(); m->set (c); m->prepare (fs); m->start ({});
        Router r; Router::Config now; r.setConfig (now); r.prepare (fs);
        Mixed y; y.out.assign ((size_t) shape.count, std::vector<float> (in[0].size())); y.roles.assign (shape.role.begin(), shape.role.begin() + shape.count);
        for (size_t at = 0; at < in[0].size(); at += (size_t) block)
        {
            const int n = (int) std::min ((size_t) block, in[0].size() - at);
            if (each) { each (now, at); r.setConfig (now); }
            const float* i[16]; float* o[16] = {};
            for (size_t k = 0; k < 16; ++k) i[k] = in[k].data() + at;
            for (size_t k = 0; k < y.out.size(); ++k) o[k] = y.out[k].data() + at;
            m->isOn(); m->listen (i, 16, n);
            r.process (i, 16, o, shape.count, n, true, &m->gains(), m->level (r.pullInputs(), 1.0f));
        }
        y.db = m->getDb();
        return y;
    }

    void sourceFormats()
    {
        using namespace formats;
        auto of = [] (const char* f, int order) { std::string s; for (int r : channels (find (f), order)) if (r >= 0) s += std::string (s.empty() ? "" : " ") + names[r]; return s; };
        auto is = [&] (const char* f, int order, const char* want) { const auto have = of (f, order); if (have != want) std::printf ("      %s: %s\n", f, have.c_str()); return have == want; };
        check (is ("5.1", smpte, "L R C Sub Ls Rs") && is ("5.1", film, "L C R Ls Rs Sub") && is ("5.1", dts, "L R Ls Rs C Sub") && orders (find ("5.1")).size() == 3, "formats: 5.1 in its orders", 0);
        check (is ("7.1", smpte, "L R C Sub Ls Rs Lb Rb") && is ("7.1", wav, "L R C Sub Lb Rb Ls Rs") && is ("7.1.2", film, "L C R Ls Rs Lb Rb Sub Tl Tr"), "formats: 7.1 and 7.1.2 in theirs", 0);
        check (is ("5.1.4", smpte, "L R C Sub Ls Rs Tl Tr Tbl Tbr") && is ("7.1.4", smpte, "L R C Sub Ls Rs Lb Rb Tl Tr Tbl Tbr") && is ("9.1.6", smpte, "L R C Sub Ls Rs Lb Rb Lw Rw Tl Tr Tml Tmr Tbl Tbr"), "formats: with a top", 0);
        check (is ("Auro 13.1", wav, "L R C Sub Lb Rb Ls Rs Tc Tl Tfc Tr Tbl Tbr") && is ("6.1", wav, "L R C Sub Cs Ls Rs") && find ("4.2") < 0 && orderOf (find ("5.1"), channels (find ("5.1"), film)) == film, "formats: Auro-3D as in its files", 0);
        for (auto [f, l] : { std::pair { "5.1", Upmix::five }, { "7.1", Upmix::seven }, { "5.1.2", Upmix::height }, { "5.1.4", Upmix::fiveFour }, { "7.1.2", Upmix::sevenTwo }, { "7.1.4", Upmix::sevenFour }, { "9.1.4", Upmix::nineFour }, { "9.1.6", Upmix::nineSix } })
            check (channels (find (f), smpte) == Upmix::shape (l, true).role, "formats: the signals have the usual order", Upmix::shape (l, true).count);

        // The equations of BS.775, and the same for the top.
        const Roles stereo = bit (Upmix::left) | bit (Upmix::right); constexpr float h = 0.70710678f;
        auto near = [] (float a, float b) { return std::fabs (a - b) < 1e-5f; };
        auto m = mix (rolesOf (channels (find ("5.1.4"), smpte)), stereo, false); bool ok = true;
        for (int r : { Upmix::centre, Upmix::sideL, Upmix::topL, Upmix::topBackL }) ok = ok && near (m[(size_t) r][Upmix::left], h) && near (m[(size_t) r][Upmix::right], r == Upmix::centre ? h : 0.0f);
        check (ok && near (m[Upmix::left][Upmix::left], 1) && near (m[Upmix::sub][Upmix::left], 0), "mix: 5.1.4 to stereo, everything at -3 dB, no LFE", m[Upmix::sideL][Upmix::left]);
        m = mix (rolesOf (channels (find ("5.1.4"), smpte)), rolesOf (Upmix::shape (Upmix::five, true)), false);
        check (near (m[Upmix::topL][Upmix::left], h) && near (m[Upmix::topBackL][Upmix::sideL], h) && near (m[Upmix::sideL][Upmix::sideL], 1) && near (m[Upmix::sub][Upmix::sub], 1), "mix: 5.1.4 to 5.1, front top to the front, back top to the surround", m[Upmix::topBackL][Upmix::sideL]);
        m = mix (rolesOf (channels (find ("LCRS"), smpte)), stereo, false); check (near (m[backC][Upmix::left], 0.5f) && near (m[backC][Upmix::right], 0.5f), "mix: one surround channel to stereo", m[backC][Upmix::left]);
        m = mix (rolesOf (channels (find ("5.1"), smpte)), rolesOf (Upmix::shape (Upmix::sevenFour, true)), true);
        check (near (m[Upmix::sideL][Upmix::sideL], h) && near (m[Upmix::sideL][Upmix::backL], h) && near (m[Upmix::sideR][Upmix::backL], 0), "mix: with the upmix, the surround of 5.1 also plays from the back", m[Upmix::sideL][Upmix::backL]);

        // Every format to every set of loudspeakers: nothing gets lost, nothing goes to a loudspeaker that is not there, both sides are alike.
        double least = 9, most = 0; bool stray = false, uneven = false; int pairs = 0;
        auto other = [] (int r) { return r <= Upmix::right ? 1 - r : r >= Upmix::sideL && r < Upmix::numRoles ? r ^ 1 : r; };
        static_assert (Upmix::sideL % 2 == 0);
        for (int f = 0; f < count(); ++f) for (int l = 0; l < Upmix::numLayouts; ++l) for (bool sub : { false, true }) for (bool spread : { false, true })
        {
            const auto source = rolesOf (channels (f, smpte)), to = rolesOf (Upmix::shape (l, sub)); const auto x = mix (source, to, spread); ++pairs;
            for (int r = 0; r < numRoles; ++r)
            {
                double p = 0;
                for (int t = 0; t < Upmix::numRoles; ++t)
                {
                    const float g = x[(size_t) r][(size_t) t]; p += g * g;
                    stray = stray || (std::fabs (g) > 0 && ((to & bit (t)) == 0 || (source & bit (r)) == 0));
                    uneven = uneven || ! near (g, x[(size_t) other (r)][(size_t) other (t)]);
                }
                if ((source & bit (r)) != 0 && r != Upmix::sub) { least = std::min (least, p); most = std::max (most, p); }
            }
        }
        char n[90]; std::snprintf (n, sizeof n, "mix: %d pairs of format and loudspeakers, least power of a channel", pairs);
        check (! stray && ! uneven && least > 0.249, n, least); check (most < 1.0001, "mix: and the most", most);
    }

    void sourceLoudness()
    {
        using namespace formats;
        const size_t n = 48000 * 2, from = 48000 / 2; double worst = 0, without = 0; const char* where = "";
        auto rolesIn = [] (const formats::Channels& c) { return std::vector<int> (c.begin(), c.end()); };
        struct Case { const char* format; int layout; bool sub; };
        for (auto c : { Case { "5.1.4", Upmix::two, false }, { "5.1.4", Upmix::five, true }, { "5.1.4", Upmix::height, true }, { "5.1.4", Upmix::fiveFour, true }, { "5.1", Upmix::two, true }, { "7.1.4", Upmix::two, false }, { "7.1.4", Upmix::fiveFour, false },
                        { "9.1.6", Upmix::two, false }, { "9.1.6", Upmix::seven, true }, { "Auro 13.1", Upmix::two, false }, { "4.0", Upmix::three, false }, { "LCRS", Upmix::two, false }, { "2.0", Upmix::two, false } })
        {
            const auto roles = channels (find (c.format), smpte); const auto x = programme (roles, n); const double want = lkfs (x, rolesIn (roles), from);
            const auto shape = Upmix::shape (c.layout, c.sub); const auto on = mixed (x, roles, shape, true), off = mixed (x, roles, shape, false);
            const double e = lkfs (on.out, on.roles, from) - want, plain = lkfs (off.out, off.roles, from) - want;
            if (std::fabs (e) > std::fabs (worst)) { worst = e; where = c.format; } without = std::fabs (plain) > std::fabs (without) ? plain : without;
        }
        check (std::fabs (worst) < 0.1, "loudness: every mix as loud as its source, BS.1770 (LU)", worst); if (std::fabs (worst) >= 0.1) std::printf ("      %s\n", where);
        std::printf ("info  loudness: without that, up to (LU)                               %9.2f\n", without);

        // On loudspeakers of its own nothing is touched, not even in the last bit.
        const auto roles = channels (find ("5.1.4"), smpte), other = channels (find ("5.1.4"), film); const auto x = programme (roles, n), z = programme (other, n);
        auto y = mixed (x, roles, Upmix::shape (Upmix::fiveFour, true), true); double e = 0; for (size_t c = 0; c < 10; ++c) for (size_t i = from; i < n; ++i) e = std::max (e, (double) std::fabs (y.out[c][i] - x[c][i]));
        check (e < 1e-12, "loudness: 5.1.4 on 5.1.4 stays the same to the last bit", e);
        y = mixed (z, other, Upmix::shape (Upmix::fiveFour, true), true); e = 0; for (size_t c = 0; c < 10; ++c) for (size_t k = 0; k < 10; ++k) if (other[k] == y.roles[c]) for (size_t i = from; i < n; ++i) e = std::max (e, (double) std::fabs (y.out[c][i] - z[k][i]));
        check (e < 1e-12, "loudness: also in another order of channels", e);

        // Not from the block size or the rate; at once after a fader; never from the level.
        const auto two = Upmix::shape (Upmix::two, false); const auto ref = mixed (x, roles, two, true); e = 0;
        for (int block : { 16, 480, 2048 }) e = std::max (e, std::fabs ((double) mixed (x, roles, two, true, block).db - ref.db)); check (e < 0.05, "loudness: the same gain with other block sizes (dB)", e);
        // the noise is wider at a higher rate, so only the order of the difference
        e = std::fabs ((double) mixed (x, roles, two, true, 512, 96000).db - ref.db); check (e < 0.3, "loudness: at 96 kHz (dB)", e);
        auto down = x; for (size_t i = 0; i < n; ++i) { down[4][i] *= i < n / 2 ? 1 : 0.0316f; down[5][i] *= i < n / 2 ? 1 : 0.0316f; }
        y = mixed (x, roles, two, true, 256, 48000, [] (Router::Config& c, size_t at) { c.inGain[4] = c.inGain[5] = at < n / 2 ? 1 : 0.0316f; });
        e = lkfs (y.out, y.roles, n / 2 + 2400) - lkfs (down, rolesIn (roles), n / 2 + 2400); check (std::fabs (e) < 0.15, "loudness: right at once after a fader (LU)", e);
        auto step = x; for (auto& c : step) for (size_t i = n / 2; i < n; ++i) c[i] *= 0.1f; y = mixed (step, roles, two, true);
        e = lkfs (y.out, y.roles, n / 2) - lkfs (step, rolesIn (roles), n / 2); check (std::fabs (e) < 0.1, "loudness: quiet stays quiet (LU)", e);
        std::vector<float> tone (n); for (size_t i = 0; i < n; ++i) tone[i] = 0.2f * (float) std::sin (2 * M_PI * 440 * (double) i / 48000); Channels all; for (int r : roles) all.push_back (r >= 0 ? tone : std::vector<float> (n));
        y = mixed (all, roles, two, true, 256, 48000, [] (Router::Config& c, size_t at) { c.inGain[2] = at < 60000 ? 1 : 0.3f; c.inPhase[3] = at > 70000; });
        e = std::max (db (peakOf (clicks (y.out[0], 48000), 24000, n)), db (peakOf (clicks (y.out[1], 48000), 24000, n))); check (e < -58, "click: a fader of a source with even loudness", e);
        // The first sound: the gain starts as a sensible one, not as whatever the first block looks like.
        y = mixed (all, roles, two, true); e = 20 * std::log10 (level (y.out[0], 24000, 4800, 440, 48000)); double first = 20 * std::log10 (level (y.out[0], 2400, 4800, 440, 48000)); std::printf ("info  loudness: the same tone everywhere, first against later (dB)      %9.2f\n", first - e);
        // An LFE has no say in it, neither does something that is no number.
        auto bass = x; for (size_t i = 0; i < n; ++i) bass[3][i] = 0.9f * (float) std::sin (2 * M_PI * 70 * (double) i / 48000); e = std::fabs (mixed (bass, roles, two, true).db - ref.db); check (e < 1e-6, "loudness: the LFE does not count (dB)", e);
        auto bad = x; bad[1][20000] = std::numeric_limits<float>::quiet_NaN(); bad[4][30000] = 1e30f; y = mixed (bad, roles, two, true); e = std::fabs (y.db - ref.db); check (e < 0.3, "loudness: recovers from no number (dB)", e);

        // Wires that lead nowhere by accident, and wires again: the router glides between both.
        Router r; Router::Config c; r.setConfig (c); r.prepare (48000); Router::Gains g {}; for (size_t i = 0; i < 16; ++i) g[i][i % 2] = 0.3f;
        Channels o (4, std::vector<float> (n)); for (size_t at = 0; at + 256 <= n; at += 256) { const float* i[16]; for (size_t k = 0; k < 16; ++k) i[k] = all[k].data() + at; float* q[4] = { o[0].data() + at, o[1].data() + at, o[2].data() + at, o[3].data() + at }; r.process (i, 16, q, 4, 256, true, (at / 25600) % 2 ? &g : nullptr); }
        e = std::max (db (peakOf (clicks (o[0], 48000), 4800, n)), db (peakOf (clicks (o[1], 48000), 4800, n))); check (e < -58, "click: a format on and off", e);

        for (double rate : { 48000.0, 192000.0 })
        {
            const auto full = channels (find ("9.1.6"), smpte); const auto p = programme (full, 48000); const auto t0 = std::chrono::steady_clock::now(); mixed (p, full, two, true, 256, rate);
            std::printf ("info  source mix load, 9.1.6 to stereo at %3.0f kHz (%% of one core)      %9.3f\n", rate / 1000, 100 * std::chrono::duration<double> (std::chrono::steady_clock::now() - t0).count() / (48000 / rate));
        }
    }

    // From a source that has more than two channels: what is there plays as it is, the rest is made.
    void upmixOfFormats()
    {
        using namespace formats;
        const size_t n = 96000; const auto roles = channels (find ("5.1"), smpte); const auto x = programme (roles, n);
        Upmix::Settings s; s.given = rolesOf (roles); s.crossover = 0; const Channels more { x[2], x[3], x[4], x[5] };
        auto y = upmixed (x[0], x[1], Upmix::fiveFour, true, false, s); check (y.size() == 10, "from 5.1: 5.1.4 has ten signals", (double) y.size());
        auto run = [&] (int layout, const Upmix::Settings& how) { return upmixed (x[0], x[1], layout, false, false, how, 48000, 256, {}, more); };
        y = run (Upmix::fiveFour, s); double e = -300; for (size_t c : { 0u, 1u, 2u, 4u, 5u }) { auto want = x[c]; for (auto& v : want) v *= 0.70710678f; e = std::max (e, errorDb (y[c], want)); }
        check (e < -100, "from 5.1: these channels stay as they are (dB)", e);
        auto of = [&] (size_t c, size_t to) { return 0.5 * db (power (y[c], 9600) / power (y[to], 9600)); };
        check (of (6, 0) < -10 && of (6, 0) > -18 && of (8, 0) < -8 && of (8, 0) > -18, "from 5.1: the top is there, and quiet (dB)", of (6, 0)); check (of (8, 6) > 0, "from 5.1: the back of it has some of the surround (dB)", of (8, 6));
        // When something can be heard at the top: after the loudspeakers below, the back after the front.
        std::vector<float> click (n), none (n); click[48000] = 0.5f; y = upmixed (click, click, Upmix::nineSix, false, false, s); auto first = [&y] (size_t c) { const float top = [&] { float p = 0; for (float v : y[c]) p = std::max (p, std::fabs (v)); return p; }(); for (size_t i = 0; i < y[c].size(); ++i) if (std::fabs (y[c][i]) > 0.5f * top) return ((double) i - 48000) / 48; return -1.0; };
        check (std::fabs (first (8) - 4) < 0.3 && std::fabs (first (10) - 8) < 0.5 && std::fabs (first (12) - 10.5) < 0.5 && std::fabs (first (14) - 13) < 0.5, "from 5.1: 9.1.6, wide 4 ms, top 8, 10.5 and 13 ms later", first (14));
        // Stereo to all of them, as loud as it was.
        double worst = 0; const auto mixL = programme (roles, n)[0], mixR = programme (roles, n)[1];
        for (int layout : { Upmix::fiveFour, Upmix::sevenTwo, Upmix::sevenFour, Upmix::nineFour, Upmix::nineSix }) { Upmix::Settings t; t.even = true; const double v = louder (upmixed (mixL, mixR, layout, false, false, t), mixL, mixR, 24000); if (std::fabs (v) > std::fabs (worst)) worst = v; }
        check (std::fabs (worst) < 0.3, "even: also with 5.1.4 to 9.1.6 (dB)", worst);
        // Nothing for a pair that is there; a sudden format does not click.
        std::vector<float> tone (n); for (size_t i = 0; i < n; ++i) tone[i] = 0.3f * (float) std::sin (2 * M_PI * 440 * (double) i / 48000);
        y = upmixed (tone, tone, Upmix::nineSix, false, false, {}, 48000, 256, [] (Upmix& u, size_t at) { if (at / 256 == 180) { Upmix::Settings t; t.given = 0xffff; u.set (t); } });
        e = -300; for (auto& c : y) e = std::max (e, db (peakOf (clicks (c, 48000), 24000, 90000))); check (e < -58, "click: the source has all channels now", e);
        double rest = 0; for (size_t c = 2; c < y.size(); ++c) rest += power (y[c], 80000); check (rest < 1e-9, "from 9.1.6: nothing is made", rest); auto want = tone; for (auto& v : want) v *= 0.70710678f; y[0].erase (y[0].begin(), y[0].begin() + 80000); want.erase (want.begin(), want.begin() + 80000); check (errorDb (y[0], want) < -90, "from 9.1.6: left is left (dB)", errorDb (y[0], want));
        {
            auto u = std::make_unique<Upmix>(); u->prepare (48000); u->start (Upmix::nineSix, true); Channels d (16, std::vector<float> (64)); float* o[16]; for (size_t i = 0; i < 16; ++i) o[i] = d[i].data(); double all = 0; int blocks = 0;
            for (size_t p = 0; p + 64 <= n; p += 64, ++blocks) { const float* i[6]; for (size_t k = 0; k < 6; ++k) i[k] = x[k].data() + p; const auto t0 = std::chrono::steady_clock::now(); u->process (i, 6, o, 16, 64); all += std::chrono::duration<double> (std::chrono::steady_clock::now() - t0).count(); }
            std::printf ("info  upmix load, 9.1.6 at 48 kHz (%% of one core)                      %9.2f\n", 100 * all / (blocks * 64 / 48000.0));
        }
    }

    // The signals of the upmix on the way to the outputs.
    void signalPatch()
    {
        const size_t n = 48000; const std::vector<float> none (n);
        Channels in; for (unsigned c = 0; c < 6; ++c) in.push_back (noiseOf (100 + 7 * c, n, 0.1f));
        auto y = patched (in, { 1, 2, 4, 8, 16, 32 }, 8); double e = -300; for (size_t c = 0; c < 6; ++c) e = std::max (e, errorDb (y[c], in[c]));
        check (e < -119 && power (y[6]) + power (y[7]) <= 0, "signals: each on its own output, unchanged (dB)", e);
        y = patched (in, { 8, 0, 1 }, 4); check (errorDb (y[3], in[0]) < -119 && errorDb (y[0], in[2]) < -119 && power (y[1]) + power (y[2]) <= 0, "signals: any one on any output, or nowhere", errorDb (y[3], in[0]));
        y = patched ({ in[0], none, none }, { 7 }, 3); check (std::fabs (0.5 * db ((power (y[0]) + power (y[1]) + power (y[2])) / power (in[0]))) < 0.01, "signals: on three outputs as loud as on one (dB)", 0.5 * db ((power (y[0]) + power (y[1]) + power (y[2])) / power (in[0])));
        y = patched ({ in[0], in[1], in[2] }, { 1, 1, 1 }, 2); e = errorDb (y[0], mixOf ({ { &in[0], 1 }, { &in[1], 1 }, { &in[2], 1 } })); check (e < -119, "signals: three on one output add up (dB)", e);
        y = patched (in, { 1, 2, 4 }, 3, { 0.5f, -1, 0, 1, 1, 1, 1, 1 }); check (errorDb (y[0], mixOf ({ { &in[0], 0.5f } })) < -119 && errorDb (y[1], mixOf ({ { &in[1], -1 } })) < -119 && power (y[2]) <= 0, "signals: level, phase and off", 0);
        check (SignalPatch::wire ({ 1, 2, 4 }, {}, 2, -1).centre == 2 && SignalPatch::wire ({ 1, 2, 3 }, {}, 2, -1).centre == -1 && SignalPatch::wire ({ 1, 2, 4, 4 }, {}, 2, -1).centre == 2, "signals: where the centre plays", 2);

        y = patched (in, { 1, 2, 4, 8, 16, 32 }, 8, { 1, 1, 1, 1, 1, 1, 1, 1 }, 4); double rest = 0; for (size_t c = 0; c < 8; ++c) if (c != 4) rest += power (y[c]); check (rest <= 0 && errorDb (y[4], in[4]) < -119, "signals: solo plays one alone", rest);

        // Several subwoofers on a big interface: each with its own level, sign and delay.
        {
            SignalPatch p; p.prepare (48000); auto c = SignalPatch::wire ({ 1, 2, 0, 0xF000 }, { 1, 1, 1, 1 }, -1, -1, false);
            c.gain[3][13] *= 0.5f; c.gain[3][14] *= -1; c.delayMs[15] = 75; p.set (c); p.start (c.plan);
            Channels o (16, std::vector<float> (n)); for (size_t at = 0; at + 256 <= n; at += 256) { const float* i[4] = { in[0].data() + at, in[1].data() + at, nullptr, in[3].data() + at }; float* q[16]; for (size_t k = 0; k < 16; ++k) q[k] = o[k].data() + at; p.process (i, 4, q, 16, 256); }
            std::vector<float> back (n); std::copy (in[3].begin(), in[3].end() - 3600, back.begin() + 3600); for (auto* x : { &back, &in[0] }) std::fill (x->end() - 128, x->end(), 0.0f); for (auto& x : o) std::fill (x.end() - 128, x.end(), 0.0f);
            auto wanted = [&] (float g) { auto x = mixOf ({ { &in[3], g } }); std::fill (x.end() - 128, x.end(), 0.0f); return x; };
            e = std::max ({ errorDb (o[0], in[0]), errorDb (o[12], wanted (0.5f)), errorDb (o[13], wanted (0.25f)), errorDb (o[14], wanted (-0.5f)), errorDb (o[15], mixOf ({ { &back, 0.5f } })) });
            check (e < -119 && power (o[2]) + power (o[11]) <= 0, "signals: four subwoofers on outputs 13 to 16, each with its own trims (dB)", e);
        }

        // Wires, levels and distances while it plays.
        std::vector<float> tone (3 * n); for (size_t i = 0; i < tone.size(); ++i) tone[i] = (float) sine (100, 0.4) ((double) i / 48000 + 0.0025);
        y = patched ({ tone, tone, tone }, { 1, 2, 4 }, 4, { 1, 1, 1, 1, 1, 1, 1, 1 }, -1, 48000, [] (SignalPatch& p, size_t at)
        {
            if (at / 256 == 100) p.set (SignalPatch::wire ({ 9, 0, 3 }, { 1, 1, -0.5f, 1, 1, 1, 1, 1 }, 2, -1));
            if (at / 256 == 300) { auto c = SignalPatch::wire ({ 9, 0, 3 }, { 1, 1, -0.5f, 1, 1, 1, 1, 1 }, 2, -1); c.delayMs[0] = 6; p.set (c); }
        });
        e = -300; for (auto& c : y) e = std::max (e, db (peakOf (clicks (c, 48000), 9600, 130000))); check (e < -60, "click: wires, levels and distances", e);
        std::vector<float> late (n); std::copy (in[0].begin(), in[0].end() - 480, late.begin() + 480);
        y = patched ({ in[0] }, { 3 }, 2, { 1, 1, 1, 1, 1, 1, 1, 1 }, -1, 48000, [] (SignalPatch& p, size_t at) { if (at == 0) { auto c = SignalPatch::wire ({ 3 }, { 1 }, 2, -1); c.delayMs[1] = 10; p.set (c); } });
        std::fill (y[1].begin(), y[1].begin() + 4800, 0.0f); std::fill (late.begin(), late.begin() + 4800, 0.0f); check (errorDb (y[1], late) < -119 && errorDb (y[0], in[0]) < -119, "signals: the output of a nearer loudspeaker waits 10 ms (dB)", errorDb (y[1], late));

        // What is made for the next plan must not be heard on the outputs of this one.
        y = patched ({ in[0] }, { 1 }, 2, { 1, 1, 1, 1, 1, 1, 1, 1 }, -1, 48000, [] (SignalPatch& p, size_t at) { if (at == 0) { auto c = SignalPatch::wire ({ 2 }, { 1 }, 2, -1); c.plan.first = 3; p.set (c); } });
        check (power (y[1]) <= 0 && errorDb (y[0], mixOf ({ { &in[0], 1.41421356f } })) < -119, "signals: the wires of the next plan wait for it", power (y[1]));

        // The router around the upmix: together the same as without.
        auto route = [&] (bool apart)
        {
            Router r; auto c = r.getConfig(); c.inGain[0] = 0.7f; c.inPhase[1] = true; c.outGain[0] = 0.5f; c.outPhase[0] = true; c.master = 0.8f; c.wire[1][0] = true; r.setConfig (c); r.prepare (48000);
            Channels o (2, std::vector<float> (n));
            for (size_t at = 0; at + 256 <= n; at += 256)
            {
                if (at == 25600) { c.outPhase[0] = false; c.master = 1; r.setConfig (c); }
                const float* i[2] = { in[0].data() + at, in[1].data() + at }; float* q[2] = { o[0].data() + at, o[1].data() + at };
                r.process (i, 2, q, 2, 256, apart); if (apart) r.finish (q, 2, 256);
            }
            return o;
        };
        auto a = route (false), b = route (true); for (auto* x : { &a, &b }) for (auto& c : *x) std::fill (c.begin(), c.begin() + 9600, 0.0f);      // nothing is heard in the first 25 ms
        e = std::max (errorDb (a[0], b[0]), errorDb (a[1], b[1])); check (e < -90, "router: in two halves the same as in one (dB)", e);
    }

    // Crossover, subwoofers and what a film has for them.
    void bassManager()
    {
        const double fs = 48000; const size_t n = 96000; const std::vector<float> none (n);
        auto run = [&] (Channels x, const BassManager::Settings& set, bool split = true, int block = 256, const std::function<void (BassManager&, size_t)>& each = {})
        {
            BassManager b; b.set (set); b.prepare (fs);
            for (size_t at = 0; at < n; at += (size_t) block) { float* p[8] = {}; for (size_t c = 0; c < x.size(); ++c) p[c] = x[c].data() + at; if (each) each (b, at); b.process (p, (int) x.size(), (int) std::min ((size_t) block, n - at), split); }
            return x;
        };
        auto toneOf = [&] (double f, double a) { std::vector<float> x (n); for (size_t i = 0; i < n; ++i) x[i] = (float) sine (f, a) ((double) i / fs); return x; };
        auto rms = [&] (const std::vector<float>& x, double f) { return db (level (x, 48000, 48000, f, fs) / 0.2); };

        // Each loudspeaker has its own frequency. Both parts together are as loud as the whole, and have the same phase.
        BassManager::Settings s; s.cut = { 60, 100, 160 }; double even = 0, apart = 0, slope = -300;
        for (size_t c = 0; c < 3; ++c) for (double f : { 0.5, 0.8, 1.0, 1.25, 2.0 })
        {
            const double hz = f * s.cut[c]; Channels x (4, none); x[c] = toneOf (hz, 0.2); auto y = run (x, s);
            std::vector<float> all (n), half (n); for (size_t i = 0; i < n; ++i) { all[i] = y[c][i] + y[3][i]; half[i] = y[c][i] - y[3][i]; }
            even = std::max (even, std::fabs (rms (all, hz)));
            if (f == 1.0) apart = std::max (apart, std::max (std::fabs (rms (y[c], hz) + 6.02), rms (half, hz) + 60));
            if (f == 0.5) slope = std::max (slope, rms (y[c], hz));
        }
        check (even < 0.05, "bass: loudspeaker and subwoofer add up evenly, at three crossovers (dB)", even);
        check (apart < 0.1, "bass: 6 dB down at the crossover, in phase (dB)", apart);
        check (slope < -24, "bass: an octave below, the loudspeaker is down by (dB)", slope);

        Channels x (8, none); x[0] = noiseOf (1, n, 0.1f); x[4] = noiseOf (2, n, 0.1f); BassManager::Settings full; auto y = run (x, full);
        check (errorDb (y[0], x[0]) < -119 && errorDb (y[4], x[4]) < -119 && power (y[3]) <= 0, "bass: at full range nothing changes", errorDb (y[0], x[0]));
        full.cut.fill (80); y = run (x, full, false); check (errorDb (y[0], x[0]) < -119 && power (y[3]) > 0.1, "bass: nor without a subwoofer, but its signal is there", power (y[3]));
        full.weight[4] = 0; auto z = run (x, full); x[4] = none; y = run (x, full); check (errorDb (z[3], y[3]) < -119, "bass: a loudspeaker that is off gives none", 0);

        // The film's own channel for the subwoofer: 10 dB up, up to 120 Hz.
        BassManager::Settings film; film.lfe = 3.1622777f; double e = 0;
        for (auto [f, want] : { std::pair (30.0, 10.0), std::pair (120.0, 10.0 - 6.02) }) { x.assign (4, none); x[3] = toneOf (f, 0.2); e = std::max (e, std::fabs (rms (run (x, film)[3], f) - want)); }
        check (e < 0.1, "bass: what the film has for the subwoofer (dB)", e);

        // While it plays: other frequencies, on and off, and the size of the blocks.
        x.assign (4, none); x[0] = toneOf (100, 0.4); BassManager::Settings a; a.cut[0] = 60;
        y = run (x, a, true, 256, [&] (BassManager& b, size_t at) { auto t = a; if (at == 256 * 80) { t.cut[0] = 200; b.set (t); } if (at == 256 * 160) { t.cut[0] = 0; b.set (t); } if (at == 256 * 240) { t.cut[0] = 90; b.set (t); } });
        e = -300; for (size_t c : { 0u, 3u }) e = std::max (e, db (peakOf (clicks (y[c], fs), 9600, n - 2400))); check (e < -55, "click: crossover moved, off and on", e);
        x[0] = noiseOf (3, n, 0.1f); y = run (x, a); e = -300; for (int block : { 1, 37, 1024 }) { z = run (x, a, true, block); for (size_t c : { 0u, 3u }) e = std::max (e, errorDb (z[c], y[c])); } check (e < -100, "bass: the same with any block size (dB)", e);

        // The noise that says which loudspeaker is which.
        {
            SpeakerNoise q; q.prepare (fs); Channels o (16, toneOf (100, 0.4)); std::array<float, 16> g {}; g[13] = 0.5f;
            for (size_t at = 0; at + 256 <= n; at += 256) { if (at == 256 * 20) q.play (g, false); float* p[16]; for (size_t c = 0; c < 16; ++c) p[c] = o[c].data() + at; q.process (p, 16, 256); }
            auto part = [&] (size_t c, double from, double to) { return peakOf (o[c], (size_t) (from * fs), (size_t) (to * fs)); };
            check (part (13, 0.3, 1.2) > 0.03 && part (0, 0.3, 1.2) < 1e-4 && part (15, 0.3, 1.2) < 1e-4 && part (0, 1.6, 1.9) > 0.39 && part (13, 1.6, 1.9) > 0.39, "bass: noise from one output, silence from the others, then all goes on", part (13, 0.3, 1.2));
            e = db (peakOf (clicks (o[0], fs), 2400, n - 2400)); check (e < -55, "click: noise begins and ends", e);
            // One loudspeaker after the other, faster than the noise is long. In the bass, where a cut would be heard as a click.
            q.prepare (fs); o.assign (16, none); std::array<float, 16> first {}, second {}; first[0] = 0.5f; second[1] = 0.5f;
            for (size_t at = 0; at + 256 <= n; at += 256) { if (at == 256 * 20) q.play (first, true); if (at == 256 * 80) q.play (second, true); float* p[16]; for (size_t c = 0; c < 16; ++c) p[c] = o[c].data() + at; q.process (p, 16, 256); }
            const double cut = 256.0 * 80 / fs;
            check (part (0, 0.25, cut) > 0.01 && part (0, cut + 0.07, 1.9) < 1e-9 && part (1, 0, cut) < 1e-9 && part (1, cut + 0.2, cut + 1) > 0.01, "bass: a second noise takes the place of the first", part (1, cut + 0.2, cut + 1));
            e = db (peakOf (clicks (o[0], fs), 2400, n - 2400) / part (0, 0.25, cut)); check (e < -40, "click: a noise that is cut short, against itself", e);
        }
    }

    struct GuardRun { std::vector<float> out; bool tripped = false; double at = 0; };
    GuardRun guard (double fs, double secs, const Signal& s, bool armed, int channels = 2, int probe = 0)
    {
        FeedbackGuard g; g.prepare (fs); g.setArmed (armed); GuardRun r; const int B = 512;
        for (int n = 0; n + B <= (int) (fs * secs); n += B)
        {
            std::vector<std::vector<float>> x ((size_t) channels, std::vector<float> (B)); std::vector<float*> p;
            for (auto& c : x) { for (int i = 0; i < B; ++i) c[(size_t) i] = (float) s ((n + i) / fs); p.push_back (c.data()); }
            g.process (p.data(), channels, B);
            if (g.isActive() && ! r.tripped) { r.tripped = true; r.at = (n + B) / fs; }
            r.out.insert (r.out.end(), x[(size_t) probe].begin(), x[(size_t) probe].end());
        }
        return r;
    }

    void feedbackGuard()
    {
        for (double f : { 50.0, 100.0, 1000.0 })
        {
            const auto r = guard (48000, 2, sine (f, 1.41), false);
            const double h1 = level (r.out, 48000, 24000, f, 48000); double h = 0;
            for (int k = 2; k < 16; ++k) h += std::pow (level (r.out, 48000, 24000, k * f, 48000), 2);
            char n[80]; std::snprintf (n, sizeof n, "limiter THD, %.0f Hz driven +3 dB over full scale (%%)", f);
            check (100 * std::sqrt (h) / h1 < 0.1, n, 100 * std::sqrt (h) / h1);
        }
        const auto six = guard (48000, 1, sine (1000, 2.0), false, 6, 5);
        check (peakOf (six.out, 0, six.out.size()) <= 0.9662, "limiter holds the ceiling on channel 6 (peak)", peakOf (six.out, 0, six.out.size()));
        const auto quiet = guard (48000, 1, sine (1000, 0.9), false);
        check (std::fabs (db (level (quiet.out, 20000, 20000, 1000, 48000) / 0.9)) < 0.001, "transparent below the ceiling (dB)", db (level (quiet.out, 20000, 20000, 1000, 48000) / 0.9));

        for (double fs : { 48000.0, 96000.0, 192000.0 })
        {
            // Exponential build-up into clipping, the way a real loop behaves.
            const Signal howl = [] (double t) { return 0.7 * std::tanh (0.002 * std::exp (std::min (t, 3.0) * 8.0) * std::sin (2 * kPi * 2500 * t)); };
            const auto h = guard (fs, 3, howl, true); char n[80];
            std::snprintf (n, sizeof n, "howl trips at %.0f Hz sample rate (s)", fs);          check (h.tripped, n, h.at);
            std::snprintf (n, sizeof n, "  ...and is cut (dB at 2.5 kHz)");                    const double cut = db (level (h.out, (size_t) (fs * 2.4), (size_t) (fs * 0.4), 2500, fs) / 0.75);
            check (cut < -15, n, cut);
            const auto tone = guard (fs, 3, sine (1000, 0.25), true);                         std::snprintf (n, sizeof n, "test tone -12 dBFS passes at %.0f Hz", fs); check (! tone.tripped, n, tone.at);
        }
        check (! guard (48000, 3, [] (double t) { return 0.3 * (std::sin (2 * kPi * 880 * t) + 0.1 * std::sin (2 * kPi * 1760 * t)); }, true).tripped, "held flute-like note passes", 0);
        check (guard (48000, 3, [] (double t) { return 0.65 * std::tanh (5 * std::sin (2 * kPi * 2500 * t)); }, true).tripped, "steady loud clipped howl trips", 1);
        check (! guard (48000, 3, sine (2500, 0.9), false).tripped, "nothing trips without a microphone in use", 0);
        unsigned q = 1; check (! guard (48000, 5, [&q] (double) { q = q * 1664525u + 1013904223u; return 0.8 * ((q >> 9) / 8388608.0 - 0.5); }, true).tripped, "noise passes", 0);
    }

    // Writers on two threads against one reader. Values are only consistent if the
    // reader never sees a half-written set. Build with -fsanitize=thread for more.
    void handover()
    {
        struct Set { std::array<int, 64> v {}; };
        TripleBuffer<Set> t; std::mutex m; std::atomic<bool> run { true }; long torn = 0, seen = 0;
        auto w = [&] (int base) { for (int i = 0; run; ++i) { Set s; s.v.fill (base + i); std::lock_guard<std::mutex> lk (m); t.write (s); } };
        std::thread a (w, 0), b (w, 1 << 20);
        // Until enough updates were seen, not for a fixed time: on a busy Mac a thread can wait long for its turn.
        const auto start = std::chrono::steady_clock::now(); const auto ran = [&] { return std::chrono::steady_clock::now() - start; };
        while (ran() < std::chrono::milliseconds (500) || (seen <= 100 && ran() < std::chrono::seconds (20))) if (t.pull()) { ++seen; for (int x : t.get().v) if (x != t.get().v[0]) { ++torn; break; } }
        run = false; a.join(); b.join();
        check (torn == 0, "settings handover never tears (torn sets)", (double) torn);
        check (seen > 100, "  ...and hands over (updates seen)", (double) seen);

        MultiBandEq e; Router r; e.prepare (48000); r.prepare (48000); run = true;
        auto w2 = [&] (float g) { while (run) { e.setBands (std::vector<MultiBandEq::BandSetting> (10, band (Peak, 500, g, 1))); Router::Config c; c.master = g / 10; r.setConfig (c); std::this_thread::sleep_for (std::chrono::microseconds (100)); } };
        std::thread c (w2, 3.f), d (w2, 6.f); std::vector<float> x (512, .1f), y (512); float* p[1] = { x.data() }; const float* i[1] = { x.data() }; float* o[1] = { y.data() }; bool finite = true;
        for (int k = 0; k < 3000; ++k) { std::fill (x.begin(), x.end(), .1f); e.process (p, 1, 512); r.process (i, 1, o, 1, 512); for (float v : y) finite &= std::isfinite (v); }
        run = false; c.join(); d.join(); check (finite, "EQ and router stay finite under concurrent edits", 0);
    }

    // One app's audio on its way from the tap to the mixer.
    void appRing()
    {
        StereoRing ring; double phase = 0; long fed = 0;
        std::vector<float> all;
        auto feed = [&] (int n) { std::vector<float> x ((size_t) n); for (auto& v : x) { v = .5f * (float) std::sin (phase); phase += 2 * kPi * 440 / 48000; } ring.push (x.data(), x.data(), n); fed += n; };
        auto take = [&] (int n) { std::vector<float> l ((size_t) n), r ((size_t) n); ring.popAdd (l.data(), r.data(), n); all.insert (all.end(), l.begin(), l.end()); };
        ring.restart();
        for (int i = 0; i < 200; ++i) { feed (512); take (512); }
        const auto normal = ring.fill();
        check (normal <= 1536, "app delay in normal use (samples)", normal);
        for (int i = 0; i < 20; ++i) feed (512);                    // the consumer stalls for 213 ms
        const auto grown = ring.fill();
        for (int i = 0; i < 300; ++i) { feed (512); take (512); }
        check (grown > 8000 && ring.fill() <= 1536, "app delay shrinks again after a stall (samples)", ring.fill());
        for (int i = 0; i < 4; ++i) take (512);                     // the app stops: runs empty
        for (int i = 0; i < 100; ++i) { feed (512); take (512); }   // and starts again
        const double v = db (peakOf (clicks (all, 48000), 4000, all.size()));
        check (v < -45, "click: stall, trim, stop and restart", v);

        StereoRing old; std::vector<float> loud (4000, 1.f), quiet (512, 0.f);
        old.push (loud.data(), loud.data(), 4000); old.restart(); all.clear();
        for (int i = 0; i < 20; ++i) { old.push (quiet.data(), quiet.data(), 512); std::vector<float> l (512), r (512); old.popAdd (l.data(), r.data(), 512); all.insert (all.end(), l.begin(), l.end()); }
        check (peakOf (all, 0, all.size()) == 0.0, "old audio is not played after a restart (peak)", peakOf (all, 0, all.size()));

        StereoRing two; std::atomic<bool> run { true }; bool ok = true;
        std::thread a ([&] { std::vector<float> x (480, .25f); while (run) { two.push (x.data(), x.data(), 480); std::this_thread::sleep_for (std::chrono::microseconds (50)); } });
        std::thread c ([&] { while (run) { two.restart(); std::this_thread::sleep_for (std::chrono::milliseconds (3)); } });
        for (int i = 0; i < 4000; ++i) { std::vector<float> l (512), r (512); two.popAdd (l.data(), r.data(), 512); for (float f : l) ok &= f >= 0 && f <= .2501f; std::this_thread::sleep_for (std::chrono::microseconds (50)); }
        run = false; a.join(); c.join(); check (ok, "app ring is safe while restarted from another thread", 0);
    }

    // Two clocks that differ, 2 us of measurement noise, a driver that reacts late.
    void clockLoop()
    {
        for (double ppm : { 15.0, -60.0, 200.0 })
        {
            ClockLock::Loop loop; double e = 0, applied = 0, next = 0, worst = 0, late = 0; unsigned q = 7;
            for (int i = 0; i < 1200; ++i)                          // 10 minutes in steps of 0.5 s
            {
                e += (ppm * 1e-6 - applied) * 0.5; applied = next;
                q = q * 1664525u + 1013904223u;
                next = loop.step (e + 4e-6 * ((q >> 9) / 8388608.0 - 0.5), 0.5);
                worst = std::max (worst, std::fabs (e)); if (i > 600) late = std::max (late, std::fabs (e));
            }
            char n[80]; std::snprintf (n, sizeof n, "clock lock at %+.0f ppm: largest error (us)", ppm); check (worst < 2000e-6, n, worst * 1e6);
            std::snprintf (n, sizeof n, "clock lock at %+.0f ppm: error after 5 min (us)", ppm); check (late < 10e-6, n, late * 1e6);
        }
    }

    void eqTrim()
    {
        EqRack r; r.setGlobal ({}); r.prepare (48000); std::vector<float> all;
        auto run = [&] (int blocks) { for (int b = 0; b < blocks; ++b) { std::vector<float> x (256, .5f); float* p[1] = { x.data() }; r.process (p, 1, 256); all.insert (all.end(), x.begin(), x.end()); } };
        run (4); r.setTrimDb (-6.0f); run (40); const double v = db (all.back() / .5);
        check (std::fabs (v + 6.0) < 0.001, "headroom trim (dB)", v);
        double jump = 0; for (size_t i = 1; i < all.size(); ++i) jump = std::max (jump, (double) std::fabs (all[i] - all[i - 1]));
        check (jump < 0.002, "headroom trim glides (largest step)", jump);
        r.setBypass (true); run (40); check (std::fabs (all.back() - .5f) < 1e-6f, "bypass removes the trim", all.back());
    }

    // Seven seconds of blocks from a device that runs 100 ppm fast, with 20 us of jitter.
    void blockClock()
    {
        auto run = [] (int block, int lostAt)
        {
            BlockClock c (48000); unsigned q = 1; double skipped = 0;
            for (int i = 0; i * block < 7 * 48000; ++i)
            {
                if (i == lostAt) skipped = block;
                q = q * 1664525u + 1013904223u;
                c.add (i * block, 1e5 + (i * block + skipped) / 48004.8 + 20e-6 * ((double) (q >> 9) / 4194304.0 - 1));
            }
            return c;
        };
        for (int block : { 64, 512, 4096 })
        {
            const auto c = run (block, -1); char n[80];
            std::snprintf (n, sizeof n, "measured clock, blocks of %d: error (ppm)", block);
            const double e = (c.rate() / 48004.8 - 1) * 1e6; check (std::fabs (e) < 2 && c.gaps() == 0, n, e);
        }
        // Two loudspeakers in one recording: the second one starts 5.8 s later, and which of them arrives first
        // hangs on the ratio of the two clocks. 0.1 ms between them is what the assistant complains about.
        double worst = 0; unsigned q = 7;
        for (int turn = 0; turn < 200; ++turn)
        {
            BlockClock in, out;
            for (int i = 0; i * 512 < 14 * 48000; ++i)
                for (auto* c : { &in, &out }) { q = q * 1664525u + 1013904223u; c->add (i * 512, 1e5 + i * 512 / (c == &in ? 48004.8 : 47998.1) + 100e-6 * ((double) (q >> 9) / 4194304.0 - 1)); }
            worst = std::max (worst, std::fabs (in.rate() / out.rate() / (48004.8 / 47998.1) - 1) * 5.8e6);
        }
        check (worst < 10, "two devices, blocks off by up to 100 us: error of the arrival (us)", worst);
        check (run (512, 300).gaps() == 1, "a lost block is noticed", run (512, 300).gaps());
        check (BlockClock (48000).rate() < 1, "no blocks, no rate", 0);
    }

    void cpuLoad()
    {
        EqRack r; std::vector<MultiBandEq::BandSetting> g, c;
        for (int i = 0; i < 10; ++i) g.push_back (band (Peak, (float) (40 * std::pow (1.9, i)), 3, 1));
        for (int i = 0; i < 4; ++i) c.push_back (band (Peak, (float) (100 * std::pow (4, i)), -2, 1));
        r.setGlobal (g); for (int i = 0; i < 8; ++i) r.setChannel (i, c); r.prepare (48000);
        std::vector<std::vector<float>> b (8, std::vector<float> (256)); float* p[8]; for (int i = 0; i < 8; ++i) p[i] = b[(size_t) i].data();
        unsigned q = 1; const auto t0 = std::chrono::steady_clock::now();
        for (int k = 0; k < 4000; ++k) { for (auto& v : b) for (auto& x : v) { q = q * 1664525u + 1013904223u; x = ((float) (q >> 9) / 8388608.f - .5f) * .2f; } r.process (p, 8, 256); }
        const double load = 100 * std::chrono::duration<double> (std::chrono::steady_clock::now() - t0).count() / (4000 * 256 / 48000.0);
        std::printf ("info  EQ load, 8 channels, 42 bands (%% of one core)                    %9.3f\n", load);
    }

    // Which control was moved, and when a fader follows it. What the devices send is made up, as their manuals describe it.
    void midiFaders()
    {
        using namespace midi;
        using Kind = Control::Kind; using Turns = Control::Turns;
        struct Sent { int status, a, b; double gap = 0.01; };
        auto learnt = [] (const std::vector<Sent>& all, Learner::Hint* hint = nullptr, double wait = 1.0) -> std::optional<Control>
        {
            Learner l; double t = 100.0;
            for (auto& m : all) { t += m.gap; if (const auto f = l.take (3, m.status, m.a, m.b, t)) return f->control; }
            if (hint != nullptr) *hint = l.hint (t + wait);
            return {};
        };
        auto sweep = [] (int status, int a, int from, int to, int step) { std::vector<Sent> v; for (int x = from; step > 0 ? x <= to : x >= to; x += step) v.push_back ({ status, a, x }); return v; };
        auto is = [] (const std::optional<Control>& c, int channel, int number, Kind k, Turns t = Turns::no) { return c && c->channel == channel && c->number == number && c->kind == k && c->turns == t; };

        check (is (learnt (sweep (0xb0, 7, 0, 127, 1)), 1, 7, Kind::cc), "MIDI: a fader from the bottom", 0);
        check (is (learnt (sweep (0xb2, 74, 100, 20, -3)), 3, 74, Kind::cc), "MIDI: a knob down, on channel 3", 0);
        check (is (learnt (sweep (0xb0, 40, 60, 100, 1)), 1, 40, Kind::cc), "MIDI: a fader among the numbers for fine parts", 0);
        check (is (learnt (sweep (0xe4, 0, 10, 60, 2)), 5, 0, Kind::bend), "MIDI: a motor fader sends pitch bend", 0);
        std::vector<Sent> fine, coarseLate;
        for (int x = 4000; x < 9000; x += 37) { fine.push_back ({ 0xb0, 3, x >> 7 }); fine.push_back ({ 0xb0, 35, x & 127, 0.001 }); }
        check (is (learnt (fine), 1, 3, Kind::cc14), "MIDI: fourteen bits in two messages", 0);
        for (int x = 4000, was = -1; x < 9000; x += 5) { if (x >> 7 != was) coarseLate.push_back ({ 0xb0, 3, was = x >> 7 }); coarseLate.push_back ({ 0xb0, 35, x & 127, 0.001 }); }
        check (is (learnt (coarseLate), 1, 3, Kind::cc14), "MIDI: also when the coarse part is only sent when it changes", 0);
        std::vector<Sent> twice; for (int x = 0; x < 60; ++x) { twice.push_back ({ 0xb0, 9, x }); twice.push_back ({ 0xb0, 9, x }); }
        check (is (learnt (twice), 1, 9, Kind::cc), "MIDI: a fader that says everything twice", 0);

        auto turned = [] (std::vector<int> v) { std::vector<Sent> s; for (int i = 0; i < 4; ++i) for (int x : v) s.push_back ({ 0xb0, 16, x, 0.03 }); return s; };
        check (is (learnt (turned ({ 1, 1, 1 })), 1, 16, Kind::cc, Turns::signs), "MIDI: an endless knob, 1", 0);
        check (is (learnt (turned ({ 127, 127, 126 })), 1, 16, Kind::cc, Turns::signs), "MIDI: an endless knob, 127", 0);
        check (is (learnt (turned ({ 1, 1, 1, 65, 65, 65 })), 1, 16, Kind::cc, Turns::signs), "MIDI: an endless knob, 1 and 65", 0);
        check (is (learnt (turned ({ 65, 65, 65, 63, 63, 63 })), 1, 16, Kind::cc, Turns::offset), "MIDI: an endless knob, 65 and 63", 0);
        Learner::Hint hint {};
        check (! learnt (turned ({ 65, 65, 65 }), &hint) && hint == Learner::Hint::turnBack, "MIDI: only 65 can mean both ways, so turn it back", (double) hint);

        check (! learnt ({ { 0xb0, 20, 127, 0.4 }, { 0xb0, 20, 0, 0.4 }, { 0xb0, 20, 127, 0.4 }, { 0xb0, 20, 0, 0.4 } }, &hint) && hint == Learner::Hint::button, "MIDI: a button is none, and it is said", (double) hint);
        check (! learnt ({ { 0x90, 36, 100 } }, &hint, 0.1) && hint == Learner::Hint::none, "MIDI: not at once", (double) hint);
        check (! learnt ({ { 0x90, 36, 100 }, { 0x90, 36, 0 } }, &hint) && hint == Learner::Hint::button, "MIDI: a key", (double) hint);
        check (! learnt ({ { 0x90, 104, 127 } }, &hint) && hint == Learner::Hint::none, "MIDI: a finger on a motor fader is no key", (double) hint);
        std::vector<Sent> worn; for (int i = 0; i < 200; ++i) worn.push_back ({ 0xb0, 22, 64 + i % 3 });
        check (! learnt (worn), "MIDI: a worn knob that trembles is not taken", 0);
        auto both = worn; for (auto& m : sweep (0xb0, 7, 10, 80, 2)) { both.push_back (m); both.push_back ({ 0xb0, 22, 64 + m.b % 3 }); }
        check (is (learnt (both), 1, 7, Kind::cc), "MIDI: but the fader that is moved beside it", 0);
        check (! learnt (sweep (0xb0, 123, 0, 127, 1)) && ! learnt (sweep (0xb0, 6, 0, 127, 1)) && ! learnt (sweep (0xd0, 90, 0, 0, 1)), "MIDI: nothing that means something else", 0);

        // What it says.
        Reader r; Control c14 { 1, 3, Kind::cc14 };
        check (! r.take (c14, 0xb0, 35, 5) && std::fabs (r.take (c14, 0xb0, 3, 127)->value - (127 * 128 + 5) / 16383.0) < 1e-9 && std::fabs (r.take (c14, 0xb0, 35, 127)->value - 1.0) < 1e-9, "MIDI: both parts make one number", 0);
        check (! r.take (c14, 0xb1, 3, 1) && ! Reader().take ({ 1, 7 }, 0xb0, 8, 1), "MIDI: other channels and numbers are not meant", 0);
        const Control signs { 1, 16, Kind::cc, Turns::signs }, offset { 1, 16, Kind::cc, Turns::offset };
        auto stepsOf = [&r] (const Control& c, int b) { return std::lround (r.take (c, 0xb0, 16, b)->value); };
        const long steps[] = { stepsOf (signs, 3), stepsOf (signs, 125), stepsOf (signs, 66), stepsOf (offset, 66), stepsOf (offset, 61) };
        check (steps[0] == 3 && steps[1] == -3 && steps[2] == -2 && steps[3] == 2 && steps[4] == -3, "MIDI: steps of endless knobs", 0);

        // The same way as on the screen, there and back, with 0 dB on one of the 128 places.
        double worst = 0; for (double p = 0.002; p <= 1.0; p += 0.001) worst = std::max (worst, std::fabs (travel::ofGain (travel::toGain (p)) - p));
        check (worst < 0.0012, "MIDI: a gain and its place on the fader", worst);
        check (travel::toGain (snapped (95 / 127.0, travel::unity)) == 1.0 && travel::toGain (0) == 0.0 && std::fabs (db (travel::toGain (1)) - 6.0) < 1e-9 && snapped (64 / 127.0, 0.5) == 0.5 && snapped (63 / 127.0, 0.5) == 0.5, "MIDI: 0 dB is one of the places", 95);

        // Picking up.
        Pickup p;
        bool early = p.moved (0.1, 0.6, false); for (double x = 0.12; x < 0.58; x += 0.02) early = early || p.moved (x, 0.6, false);
        check (! early && p.isWaiting (0.6, 1.0), "MIDI: a fader stays until the control is there", 0);
        check (p.moved (0.7, 0.6, false), "MIDI: and follows from there, also if it came past quickly", 0.7);
        p.put (0.7); check (p.moved (0.2, 0.7, false) && ! p.isWaiting (0.7, 1.0), "MIDI: then everywhere", 0);
        p.put (0.2); check (! p.moved (0.25, 0.9, false) && p.isWaiting (0.9, 1.0), "MIDI: until it was moved on the screen", 0);
        check (Pickup().moved (0.1, 0.9, true), "MIDI: at once, if that is wanted", 0);
        Pickup knob; double place = 0.3; for (int i = 0; i < 20; ++i) { place = knob.turned (1, place, 1.0); knob.put (place = std::round (place * 48) / 48); }
        check (std::fabs (place - 0.5) < 0.011, "MIDI: rounding does not stop an endless knob", place);
        check (std::fabs (knob.turned (-2, 0.9, 1.0) - 0.88) < 1e-9 && knob.turned (50, 0.9, 0.75) == 0.75, "MIDI: it goes on from where the fader is, up to its end", 0);
    }
}

int main()
{
    eqResponse(); eqClicks(); eqStaleState(); eqLfoStable(); eqTrim(); router(); notANumber(); sharedList(); monitorStage(); outputPatch(); upmixing(); sourceFormats(); sourceLoudness(); upmixOfFormats(); signalPatch(); bassManager(); feedbackGuard(); handover(); appRing(); clockLoop(); blockClock(); cpuLoad(); midiFaders();
    std::printf ("\n%s (%d failed)\n", failures == 0 ? "PASS" : "FAIL", failures);
    return failures == 0 ? 0 : 1;
}
