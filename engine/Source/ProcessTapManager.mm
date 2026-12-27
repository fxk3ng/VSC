#include "ProcessTapManager.h"
#include "CoreAudioUtil.h"
#include "PeakMeter.h"
#include "TabLevels.h"
#include "StereoRing.h"

#import <AppKit/AppKit.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <map>
#include <set>
#include <thread>
#include <unistd.h>
#include <libproc.h>
#include <vector>

//==============================================================================
namespace
{
    AudioObjectPropertyAddress addr (AudioObjectPropertySelector sel,
                                     AudioObjectPropertyScope scope = kAudioObjectPropertyScopeGlobal)
    {
        return { sel, scope, kAudioObjectPropertyElementMain };
    }

    template <typename T>
    bool getScalar (AudioObjectID obj, AudioObjectPropertySelector sel, T& out)
    {
        auto a = addr (sel);
        UInt32 size = sizeof (T);
        return AudioObjectGetPropertyData (obj, &a, 0, nullptr, &size, &out) == noErr;
    }

    NSString* vscOutputUID()
    {
        const auto uid = coreaudio::loopbackUid();
        return uid.empty() ? nil : [NSString stringWithUTF8String:uid.c_str()];
    }

    std::vector<AudioObjectID> processObjectList()
    {
        std::vector<AudioObjectID> procs;
        auto a = addr (kAudioHardwarePropertyProcessObjectList);
        UInt32 size = 0;
        if (AudioObjectGetPropertyDataSize (kAudioObjectSystemObject, &a, 0, nullptr, &size) != noErr || size == 0)
            return procs;
        procs.resize (size / sizeof (AudioObjectID));
        if (AudioObjectGetPropertyData (kAudioObjectSystemObject, &a, 0, nullptr, &size, procs.data()) != noErr)
            procs.clear();
        return procs;
    }

    int totalChannels (const AudioBufferList* bl)
    {
        int c = 0;
        for (UInt32 b = 0; b < bl->mNumberBuffers; ++b) c += (int) bl->mBuffers[b].mNumberChannels;
        return c;
    }
    float* channelPtr (const AudioBufferList* bl, int globalCh, int& stride, int& frames)
    {
        int c = 0;
        for (UInt32 b = 0; b < bl->mNumberBuffers; ++b)
        {
            const int ch = (int) bl->mBuffers[b].mNumberChannels;
            if (globalCh < c + ch)
            {
                stride = ch;
                frames = ch > 0 ? (int) (bl->mBuffers[b].mDataByteSize / sizeof (float) / (UInt32) ch) : 0;
                return (float*) bl->mBuffers[b].mData + (globalCh - c);
            }
            c += ch;
        }
        stride = 0; frames = 0; return nullptr;
    }

    // NSString -> std::string. UTF8String is nullable, so a bare ternary against a
    // literal trips -Wnullable-to-nonnull-conversion.
    std::string cppString (NSString* s)
    {
        if (s == nil) return {};
        const char* c = s.UTF8String;
        return c != nullptr ? std::string (c) : std::string();
    }

    pid_t parentPid (pid_t pid)
    {
        struct proc_bsdshortinfo info {};
        if (proc_pidinfo (pid, PROC_PIDT_SHORTBSDINFO, 0, &info, sizeof info) != (int) sizeof info)
            return 0;
        return (pid_t) info.pbsi_ppid;
    }

    // Resolve an audio-producing process to the app a user would recognise.
    //
    // Chrome renders audio in "com.google.Chrome.helper" processes, and those are
    // invisible to a naive filter: one has NO NSRunningApplication at all, another
    // is activationPolicy Accessory rather than Regular. Accepting only Regular
    // apps therefore missed Chrome entirely — it never appeared in the mixer even
    // while playing YouTube. Walk up the parent chain instead until we hit the
    // real, dock-visible app (both helpers parent to the main Chrome process).
    NSRunningApplication* owningApp (pid_t pid, pid_t& ownerPid)
    {
        pid_t cur = pid;
        for (int depth = 0; depth < 8 && cur > 1; ++depth)
        {
            NSRunningApplication* ra = [NSRunningApplication runningApplicationWithProcessIdentifier:cur];
            if (ra != nil && ra.bundleIdentifier != nil
                && ra.activationPolicy == NSApplicationActivationPolicyRegular)
                { ownerPid = cur; return ra; }
            cur = parentPid (cur);
        }
        return nil;
    }

    std::string iconPng (NSImage* image)
    {
        if (image == nil) return {};
        @autoreleasepool
        {
            const int px = 48;
            NSBitmapImageRep* rep =
                [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:nullptr
                    pixelsWide:px pixelsHigh:px bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES
                    isPlanar:NO colorSpaceName:NSCalibratedRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
            if (rep == nil) return {};
            NSGraphicsContext* ctx = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
            if (ctx == nil) return {};
            [NSGraphicsContext saveGraphicsState];
            [NSGraphicsContext setCurrentContext:ctx];
            [image drawInRect:NSMakeRect (0, 0, px, px) fromRect:NSZeroRect
                    operation:NSCompositingOperationCopy fraction:1.0];
            [NSGraphicsContext restoreGraphicsState];
            NSData* png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
            if (png == nil) return {};
            return std::string ((const char*) png.bytes, png.length);
        }
    }

}

//==============================================================================
struct ProcessTapManager::Impl
{
    struct Entry
    {
        // One app, potentially SEVERAL audio-producing processes (browsers render
        // audio in helper processes). A single CATapDescription covers them all,
        // so this stays one tap, one ring, one fader — one row in the mixer.
        std::vector<AudioObjectID> processIDs;
        int pid = 0;                                   // owning app's pid = stable public id
        std::string name, icon, bundleId;
        PeakMeter meter;                            // what the user sees
        std::atomic<float> energy { 0.0f };         // mean square, for the tabs of a browser (TabLevels.h)
        float average = 0;                          // IOProc only: the same, but not late
        std::atomic<float> level { 0.0f };          // falls much faster: decides when a master is quiet
        std::atomic<double> heardAt { 0.0 };        // meterClock: last sound, or last time its output ran
        std::atomic<float> gain  { 1.0f };          // user fader
        std::atomic<float> duck  { 1.0f };          // ducking multiplier (1 = none)
        std::atomic<bool>  isTrigger { false };     // master: its audio ducks the slaves
        std::atomic<bool>  isExempt  { false };     // neither master nor slave
        std::atomic<bool>  controlled { false };
        std::atomic<bool>  swapPending { false };   // a tap rebuild is already queued
        int tapChannels = 2;
        AudioObjectID tapID = 0;
        AudioObjectID aggregateID = 0;
        AudioDeviceIOProcID ioProc = nullptr;
        StereoRing ring;                               // producer: this app's tap IOProc
        float lastGain = 1.0f;                         // IOProc only: gain at the end of the last block
        double lastBlock = 0;                          // IOProc only
    };

    bool available = false;
    // Taps are started and torn down on this queue, one after the other, never on
    // a thread that delivers audio: AudioDeviceStop() waits until the IOProc has
    // returned. The IOProcs themselves run on CoreAudio's own real-time threads.
    dispatch_queue_t ctlQueue = nullptr;
    std::atomic<bool> writerRunning { false };         // someone plays what we put in the rings
    std::atomic<bool> shuttingDown { false };
    std::mutex mtx;                                    // guards `entries` (snapshot for getApps)
    std::vector<std::shared_ptr<Entry>> entries;
    std::string lastKey;
    std::map<std::string, std::string> iconCache;      // worker only, by bundle ID
    std::thread worker;
    std::atomic<bool> running { false };

    // The audio thread must never contend with the control thread for this list.
    // It used to try_lock and, on failure, mix NOTHING for that buffer - so a
    // brief lock while one app's fader crossed unity produced a full buffer of
    // silence for EVERY controlled app. That is the cross-app dropout: moving
    // one slider audibly interrupted a different app.
    //
    // The control side keeps the authoritative list under mixMtx and publishes an
    // immutable snapshot; the audio thread reads the current snapshot with a
    // single atomic load and no lock. Snapshots rotate through a small ring and
    // each one keeps its Entries alive, so a reader holding a slightly stale
    // snapshot is still safe. Publishing only happens when an app enters or
    // leaves the mix, i.e. rarely.
    struct MixSnapshot
    {
        std::vector<std::shared_ptr<Entry>> keep;      // owns the entries while live
        std::array<Entry*, 64> ptr {};
        int n = 0;
    };
    static constexpr int kSnapshots = 4;
    MixSnapshot snaps[kSnapshots];
    std::atomic<int> liveSnap { 0 };                   // index the audio thread reads
    int nextSnap = 0;                                  // control side only

    // The one table of app gains, keyed by bundle ID: loaded from disk, kept up to
    // date by every fader move, and what is saved. An app that starts later, or
    // again, gets its gain from here.
    std::mutex savedMtx;
    std::map<std::string, float> savedGains;

    // Cross-app ducking. Masters (triggers) duck every app that is not exempt
    // by `duckLin` while they produce audio (peak above `threshold`), held for
    // `holdMs` after they fall quiet so speech gaps do not pump. The gain change
    // is a smooth ramp, applied via each entry's `duck` multiplier.
    struct DuckConfig
    {
        bool  enabled   = false;
        float duckLin   = 0.1f;    // -20 dB
        float attackMs  = 80.0f;
        float releaseMs = 400.0f;
        float threshold = 0.02f;   // trigger "is making sound" peak level
        float holdMs    = 400.0f;
    };
    std::mutex duckMtx;
    DuckConfig duckCfg;
    std::set<std::string> triggerBundles, exemptBundles;
    struct Browser { double byTabUntil = 0, masterUntil = 0; };
    std::map<std::string, Browser> tabBrowsers;      // by bundle prefix
    std::thread duckWorker;
    double triggerActiveUntil = 0;   // these four under duckMtx

    std::mutex mixMtx;                                 // guards mixList (control side only)
    std::vector<std::shared_ptr<Entry>> mixList;       // controlled apps to mix into the output

    // Call with mixMtx held, from the control queue only.
    void publishMix()
    {
        nextSnap = (nextSnap + 1) % kSnapshots;
        auto& s = snaps[nextSnap];
        s.keep = mixList;
        s.n = (int) std::min (mixList.size(), s.ptr.size());
        for (int i = 0; i < s.n; ++i) s.ptr[(size_t) i] = mixList[(size_t) i].get();
        liveSnap.store (nextSnap, std::memory_order_release);
    }

    Impl()
    {
        if (@available (macOS 14.4, *)) available = std::getenv ("VSC_TEST_NO_AUDIO") == nullptr;
        if (available)
        {
            ctlQueue = dispatch_queue_create ("com.felix.vsc.apptaps.ctl", DISPATCH_QUEUE_SERIAL);
            running = true;
            worker = std::thread ([this] {
                while (running.load()) { rebuild(); std::this_thread::sleep_for (std::chrono::milliseconds (1500)); }
            });
            duckWorker = std::thread ([this] {
                while (running.load()) { duckTick(); std::this_thread::sleep_for (std::chrono::milliseconds (16)); }
            });
        }
    }

    ~Impl() { shutdown(); }

    // Deterministic teardown. Safe to call twice, and safe to call while audio is
    // playing — which is the point: the old destructor tore taps down via
    // dispatch_sync onto the IOProc queue and deadlocked the main thread on quit.
    void shutdown()
    {
        if (shuttingDown.exchange (true)) return;      // idempotent

        // 1. Stop enumerating so no new taps are created behind us.
        running = false;
        if (worker.joinable()) worker.join();
        if (duckWorker.joinable()) duckWorker.join();

        // 2. Stop the audio thread pulling from the rings before anything is freed.
        { std::lock_guard<std::mutex> lk (mixMtx); mixList.clear(); publishMix(); }

        // 3. Take ownership of the entries away from getApps()/setGain().
        std::vector<std::shared_ptr<Entry>> all;
        { std::lock_guard<std::mutex> lk (mtx); all.swap (entries); lastKey.clear(); }

        // 4. Tear the taps down on the CONTROL queue (never an audio thread), and
        //    wait for it — this also flushes any start/teardown blocks already queued.
        if (ctlQueue != nullptr)
            dispatch_sync (ctlQueue, ^{ for (auto& e : all) teardownTap (*e); });

        ctlQueue = nullptr;
    }

    // ---- tap lifecycle (on `queue`) -----------------------------------------
    void teardownTap (Entry& e)
    {
        if (e.aggregateID != 0)
        {
            if (e.ioProc != nullptr)
            {
                AudioDeviceStop (e.aggregateID, e.ioProc);
                AudioDeviceDestroyIOProcID (e.aggregateID, e.ioProc);
            }
            AudioHardwareDestroyAggregateDevice (e.aggregateID);
        }
        if (@available (macOS 14.4, *))
            if (e.tapID != 0) AudioHardwareDestroyProcessTap (e.tapID);
        e.tapID = 0; e.aggregateID = 0; e.ioProc = nullptr;
    }

    // Switch an existing tap between muted-when-tapped and unmuted WITHOUT
    // rebuilding it. The rebuild path destroys and recreates a tap and an
    // aggregate device, and that forces a global CoreAudio reconfiguration which
    // glitches every stream on the machine - so moving one app's fader dropped
    // audio in a completely different app. The SDK documents this property as
    // settable on a live tap ("can be used to modify and set the description of
    // an existing tap"), which changes nothing outside this tap.
    bool setTapMute (Entry& e, bool muted)
    {
        if (e.tapID == 0) return false;
        if (@available (macOS 14.2, *))
        {
            auto a = addr (kAudioTapPropertyDescription);
            CFTypeRef ref = nullptr;
            UInt32 sz = sizeof (ref);
            if (AudioObjectGetPropertyData (e.tapID, &a, 0, nullptr, &sz, &ref) != noErr || ref == nullptr)
                return false;
            CATapDescription* desc = (__bridge_transfer CATapDescription*) ref;   // +1 from CoreAudio
            desc.muteBehavior = muted ? CATapMutedWhenTapped : CATapUnmuted;
            const void* p = (__bridge const void*) desc;
            return AudioObjectSetPropertyData (e.tapID, &a, 0, nullptr, (UInt32) sizeof (p), &p) == noErr;
        }
        return false;
    }

    void startTap (const std::shared_ptr<Entry>& e)
    {
        if (! available) return;
        if (shuttingDown.load()) return;   // a late setGain must not resurrect a tap
        if (@available (macOS 14.4, *))
        {
            const bool ctrl = e->controlled.load();
            // Tap VSC's native stream directly (no mixdown), for BOTH metering and the
            // audio path. A stereo MIXDOWN of a >2-channel app AVERAGES its N channels
            // into 2 (e.g. 16ch → ÷8 = −18 dB), so a signal on a single channel collapses
            // — and it would make the meter read −18 dB low at unity yet jump up the moment
            // the app is controlled (native tap). The native tap's format matches VSC's
            // 16ch, capturing every channel at full level, which we fold to stereo by
            // SUMMING (not averaging) in the IOProc below. Fall back to a stereo mixdown
            // only if VSC can't be found.
            NSMutableArray* procs = [NSMutableArray array];
            for (auto p : e->processIDs) [procs addObject:@(p)];
            if (procs.count == 0) return;

            CATapDescription* desc = nil;
            NSString* vsc = vscOutputUID();
            if (vsc != nil)
                desc = [[CATapDescription alloc] initWithProcesses:procs
                                                      andDeviceUID:vsc withStream:0];
            if (desc == nil)
                desc = [[CATapDescription alloc] initStereoMixdownOfProcesses:procs];
            if (desc == nil) return;
            desc.name = @"VSC app tap";
            [desc setPrivate:YES];
            desc.muteBehavior = ctrl ? CATapMutedWhenTapped : CATapUnmuted;

            AudioObjectID tap = 0;
            if (AudioHardwareCreateProcessTap (desc, &tap) != noErr || tap == 0) return;
            e->tapID = tap;

            AudioStreamBasicDescription fmt {};
            UInt32 fsz = sizeof (fmt);
            auto fa = addr (kAudioTapPropertyFormat);
            if (AudioObjectGetPropertyData (tap, &fa, 0, nullptr, &fsz, &fmt) == noErr && fmt.mChannelsPerFrame > 0)
                e->tapChannels = (int) fmt.mChannelsPerFrame;

            NSString* aggUID = [[NSUUID UUID] UUIDString];
            NSString* clockUID = vscOutputUID();
            NSMutableDictionary* aggDesc = [@{
                @(kAudioAggregateDeviceNameKey):         @"VSC App Tap",
                @(kAudioAggregateDeviceUIDKey):          aggUID,
                @(kAudioAggregateDeviceIsPrivateKey):    @YES,
                @(kAudioAggregateDeviceIsStackedKey):    @NO,
                @(kAudioAggregateDeviceTapAutoStartKey): @YES,
                @(kAudioAggregateDeviceTapListKey): @[ @{
                    @(kAudioSubTapUIDKey):               desc.UUID.UUIDString,
                    @(kAudioSubTapDriftCompensationKey): @YES } ],
            } mutableCopy];
            if (clockUID != nil) aggDesc[@(kAudioAggregateDeviceMainSubDeviceKey)] = clockUID;
            // Clock the tap to VSC (master only) so it runs at the same rate as the
            // JUCE VSC writer that drains the ring — otherwise the ring underruns
            // and the level collapses. Done unconditionally, not just for
            // controlled apps: the aggregate then never needs rebuilding when an
            // app enters or leaves the mix, which is what caused audible glitches
            // across unrelated apps.
            AudioObjectID agg = 0;
            if (AudioHardwareCreateAggregateDevice ((__bridge CFDictionaryRef) aggDesc, &agg) != noErr || agg == 0)
                { teardownTap (*e); return; }
            e->aggregateID = agg;

            Entry* raw = e.get();
            AudioDeviceIOProcID proc = nullptr;
            OSStatus st = AudioDeviceCreateIOProcIDWithBlock (&proc, agg, nullptr,
                ^(const AudioTimeStamp*, const AudioBufferList* in, const AudioTimeStamp*,
                  AudioBufferList*, const AudioTimeStamp*)
                {
                    if (in == nullptr) return;
                    const int inCh = totalChannels (in);
                    const int tapCh = raw->tapChannels;
                    const int tap0 = inCh - tapCh;
                    if (tap0 < 0 || tapCh < 1) return;

                    // Gather every tap channel's pointer/stride once.
                    const int nc = std::min (tapCh, 64);
                    const float* cp[64]; int cst[64]; int frames = 0;
                    for (int c = 0; c < nc; ++c)
                    {
                        int cs = 0, fr = 0;
                        cp[c] = channelPtr (in, tap0 + c, cs, fr);
                        cst[c] = cs; frames = std::max (frames, fr);
                    }

                    // Fold native channels to stereo by SUMMING (even idx → L, odd → R)
                    // at full level — a single-channel source keeps its level (a stereo
                    // mixdown would divide by channels/2). Apply the fader gain here so the
                    // meter is POST-gain: it reflects exactly what this app passes into VSC
                    // (drops when attenuating, rises when boosting), consistent whether or
                    // not the app is currently controlled.
                    const float target = raw->gain.load (std::memory_order_relaxed)
                                       * raw->duck.load (std::memory_order_relaxed);
                    const float step = frames > 0 ? (target - raw->lastGain) / (float) frames : 0.0f;
                    const bool feed = raw->controlled.load (std::memory_order_relaxed);
                    float g = raw->lastGain;
                    raw->lastGain = target;
                    constexpr int kChunk = 512;
                    float mixL[kChunk], mixR[kChunk];
                    float peak = 0.0f, sum = 0.0f;
                    for (int start = 0; start < frames; start += kChunk)
                    {
                        const int nf = std::min (kChunk, frames - start);
                        for (int f = 0; f < nf; ++f)
                        {
                            float sl = 0.0f, sr = 0.0f;
                            for (int c = 0; c < nc; ++c)
                            {
                                if (! cp[c]) continue;
                                const float v = cp[c][(start + f) * cst[c]];
                                if (c & 1) sr += v; else sl += v;
                            }
                            g += step;                         // no steps in the gain
                            sl *= g; sr *= g;
                            mixL[f] = sl; mixR[f] = sr;
                            peak = std::max (peak, std::max (std::fabs (sl), std::fabs (sr)));
                            sum += sl * sl + sr * sr;
                        }
                        if (feed) raw->ring.push (mixL, mixR, nf); // gain is already applied
                    }

                    const double now = meterClock(), dt = std::clamp (now - raw->lastBlock, 0.0, 0.25);
                    raw->lastBlock = now;
                    raw->meter.push (peak, now);
                    if (peak > 1.0e-4f) raw->heardAt.store (now, std::memory_order_relaxed);
                    const float square = frames > 0 ? sum / (2.0f * (float) frames) : 0.0f, late = raw->energy.load (std::memory_order_relaxed);
                    raw->average += (square - raw->average) * (1.0f - std::exp ((float) -dt / tablevels::averageSeconds));
                    if (raw->average < 1.0e-10f) raw->average = 0;
                    raw->energy.store (late + (raw->average - late) * (1.0f - std::exp ((float) -dt / tablevels::reportSeconds)), std::memory_order_relaxed);
                    const float held = raw->level.load (std::memory_order_relaxed) * (float) std::exp (-dt / 0.066);
                    raw->level.store (std::max (peak, held > PeakMeter::nothing ? held : 0.0f), std::memory_order_relaxed);
                });
            if (st != noErr || proc == nullptr) { teardownTap (*e); return; }
            e->ioProc = proc;
            if (AudioDeviceStart (agg, proc) != noErr) { teardownTap (*e); return; }
        }
    }

    void setMixed (const std::shared_ptr<Entry>& e, bool on)
    {
        std::lock_guard<std::mutex> lk (mixMtx);
        auto it = std::find (mixList.begin(), mixList.end(), e);
        const bool present = it != mixList.end();
        if (on == present) return;                     // no change, no republish
        if (on) mixList.push_back (e); else mixList.erase (it);
        publishMix();
    }

    // ---- enumeration (worker thread) ----------------------------------------
    void rebuild()
    {
        if (! available) return;

        // Group every audio-producing process under the app that owns it, so a
        // browser's helper processes collapse into a single row with one fader.
        struct Group { std::vector<AudioObjectID> objs; std::string name, icon, bundleId; bool runs = false; };
        std::map<pid_t, Group> byOwner;
        @autoreleasepool
        {
            for (auto obj : processObjectList())
            {
                pid_t pid = 0;
                if (! getScalar (obj, kAudioProcessPropertyPID, pid) || pid <= 0) continue;
                if (pid == getpid()) continue;
                CFStringRef bundleRef = nullptr;
                if (! getScalar (obj, kAudioProcessPropertyBundleID, bundleRef) || bundleRef == nullptr) continue;
                CFRelease (bundleRef);

                pid_t owner = 0;
                NSRunningApplication* ra = owningApp (pid, owner);
                if (ra == nil) continue;

                auto& g = byOwner[owner];
                if (g.objs.empty())
                {
                    g.name     = ra.localizedName != nil ? cppString (ra.localizedName) : "App";
                    g.bundleId = cppString (ra.bundleIdentifier);
                    auto& icon = iconCache[g.bundleId];        // drawing it takes a while
                    if (icon.empty()) icon = iconPng (ra.icon);
                    g.icon = icon;
                }
                g.objs.push_back (obj);
                UInt32 runs = 0;
                g.runs = g.runs || (getScalar (obj, kAudioProcessPropertyIsRunningOutput, runs) && runs != 0);
            }
        }
        for (auto& kv : byOwner) std::sort (kv.second.objs.begin(), kv.second.objs.end());

        std::string key;
        for (auto& kv : byOwner)
        {
            key += std::to_string (kv.first) + ":";
            for (auto o : kv.second.objs) key += std::to_string (o) + ",";
            key += ";";
        }
        // An app is in the list as soon as it has opened the audio system, which many do
        // that never play. Its output running is what tells the others apart.
        auto noteUse = [&byOwner] (const std::vector<std::shared_ptr<Entry>>& es)
        {
            for (auto& e : es)
                if (auto it = byOwner.find ((pid_t) e->pid); it != byOwner.end() && it->second.runs) e->heardAt.store (meterClock());
        };
        if (key == lastKey)
        {
            std::lock_guard<std::mutex> lk (mtx);
            return noteUse (entries);
        }

        // Reuse an app's entry when its process set is unchanged: that keeps its
        // tap running and its fader where the user put it. Rebuilding everything
        // on any change would reset every gain to 0 dB and re-tap every app each
        // time one starts or stops audio — very visible with Chrome, whose helper
        // processes come and go as tabs open and close.
        std::vector<std::shared_ptr<Entry>> prev;
        { std::lock_guard<std::mutex> lk (mtx); prev = entries; }

        std::vector<std::shared_ptr<Entry>> next, retired, fresh;
        for (auto& kv : byOwner)
        {
            const auto owner = kv.first;
            auto& g = kv.second;

            std::shared_ptr<Entry> reuse;
            for (auto& p : prev)
                if (p->pid == (int) owner && p->processIDs == g.objs) { reuse = p; break; }
            if (reuse != nullptr) { next.push_back (reuse); continue; }

            auto e = std::make_shared<Entry>();
            e->pid = (int) owner;
            e->processIDs = g.objs;
            e->name = g.name; e->icon = g.icon; e->bundleId = g.bundleId;
            { std::lock_guard<std::mutex> lk (duckMtx);
              e->isTrigger.store (triggerBundles.count (e->bundleId) > 0);
              e->isExempt.store (exemptBundles.count (e->bundleId) > 0); }
            // Carry the fader across a process-set change — a new tab spawning a
            // helper must not silently reset that app to 0 dB.
            bool carried = false;
            for (auto& p : prev)
                if (p->pid == (int) owner)
                {
                    e->gain.store (p->gain.load());
                    e->heardAt.store (p->heardAt.load());
                    e->controlled.store (p->controlled.load());
                    carried = true;
                    break;
                }
            if (! carried)
            {
                // First sighting this session: restore what this app was left at.
                std::lock_guard<std::mutex> lk (savedMtx);
                auto sg = savedGains.find (e->bundleId);
                if (sg != savedGains.end() && std::fabs (sg->second - 1.0f) > 0.005f)
                {
                    e->gain.store (sg->second);
                    e->controlled.store (writerRunning.load());
                }
            }
            next.push_back (e);
            fresh.push_back (e);
        }
        for (auto& p : prev)
            if (std::find (next.begin(), next.end(), p) == next.end())
                retired.push_back (p);

        noteUse (next);
        { std::lock_guard<std::mutex> lk (mtx); entries = next; lastKey = key; }

        dispatch_async (ctlQueue, ^{
            for (auto& e : retired) { setMixed (e, false); teardownTap (*e); }
            for (auto& e : fresh)
            {
                startTap (e);
                if (e->controlled.load()) setMixed (e, true);
            }
        });
    }

    void duckTick()
    {
        const double now = CFAbsoluteTimeGetCurrent();
        DuckConfig cfg;
        std::vector<std::string> byTab;
        {
            std::lock_guard<std::mutex> lk (duckMtx);
            cfg = duckCfg;
            for (auto& b : tabBrowsers) if (now < b.second.byTabUntil) byTab.push_back (b.first);
        }
        auto runsByTab = [&byTab] (const Entry& e)
        {
            return std::any_of (byTab.begin(), byTab.end(), [&e] (auto& p) { return e.bundleId.rfind (p, 0) == 0; });
        };

        std::vector<std::shared_ptr<Entry>> es;
        { std::lock_guard<std::mutex> lk (mtx); es = entries; }

        bool anyTrigger = false;
        for (auto& e : es)
            if (e->isTrigger.load() && e->level.load() > cfg.threshold && ! runsByTab (*e)) { anyTrigger = true; break; }
        if (anyTrigger) { std::lock_guard<std::mutex> lk (duckMtx); triggerActiveUntil = now + (double) cfg.holdMs / 1000.0; }
        const bool ducking = isDucking();

        constexpr float dt = 0.016f;   // ~60 Hz tick
        const float aCoef = 1.0f - std::exp (-dt / (std::max (1.0f, cfg.attackMs)  / 1000.0f));
        const float rCoef = 1.0f - std::exp (-dt / (std::max (1.0f, cfg.releaseMs) / 1000.0f));

        for (auto& e : es)
        {
            // Only slaves are ducked, and nothing when the feature is off (target
            // 1.0 then ramps everything smoothly back to unity).
            const float targetDuck = ducking && ! e->isTrigger.load() && ! e->isExempt.load() && ! runsByTab (*e)
                                       ? cfg.duckLin : 1.0f;
            const float cur = e->duck.load();
            if (std::fabs (cur - targetDuck) > 0.0005f)
            {
                const float coef = targetDuck < cur ? aCoef : rCoef;   // down=attack, up=release
                float next = cur + (targetDuck - cur) * coef;
                if (std::fabs (next - targetDuck) < 0.001f) next = targetDuck;
                e->duck.store (next);
                applyControl (e);
            }
        }
    }

    bool isDucking()
    {
        const double now = CFAbsoluteTimeGetCurrent();
        std::lock_guard<std::mutex> lk (duckMtx);
        bool on = now < triggerActiveUntil;
        for (auto& b : tabBrowsers) on = on || now < b.second.masterUntil;
        return on && duckCfg.enabled;
    }

    void reportBrowser (const std::string& prefix, bool byTab, bool masterPlays)
    {
        const double now = CFAbsoluteTimeGetCurrent();
        std::lock_guard<std::mutex> lk (duckMtx);
        auto& b = tabBrowsers[prefix];
        b.byTabUntil = byTab ? now + 4.0 : 0.0;              // as long as the UI shows its tabs
        if (masterPlays) b.masterUntil = now + (double) duckCfg.holdMs / 1000.0;
    }

    // ---- API ----------------------------------------------------------------
    std::vector<App> getApps()
    {
        const double now = meterClock();
        std::lock_guard<std::mutex> lk (mtx);
        std::vector<App> out;
        for (auto& e : entries)
        {
            const double heard = e->heardAt.load (std::memory_order_relaxed);
            const float gain = e->gain.load (std::memory_order_relaxed);
            out.push_back ({ (uint32_t) e->pid, e->pid, e->name, ! e->icon.empty(), e->bundleId, e->meter.read (now), gain,
                             e->energy.load (std::memory_order_relaxed), gain * e->duck.load (std::memory_order_relaxed),
                             heard > 0 && now - heard < App::keepSeconds });
        }
        return out;
    }

    std::string getIcon (uint32_t id)
    {
        std::lock_guard<std::mutex> lk (mtx);
        for (auto& e : entries)
            if ((uint32_t) e->pid == id) return e->icon;
        return {};
    }

    std::vector<std::pair<std::string, float>> getGainsByBundle()
    {
        std::lock_guard<std::mutex> lk (savedMtx);
        return { savedGains.begin(), savedGains.end() };       // running or not
    }

    void setWriterRunning (bool on)
    {
        if (writerRunning.exchange (on) == on) return;
        std::vector<std::shared_ptr<Entry>> es;
        { std::lock_guard<std::mutex> lk (mtx); es = entries; }
        for (auto& e : es) applyControl (e);
    }

    void setDuckConfig (bool enabled, float db, float attackMs, float releaseMs,
                        float threshold, const std::vector<std::string>& triggers,
                        const std::vector<std::string>& exempt)
    {
        auto clamp = [] (float v, float lo, float hi, float dflt) { return std::isfinite (v) ? std::min (hi, std::max (lo, v)) : dflt; };
        db        = clamp (db, 0.0f, 60.0f, 20.0f);
        attackMs  = clamp (attackMs, 1.0f, 5000.0f, 80.0f);
        releaseMs = clamp (releaseMs, 1.0f, 10000.0f, 400.0f);
        std::set<std::string> tb (triggers.begin(), triggers.end()), xb (exempt.begin(), exempt.end());
        {
            std::lock_guard<std::mutex> lk (duckMtx);
            duckCfg.enabled   = enabled;
            duckCfg.duckLin   = std::pow (10.0f, -std::fabs (db) / 20.0f);
            duckCfg.attackMs  = attackMs;
            duckCfg.releaseMs = releaseMs;
            if (threshold > 0.0f) duckCfg.threshold = threshold;
            triggerBundles = tb;
            exemptBundles = xb;
        }
        // Re-tag existing entries so a change takes effect without waiting for
        // the next enumeration pass.
        std::lock_guard<std::mutex> lk (mtx);
        for (auto& e : entries)
        {
            e->isTrigger.store (tb.count (e->bundleId) > 0);
            e->isExempt.store (xb.count (e->bundleId) > 0);
        }
    }

    void getDuckConfig (bool& enabled, float& db, float& attackMs, float& releaseMs,
                        float& threshold, std::vector<std::string>& triggers, std::vector<std::string>& exempt)
    {
        std::lock_guard<std::mutex> lk (duckMtx);
        enabled   = duckCfg.enabled;
        db        = -20.0f * std::log10 (std::max (1e-4f, duckCfg.duckLin));
        attackMs  = duckCfg.attackMs;
        releaseMs = duckCfg.releaseMs;
        threshold = duckCfg.threshold;
        triggers.assign (triggerBundles.begin(), triggerBundles.end());
        exempt.assign (exemptBundles.begin(), exemptBundles.end());
    }

    void applyGainsByBundle (const std::vector<std::pair<std::string, float>>& g)
    {
        std::map<std::string, float> m;
        for (auto& kv : g) m[kv.first] = kv.second;
        { std::lock_guard<std::mutex> lk (savedMtx); savedGains = m; for (auto& kv : savedGains) kv.second = safeGain (kv.second); }   // future apps

        std::vector<std::pair<uint32_t, float>> apply;
        {
            std::lock_guard<std::mutex> lk (mtx);
            for (auto& e : entries)
                if (! e->bundleId.empty())
                {
                    auto it = m.find (e->bundleId);
                    apply.emplace_back ((uint32_t) e->pid, it != m.end() ? it->second : 1.0f);
                }
        }
        for (auto& kv : apply) setGain (kv.first, kv.second);
    }

    void setSavedGains (const std::vector<std::pair<std::string, float>>& g)
    {
        {
            std::lock_guard<std::mutex> lk (savedMtx);
            savedGains.clear();
            for (auto& kv : g) savedGains[kv.first] = safeGain (kv.second);
        }

        // Apply to apps that are ALREADY here. Enumeration starts with the audio
        // engine, well before the control server has read the state file, so by
        // now most apps exist at unity and would never see a creation-time
        // restore. Apps that appear later are handled in rebuild().
        std::vector<std::pair<uint32_t, float>> apply;
        {
            std::lock_guard<std::mutex> lk (mtx);
            for (auto& e : entries)
            {
                if (e->bundleId.empty()) continue;
                if (std::fabs (e->gain.load() - 1.0f) > 0.005f) continue;   // user already set it
                for (auto& kv : g)
                    if (kv.first == e->bundleId && std::fabs (kv.second - 1.0f) > 0.005f)
                        { apply.emplace_back ((uint32_t) e->pid, kv.second); break; }
            }
        }
        for (auto& kv : apply) setGain (kv.first, kv.second);
    }

    // An app is "controlled" (muted from its own output and re-injected through
    // VSC at gain*duck) whenever either its fader is off unity OR ducking is
    // pulling it down. Hysteresis on both, so a value hovering at a boundary does
    // not thrash the tap. Safe to call from any thread; the tap change is
    // coalesced onto ctlQueue.
    void applyControl (const std::shared_ptr<Entry>& e)
    {
        const bool cur  = e->controlled.load();
        const float goff = std::fabs (e->gain.load() - 1.0f);
        const float doff = 1.0f - e->duck.load();
        const bool want = writerRunning.load()                 // never mute an app nobody replaces
                          && (cur ? (goff > 0.005f || doff > 0.005f)
                                  : (goff > 0.02f  || doff > 0.02f));
        if (want == cur) return;

        e->controlled.store (want);
        if (! e->swapPending.exchange (true))
        {
            auto ent = e;
            dispatch_async (ctlQueue, ^{
                ent->swapPending.store (false);
                const bool ctrl = ent->controlled.load();

                if (! ctrl) setMixed (ent, false);   // stop re-injecting first
                if (ctrl) ent->ring.restart();       // fresh cushion before we mute it

                if (! setTapMute (*ent, ctrl))
                {
                    setMixed (ent, false);
                    teardownTap (*ent);
                    ent->ring.restart();
                    startTap (ent);
                }
                if (ctrl) setMixed (ent, true);
            });
        }
    }

    // 0 .. +6 dB, the fader's range. Every gain passes through here, whether it
    // comes from the UI, a scene, a profile or an edited file.
    static float safeGain (float g) { return std::isfinite (g) ? std::min (2.0f, std::max (0.0f, g)) : 1.0f; }

    void setGain (uint32_t id, float gain)
    {
        gain = safeGain (gain);
        std::shared_ptr<Entry> target;
        {
            std::lock_guard<std::mutex> lk (mtx);
            for (auto& e : entries) if ((uint32_t) e->pid == id) { target = e; break; }
        }
        if (! target) return;
        target->gain.store (gain, std::memory_order_relaxed);
        if (! target->bundleId.empty())
        {
            std::lock_guard<std::mutex> lk (savedMtx);
            savedGains[target->bundleId] = gain;
        }
        applyControl (target);
    }

    void mixInto (float* left, float* right, int n) noexcept
    {
        // Lock-free: one acquire load, then straight into the rings.
        const auto& s = snaps[(size_t) liveSnap.load (std::memory_order_acquire)];
        for (int i = 0; i < s.n; ++i) s.ptr[(size_t) i]->ring.popAdd (left, right, n);
    }
};

//==============================================================================
ProcessTapManager::ProcessTapManager() : impl (std::make_unique<Impl>()) {}
ProcessTapManager::~ProcessTapManager() = default;
bool ProcessTapManager::isAvailable() const                     { return impl->available; }
void ProcessTapManager::refresh()                               { /* driven by the worker thread */ }
std::vector<ProcessTapManager::App> ProcessTapManager::getApps() { return impl->getApps(); }
std::string ProcessTapManager::getIcon (uint32_t id) { return impl->getIcon (id); }
void ProcessTapManager::setGain (uint32_t id, float gain)       { impl->setGain (id, gain); }
void ProcessTapManager::setWriterRunning (bool on)              { impl->setWriterRunning (on); }
void ProcessTapManager::shutdown()                              { impl->shutdown(); }
std::vector<std::pair<std::string, float>> ProcessTapManager::getGainsByBundle()
                                                                { return impl->getGainsByBundle(); }
void ProcessTapManager::setSavedGains (const std::vector<std::pair<std::string, float>>& g)
                                                                { impl->setSavedGains (g); }
void ProcessTapManager::applyGainsByBundle (const std::vector<std::pair<std::string, float>>& g)
                                                                { impl->applyGainsByBundle (g); }
void ProcessTapManager::setDucking (const DuckSettings& s)
{
    impl->setDuckConfig (s.enabled, s.db, s.attackMs, s.releaseMs, s.threshold, s.triggers, s.exempt);
}
ProcessTapManager::DuckSettings ProcessTapManager::getDucking()
{
    DuckSettings s;
    impl->getDuckConfig (s.enabled, s.db, s.attackMs, s.releaseMs, s.threshold, s.triggers, s.exempt);
    return s;
}
void ProcessTapManager::reportBrowser (const std::string& p, bool byTab, bool plays) { impl->reportBrowser (p, byTab, plays); }
bool ProcessTapManager::isDucking()                             { return impl->isDucking(); }
void ProcessTapManager::mixInto (float* l, float* r, int n) noexcept { impl->mixInto (l, r, n); }
