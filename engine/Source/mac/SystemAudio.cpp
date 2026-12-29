#include "SystemAudio.h"
#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <unistd.h>

namespace
{
    AudioObjectPropertyAddress addr (AudioObjectPropertySelector sel,
                                     AudioObjectPropertyScope scope = kAudioObjectPropertyScopeGlobal)
    {
        return { sel, scope, kAudioObjectPropertyElementMain };
    }

    template <typename T>
    std::vector<T> getArray (AudioObjectID obj, AudioObjectPropertyAddress a)
    {
        UInt32 size = 0;
        if (AudioObjectGetPropertyDataSize (obj, &a, 0, nullptr, &size) != noErr || size == 0) return {};
        std::vector<T> v (size / sizeof (T));
        if (AudioObjectGetPropertyData (obj, &a, 0, nullptr, &size, v.data()) != noErr) return {};
        v.resize (size / sizeof (T));
        return v;
    }

    template <typename T>
    T getValue (AudioObjectID obj, AudioObjectPropertyAddress a, T fallback)
    {
        T v = fallback;
        UInt32 size = sizeof (T);
        return AudioObjectGetPropertyData (obj, &a, 0, nullptr, &size, &v) == noErr ? v : fallback;
    }

    std::string getString (AudioObjectID obj, AudioObjectPropertyAddress a)
    {
        CFStringRef s = getValue<CFStringRef> (obj, a, nullptr);
        if (s == nullptr) return {};
        std::string out ((size_t) CFStringGetMaximumSizeForEncoding (CFStringGetLength (s), kCFStringEncodingUTF8) + 1, '\0');
        const bool ok = CFStringGetCString (s, out.data(), (CFIndex) out.size(), kCFStringEncodingUTF8);
        CFRelease (s);
        if (! ok) return {};
        out.resize (std::char_traits<char>::length (out.c_str()));
        return out;
    }
}

namespace systemaudio
{
    std::vector<AudioObjectID> devices()
    {
        return getArray<AudioObjectID> (kAudioObjectSystemObject, addr (kAudioHardwarePropertyDevices));
    }

    std::string name (AudioObjectID d) { return getString (d, addr (kAudioObjectPropertyName)); }
    std::string uid  (AudioObjectID d) { return getString (d, addr (kAudioDevicePropertyDeviceUID)); }

    AudioObjectID deviceForUid (const std::string& wanted)
    {
        if (! wanted.empty())
            for (auto d : devices())
                if (uid (d) == wanted) return d;
        return kAudioObjectUnknown;
    }

    int channels (AudioObjectID d, bool input)
    {
        auto a = addr (kAudioDevicePropertyStreamConfiguration,
                       input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput);
        UInt32 size = 0;
        if (AudioObjectGetPropertyDataSize (d, &a, 0, nullptr, &size) != noErr || size < sizeof (UInt32)) return 0;
        std::vector<uint64_t> block (size / 8 + 1);              // 8-byte alignment
        auto* list = reinterpret_cast<AudioBufferList*> (block.data());
        if (AudioObjectGetPropertyData (d, &a, 0, nullptr, &size, list) != noErr) return 0;
        int n = 0;
        for (UInt32 i = 0; i < list->mNumberBuffers; ++i) n += (int) list->mBuffers[i].mNumberChannels;
        return n;
    }

    std::string channelName (AudioObjectID d, int channel, bool input)
    {
        auto a = addr (kAudioObjectPropertyElementName, input ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput);
        a.mElement = (AudioObjectPropertyElement) channel;
        return AudioObjectHasProperty (d, &a) ? getString (d, a) : std::string();
    }

    bool isAggregate (AudioObjectID d)
    {
        return getValue<UInt32> (d, addr (kAudioDevicePropertyTransportType), 0) == kAudioDeviceTransportTypeAggregate;
    }

    double nominalRate (AudioObjectID d)
    {
        return getValue<Float64> (d, addr (kAudioDevicePropertyNominalSampleRate), 0.0);
    }

    AudioObjectID loopbackDevice()
    {
        AudioObjectID best = kAudioObjectUnknown;
        int bestScore = 0;
        for (auto d : devices())
        {
            const auto n = name (d);
            int score = 0;
            if (n.find ("VSC 16ch") != std::string::npos)     score = 100000;
            else if (n.rfind ("BlackHole", 0) == 0 && ! isAggregate (d))
                score = n == "BlackHole 16ch" ? 10000 : channels (d, false);
            if (score > bestScore) { bestScore = score; best = d; }
        }
        return best;
    }

    const char* loopbackMissing() { return "The virtual device \"VSC 16ch\" is missing. Install the VSC audio driver, or BlackHole 16ch."; }
    void setLoopbackChannels (const std::array<int, 16>&, bool) {}
    std::string usualOutput() { return "BuiltInSpeakerDevice"; }        // it definitely has speakers

    void begin()
    {
        AudioObjectPropertyAddress a { kAudioHardwarePropertySleepingIsAllowed, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
        UInt32 on = 1;
        AudioObjectSetPropertyData (kAudioObjectSystemObject, &a, 0, nullptr, sizeof (on), &on);
    }

    std::string loopbackUid()
    {
        const auto d = loopbackDevice();
        return d != kAudioObjectUnknown ? uid (d) : std::string();
    }

    AudioObjectID defaultOutput (bool alerts)
    {
        return getValue<AudioObjectID> (kAudioObjectSystemObject,
                                        addr (alerts ? kAudioHardwarePropertyDefaultSystemOutputDevice
                                                     : kAudioHardwarePropertyDefaultOutputDevice), 0);
    }

    bool setDefaultOutput (AudioObjectID d, bool alerts)
    {
        auto a = addr (alerts ? kAudioHardwarePropertyDefaultSystemOutputDevice : kAudioHardwarePropertyDefaultOutputDevice);
        return d != kAudioObjectUnknown
            && AudioObjectSetPropertyData (kAudioObjectSystemObject, &a, 0, nullptr, sizeof (d), &d) == noErr;
    }

    bool microphoneInUseByOthers()
    {
        if (__builtin_available (macOS 14.4, *))
        {
            for (auto p : getArray<AudioObjectID> (kAudioObjectSystemObject, addr (kAudioHardwarePropertyProcessObjectList)))
            {
                if (getValue<UInt32> (p, addr (kAudioProcessPropertyIsRunningInput), 0) == 0) continue;
                if (getValue<pid_t> (p, addr (kAudioProcessPropertyPID), 0) == getpid()) continue;
                if (getString (p, addr (kAudioProcessPropertyBundleID)).find ("orespeech") != std::string::npos
                    || getString (p, addr (kAudioProcessPropertyBundleID)).find ("CoreSpeech") != std::string::npos) continue;
                for (auto d : getArray<AudioObjectID> (p, addr (kAudioProcessPropertyDevices, kAudioObjectPropertyScopeInput)))
                    if (getValue<UInt32> (d, addr (kAudioDevicePropertyTransportType), 0) != kAudioDeviceTransportTypeVirtual)
                        return true;
            }
        }
        return false;
    }
}
