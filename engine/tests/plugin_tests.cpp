// Offline tests of the place for a plugin: no audio device. First with made-up
// processors, then with a real VST3 (tests/plugin), through the same code as the app.
// usage: vsc_plugin_tests <folder with VSC Test Effect.vst3> <vsc-plugin-check>
#include "../Source/PluginHost.h"
#include "../Source/Biquad.h"
#include <cstdio>
#include <cstdlib>
#include <dlfcn.h>
#include <pthread.h>
#include <thread>

void allocated() noexcept;

// Every allocation is reported, whoever makes it: macOS does that by itself, on Linux all of them come here.
#if JUCE_MAC
extern "C" { extern void (*malloc_logger) (uint32_t, uintptr_t, uintptr_t, uintptr_t, uintptr_t, uint32_t); }
static void watchAllocations() { malloc_logger = [] (uint32_t, uintptr_t, uintptr_t, uintptr_t, uintptr_t, uint32_t) { allocated(); }; }
#else
extern "C"
{
    void* __libc_malloc (size_t);
    void* __libc_calloc (size_t, size_t);
    void* __libc_realloc (void*, size_t);
    void  __libc_free (void*);
    __attribute__ ((visibility ("default"))) void* malloc (size_t n) noexcept            { allocated(); return __libc_malloc (n); }
    __attribute__ ((visibility ("default"))) void* calloc (size_t n, size_t s) noexcept  { allocated(); return __libc_calloc (n, s); }
    __attribute__ ((visibility ("default"))) void* realloc (void* p, size_t n) noexcept  { allocated(); return __libc_realloc (p, n); }
    __attribute__ ((visibility ("default"))) void free (void* p) noexcept                { if (p != nullptr) allocated(); __libc_free (p); }
}
static std::atomic<bool> watching { false };
static void watchAllocations() { watching = true; }
#endif

namespace
{
    int failures = 0;
    void check (bool ok, const char* what, double value)
    {
        std::printf ("%s  %-72s %9.4f\n", ok ? "ok  " : "FAIL", what, value);
        if (! ok) ++failures;
    }

    // Not thread_local: its first use on a thread allocates, and that would be reported here again.
    const pthread_key_t audioKey = [] { pthread_key_t k; pthread_key_create (&k, nullptr); return k; }();
    void inAudio (bool b) { pthread_setspecific (audioKey, b ? &failures : nullptr); }
    std::atomic<int> allocations { 0 };

    constexpr double fs = 48000.0;

    struct Fake : juce::AudioProcessor
    {
        Fake (float g, int d, bool monoOnly = false) : AudioProcessor (monoOnly ? layout (juce::AudioChannelSet::mono()) : layout (juce::AudioChannelSet::stereo())), gain (g), late (d), mono (monoOnly) {}
        static BusesProperties layout (juce::AudioChannelSet s) { return BusesProperties().withInput ("in", s).withOutput ("out", s); }
        bool isBusesLayoutSupported (const BusesLayout& l) const override
        {
            return l.getMainInputChannelSet() == l.getMainOutputChannelSet() && l.getMainOutputChannelSet().size() == (mono ? 1 : 2);
        }
        void prepareToPlay (double, int n) override { biggest = n; setLatencySamples (late); line.setSize (2, late + 1); line.clear(); at = 0; }
        void releaseResources() override {}
        void reset() override { broken = false; }
        void processBlock (juce::AudioBuffer<float>& b, juce::MidiBuffer&) override
        {
            if (b.getNumSamples() > biggest) tooBig = true;
            for (int i = 0; i < b.getNumSamples(); ++i, at = (at + 1) % (late + 1))
                for (int c = 0; c < (mono ? 1 : 2); ++c)
                {
                    line.setSample (c, at, b.getSample (c, i));
                    b.setSample (c, i, broken ? std::numeric_limits<float>::infinity() : gain * (c == 1 && ! mono ? right : 1.0f) * line.getSample (c, (at + 1) % (late + 1)));
                }
        }
        const juce::String getName() const override { return "Fake"; }
        bool acceptsMidi() const override { return false; }
        bool producesMidi() const override { return false; }
        double getTailLengthSeconds() const override { return 0; }
        int getNumPrograms() override { return 1; }
        int getCurrentProgram() override { return 0; }
        void setCurrentProgram (int) override {}
        const juce::String getProgramName (int) override { return {}; }
        void changeProgramName (int, const juce::String&) override {}
        bool hasEditor() const override { return false; }
        juce::AudioProcessorEditor* createEditor() override { return nullptr; }
        void getStateInformation (juce::MemoryBlock&) override {}
        void setStateInformation (const void*, int) override {}
        float gain, right = 1.0f; int late; bool mono;
        std::atomic<bool> broken { false }, tooBig { false };
        juce::AudioBuffer<float> line; int at = 0, biggest = 0;
    };

    // Plays a sine on every channel (100 Hz and up) through the slot and keeps what comes out.
    struct Player
    {
        PluginSlot& slot; int channels, block; double t = 0;
        std::vector<std::vector<float>> in, out;
        Player (PluginSlot& s, int c, int b) : slot (s), channels (c), block (b), in ((size_t) c), out ((size_t) c) {}
        void play (int blocks)
        {
            std::vector<std::vector<float>> b ((size_t) channels, std::vector<float> ((size_t) block));
            std::vector<float*> p; for (auto& x : b) p.push_back (x.data());
            for (int k = 0; k < blocks; ++k)
            {
                for (int c = 0; c < channels; ++c)
                    for (int i = 0; i < block; ++i) b[(size_t) c][(size_t) i] = (float) (0.5 * std::sin (2 * juce::MathConstants<double>::pi * 100.0 * (c + 1) * (t + i) / fs));
                for (int c = 0; c < channels; ++c) in[(size_t) c].insert (in[(size_t) c].end(), b[(size_t) c].begin(), b[(size_t) c].end());
                inAudio (true); slot.process (p.data(), channels, block); inAudio (false);
                for (int c = 0; c < channels; ++c) out[(size_t) c].insert (out[(size_t) c].end(), b[(size_t) c].begin(), b[(size_t) c].end());
                t += block;
            }
        }
        // Largest difference from gain times the input, `late` samples ago, over the last n samples.
        double error (int c, double gain, int late, int n) const
        {
            double e = 0; const auto& o = out[(size_t) c]; const auto& x = in[(size_t) c];
            for (size_t i = o.size() - (size_t) n; i < o.size(); ++i) e = std::max (e, std::fabs ((double) o[i] - gain * x[i - (size_t) late]));
            return e;
        }
        // Everything above 2 kHz: a click shows up here.
        double click (int c) const
        {
            auto x = out[(size_t) c]; const auto co = vsc::computeCoeffs (vsc::FilterType::HighPass, 2000, 0, 0.707, fs);
            for (int k = 0; k < 4; ++k) { vsc::BiquadState s; for (auto& v : x) v = s.process (v, co); }
            double m = 0; for (size_t i = 1000; i < x.size(); ++i) m = std::max (m, std::fabs ((double) x[i])); return m;   // not the start of the recording
        }
        void clear() { for (auto* l : { &in, &out }) for (auto& v : *l) v.clear(); }
    };
    // In real time on a thread of its own, as an audio device does it.
    struct Live
    {
        Player& p; std::atomic<bool> stop { false }; std::thread t;
        explicit Live (Player& pl) : p (pl), t ([this] { auto next = std::chrono::steady_clock::now();
            while (! stop) { p.play (1); next += std::chrono::microseconds ((int) (1e6 * p.block / fs)); std::this_thread::sleep_until (next); } }) {}
        ~Live() { stop = true; t.join(); }
    };
    void wait (int ms) { juce::MessageManager::getInstance()->runDispatchLoopUntil (ms); }
    std::unique_ptr<juce::AudioProcessor> fake (float g, int d, bool mono = false) { auto f = std::make_unique<Fake> (g, d, mono); PluginSlot::arrange (*f, true); return f; }

    void withoutPlugin()
    {
        PluginSlot s; s.prepare (fs, 256); Player p (s, 4, 256); p.play (20);
        check (p.error (0, 1, 0, 5120) == 0 && p.error (3, 1, 0, 5120) == 0, "without a plugin not one bit changes", p.error (0, 1, 0, 5120));
    }

    void delays()
    {
        PluginSlot s; s.prepare (fs, 256); s.stopped(); s.exchange (fake (0.5f, 480)); s.prepare (fs, 256);
        Player p (s, 4, 256); p.play (40);
        check (s.getDelay() == 480, "delay as the plugin reports it (samples)", s.getDelay());
        check (p.error (0, 0.5, 480, 4800) < 1e-6 && p.error (1, 0.5, 480, 4800) < 1e-6, "channels 1 and 2 go through the plugin", p.error (0, 0.5, 480, 4800));
        check (p.error (2, 1, 480, 4800) < 1e-6 && p.error (3, 1, 480, 4800) < 1e-6, "the others arrive at the same time", p.error (3, 1, 480, 4800));
        s.setOn (false); p.play (40);
        check (p.error (0, 1, 480, 4800) < 1e-6, "off: unchanged, and still in time", p.error (0, 1, 480, 4800));
        p.clear(); for (int i = 0; i < 6; ++i) { s.setOn (i % 2 == 0); p.play (7); }
        check (p.click (0) < 0.002, "switching off and on does not click", p.click (0));
        PluginSlot big; big.prepare (fs, 64); big.stopped(); auto f = fake (0.5f, 100); auto* raw = (Fake*) f.get(); big.exchange (std::move (f)); big.prepare (fs, 64);
        Player q (big, 2, 1000); q.play (20);
        check (! raw->tooBig && q.error (1, 0.5, 100, 4800) < 1e-6, "a block bigger than announced is cut up", q.error (1, 0.5, 100, 4800));
        s.setOn (true); p.play (40); s.skip(); p.clear(); p.play (40);
        double early = 0; for (size_t i = 0; i < 480; ++i) early = std::max (early, std::fabs ((double) p.out[0][i]));
        check (early == 0 && p.click (0) < 0.002, "after a measurement nothing old is heard, and no click", p.click (0));
    }

    void exchanges()
    {
        PluginSlot s; s.prepare (fs, 256); Player p (s, 4, 256);
        double longest = 0;
        {
            Live live (p); wait (50);
            for (int d : { 0, 300, 0, 2000, 64 })
            {
                const auto t0 = juce::Time::getMillisecondCounterHiRes();
                auto old = s.exchange (fake (0.7f, d)); longest = std::max (longest, juce::Time::getMillisecondCounterHiRes() - t0); wait (120);
            }
            s.exchange (nullptr); wait (120);
        }
        double worst = 0; for (int c = 0; c < 4; ++c) worst = std::max (worst, p.click (c));
        check (worst < 0.002, "putting plugins in and out while sound plays does not click", worst);
        check (p.error (0, 1, 0, 2400) == 0 && s.getDelay() == 0, "and at the end everything is as before", p.error (0, 1, 0, 2400));
        check (longest < 200, "the longest exchange (ms)", longest);
        s.stopped();
        const auto t0 = juce::Time::getMillisecondCounterHiRes(); s.exchange (fake (1, 0)); const auto ms = juce::Time::getMillisecondCounterHiRes() - t0;
        check (ms < 20, "with the device closed there is nothing to wait for (ms)", ms);
    }

    void failure()
    {
        PluginSlot s; s.prepare (fs, 256); s.stopped(); auto f = fake (0.5f, 200); auto* raw = (Fake*) f.get(); s.exchange (std::move (f)); s.prepare (fs, 256);
        Player p (s, 2, 256); p.play (40); raw->broken = true; p.play (40);
        bool finite = true; for (auto v : p.out[0]) finite = finite && std::isfinite (v);
        check (finite && s.hasFailed(), "infinite samples do not get through", s.hasFailed());
        check (p.error (0, 1, 200, 4800) < 1e-6, "the sound goes on without the plugin", p.error (0, 1, 200, 4800));
        s.retry(); p.play (40);
        check (! s.hasFailed() && p.error (0, 0.5, 200, 4800) < 1e-6, "and with it after another try", p.error (0, 0.5, 200, 4800));
    }

    void channels()
    {
        PluginSlot s; s.prepare (fs, 256); s.stopped(); auto f = fake (1, 0); ((Fake*) f.get())->right = 0.5f; s.exchange (std::move (f)); s.prepare (fs, 256);
        s.setChannels (2, 2); Player p (s, 4, 256); p.play (40);
        check (p.error (2, 1, 0, 4800) < 1e-6 && p.error (3, 0.5, 0, 4800) < 1e-6 && p.error (0, 1, 0, 4800) == 0, "channels 3 and 4 if they were chosen", p.error (3, 0.5, 0, 4800));
        s.setChannels (1, 1); p.play (40);
        check (p.error (1, 0.75, 0, 4800) < 1e-6 && p.error (2, 1, 0, 4800) == 0, "one channel: both sides of a stereo plugin together", p.error (1, 0.75, 0, 4800));
        s.setChannels (3, 2); p.play (40);
        check (p.error (3, 0.75, 0, 4800) < 1e-6, "the last channel has no neighbour", p.error (3, 0.75, 0, 4800));
        s.setChannels (9, 2); p.play (40);
        check (p.error (0, 1, 0, 4800) == 0 && p.error (3, 1, 0, 4800) == 0, "a channel that is not there: nothing changes", 0);
        Fake mono (1, 0, true);
        check (! PluginSlot::arrange (mono, false) && PluginSlot::arrange (mono, true), "a mono plugin is for one channel only", 1);
        s.stopped(); s.exchange (fake (0.5f, 0, true)); s.setChannels (0, 2); s.prepare (fs, 256); p.play (40);
        check (p.error (0, 0.5, 0, 4800) < 1e-6 && p.error (1, 1, 0, 4800) == 0, "and leaves the second one alone", p.error (0, 0.5, 0, 4800));
    }

    juce::String idFor (const PluginHost& h, const char* name)
    {
        const auto list = h.found()["plugins"];
        for (int i = 0; i < list.size(); ++i) if (list[i]["name"].toString() == name) return list[i]["id"].toString();
        return {};
    }

   #if JUCE_MAC
    // Apple's own Audio Units are on every Mac.
    void audioUnits (const juce::File& folder, const juce::File& checker)
    {
        ::setenv ("VSC_TEST_PLUGINS", folder.getFullPathName().toRawUTF8(), 1);
        const auto settings = juce::File::createTempFile ("vsc-units"); settings.createDirectory();
        PluginSlot out, in; out.prepare (fs, 256); in.prepare (fs, 256);
        Player p (out, 4, 256), mic (in, 1, 256);
        {
            PluginHost h (out, in); h.open (settings, checker);
            const auto start = juce::Time::getMillisecondCounterHiRes();
            h.search (false); while (idFor (h, "AUParametricEQ").isEmpty() && juce::Time::getMillisecondCounterHiRes() - start < 5000) wait (5);
            const auto took = juce::Time::getMillisecondCounterHiRes() - start;
            check (took < 3000, "Apple's Audio Units are in the list at once (ms)", took);
            for (int i = 0; i < 300 && (bool) h.status()["searching"]; ++i) wait (50);
            Live live (p); Live liveMic (mic);
            for (auto* name : { "AUParametricEQ", "AUGraphicEQ", "AUPeakLimiter", "AUMatrixReverb", "AUPitch" })
            {
                const auto e = h.use (PluginHost::playback, idFor (h, name)); wait (400);
                const int d = out.getDelay();
                const bool runs = e.isEmpty() && (bool) h.status()["playback"]["loaded"] && ! out.hasFailed() && out.getLoad() > 0.0f;
                check (runs && p.error (2, 1, d, 4800) == 0, (juce::String (name) + ": runs, the other channels in time (delay)" + (e.isEmpty() ? juce::String() : " " + e)).toRawUTF8(), d);
                if (juce::String (name) == "AUParametricEQ") check (p.error (0, 1, d, 4800) < 0.001, "an equalizer at 0 dB changes next to nothing", p.error (0, 1, d, 4800));
            }
            const auto e = h.use (PluginHost::recording, idFor (h, "AUParametricEQ")); wait (400);
            check (e.isEmpty() && mic.error (0, 1, in.getDelay(), 4800) < 0.001, "and at a microphone with one channel", mic.error (0, 1, in.getDelay(), 4800));
            h.showWindow (PluginHost::playback, true); wait (300);
            check ((bool) h.status()["playback"]["window"], "its window opens", 1);
        }
        settings.deleteRecursively();
    }
   #endif

    void realOne (const juce::File& folder, const juce::File& checker)
    {
        ::setenv ("VSC_TEST_PLUGINS", folder.getFullPathName().toRawUTF8(), 1);
        const auto settings = juce::File::createTempFile ("vsc-plugins"); settings.createDirectory();
        PluginSlot out, in; out.prepare (fs, 256); in.prepare (fs, 256);
        Player p (out, 4, 256), mic (in, 1, 256);
        {
            PluginHost h (out, in); h.open (settings, checker);
            h.search (false); for (int i = 0; i < 300 && (bool) h.status()["searching"]; ++i) wait (50);
            const auto id = idFor (h, "VSC Test Effect");
            check (id.isNotEmpty(), "the search finds the plugin", 1);
            if (id.isEmpty()) { std::printf ("%s\n", juce::JSON::toString (h.found()).toRawUTF8()); return; }
            Live live (p); Live liveMic (mic);
            const auto e1 = h.use (PluginHost::playback, id), e2 = h.use (PluginHost::recording, id);
            check (e1.isEmpty() && e2.isEmpty(), (e1 + e2).isEmpty() ? "it runs in both chains" : (e1 + e2).toRawUTF8(), 0);
            wait (400);
            check (p.error (0, 0.5, 0, 4800) < 1e-5 && p.error (2, 1, 0, 4800) == 0, "real VST3, playback: half the level on channels 1 and 2", p.error (0, 0.5, 0, 4800));
            check (mic.error (0, 0.5, 0, 4800) < 1e-5, "real VST3, microphone with one channel", mic.error (0, 0.5, 0, 4800));
            const auto stored = juce::JSON::parse (settings.getChildFile ("plugins.json"));
            check (stored["playback"]["id"].toString() == id && ! settings.getChildFile ("plugin-starting.txt").loadFileAsString().isEmpty(), "written down, with a note that it is starting", 1);
            const auto answer = h.showWindow (PluginHost::playback, true); wait (200);
            if (juce::Desktop::getInstance().getDisplays().displays.isEmpty())
                check (answer.isNotEmpty() && ! (bool) h.status()["playback"]["window"], "no screen: its window cannot open, and VSC says so", 1);
            else
                check ((bool) h.status()["playback"]["window"], "its window opens", 1);
            h.showWindow (PluginHost::playback, false);
            check (! (bool) h.status()["playback"]["window"], "and closes", 1);
            h.setOn (PluginHost::playback, false); wait (200);
            check (p.error (0, 1, 0, 4800) == 0, "off", p.error (0, 1, 0, 4800));
            h.use (PluginHost::playback, {}); wait (200);
            check (h.status()["playback"]["undo"]["name"].toString() == "VSC Test Effect", "taken out", 1);
            h.undo (PluginHost::playback); wait (300);
            check ((bool) h.status()["playback"]["loaded"] && p.error (0, 1, 0, 4800) == 0, "back with undo, and off as it was", p.error (0, 1, 0, 4800));
            h.setOn (PluginHost::playback, true); wait (200);
            check (p.error (0, 0.5, 0, 4800) < 1e-5, "and heard again", p.error (0, 0.5, 0, 4800));
        }
        double worst = 0; for (int c = 0; c < 4; ++c) worst = std::max (worst, p.click (c));
        check (worst < 0.002, "none of this clicks", worst);
        check (! settings.getChildFile ("plugin-starting.txt").exists(), "no note is left at the end", 0);
        settings.deleteRecursively();
    }

    // The plugin asks for a delay by itself, through the VST3 interface.
    void latencyByItself (const juce::File& folder)
    {
        juce::VST3PluginFormat format; juce::OwnedArray<juce::PluginDescription> found;
        format.findAllTypesForFile (found, folder.getChildFile ("VSC Test Effect.vst3").getFullPathName());
        juce::String e; std::unique_ptr<juce::AudioProcessor> p = format.createInstanceFromDescription (*found[0], fs, 256, e);
        struct L : juce::AudioProcessorListener { std::atomic<bool> late { false };
            void audioProcessorParameterChanged (juce::AudioProcessor*, int, float) override {}
            void audioProcessorChanged (juce::AudioProcessor*, const ChangeDetails& d) override { if (d.latencyChanged) late = true; } } l;
        p->addListener (&l);
        PluginSlot s; s.prepare (fs, 256); PluginSlot::arrange (*p, false); auto* raw = p.get(); s.exchange (std::move (p));
        Player play (s, 4, 256);
        {
            Live live (play); wait (200);
            raw->getParameters()[1]->setValueNotifyingHost (960.0f / 4800.0f);
            for (int i = 0; i < 40 && ! l.late; ++i) wait (25);
            check (l.late, "a new delay is reported while it plays", l.late);
            s.updateDelay(); wait (300);
        }
        check (s.getDelay() == 960 && play.error (0, 0.5, 960, 4800) < 1e-5 && play.error (2, 1, 960, 4800) < 1e-6, "and the other channels follow", s.getDelay());
        check (play.click (2) < 0.002, "without a click on them", play.click (2));
        s.stopped(); auto old = s.exchange (nullptr); old->removeListener (&l);
    }
}

void allocated() noexcept
{
   #if ! JUCE_MAC
    if (! watching) return;                                   // the key does not exist yet
   #endif
    if (pthread_getspecific (audioKey) != nullptr) ++allocations;
}

int main (int argc, char** argv)
{
    std::setvbuf (stdout, nullptr, _IOLBF, 0);                       // also up to a crash
    const juce::ScopedJuceInitialiser_GUI juceIsUp;
   #if JUCE_LINUX
    // JUCE does this for apps. Without a window manager, X11 would end the program for a property that does not exist.
    if (auto* x = dlopen ("libX11.so.6", RTLD_NOW))
        if (auto set = (void* (*) (int (*) (void*, void*))) dlsym (x, "XSetErrorHandler")) set ([] (void*, void*) { return 0; });
   #endif
    watchAllocations();
    inAudio (true); { void* volatile some = std::malloc (1000); std::free (some); } inAudio (false);
    check (allocations > 0, "(an allocation on the audio thread is noticed)", allocations);
    allocations = 0;
    withoutPlugin(); delays(); exchanges(); failure(); channels();
    check (allocations == 0, "none of this asks for memory on the audio thread", allocations);
    if (argc > 2) { const juce::File folder { juce::String::fromUTF8 (argv[1]) }; const juce::File checker { juce::String::fromUTF8 (argv[2]) }; latencyByItself (folder); realOne (folder, checker);
       #if JUCE_MAC
        audioUnits (folder, checker);
       #endif
    }
    std::printf ("note  allocations by real plugins on the audio thread: %d\n", allocations.load());
    std::printf ("\n%s (%d failed)\n", failures == 0 ? "PASS" : "FAIL", failures);
    return failures == 0 ? 0 : 1;
}
