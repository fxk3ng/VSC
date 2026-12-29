#include "AudioUnits.h"
#import <AVFAudio/AVFAudio.h>
#import <AudioToolbox/AudioToolbox.h>

static juce::String fourChars (OSType t)
{
    return juce::String::createStringFromData (std::array<char, 4> { (char) (t >> 24), (char) (t >> 16), (char) (t >> 8), (char) t }.data(), 4);
}

std::vector<AudioUnitInfo> audiounits::all()
{
    std::vector<AudioUnitInfo> list;
    const bool testing = std::getenv ("VSC_TEST_PLUGINS") != nullptr;
    @autoreleasepool
    {
        NSMutableDictionary<NSString*, NSNumber*>* runsHere = [NSMutableDictionary dictionary];   // asked once for each file
        const AudioComponentDescription any {};
        for (AVAudioUnitComponent* c in [AVAudioUnitComponentManager.sharedAudioUnitComponentManager componentsMatchingDescription: any])
        {
            const auto a = c.audioComponentDescription;
            const bool instrument = a.componentType == kAudioUnitType_MusicDevice;
            if (! instrument && a.componentType != kAudioUnitType_Effect && a.componentType != kAudioUnitType_MusicEffect) continue;
            if (testing && a.componentManufacturer != kAudioUnitManufacturer_Apple) continue;

            AudioUnitInfo u;
           #pragma clang diagnostic push
           #pragma clang diagnostic ignored "-Wdeprecated-declarations"
            NSString* const file = c.componentURL.path != nil ? c.componentURL.path : @"";    // no other way to know which file it is
           #pragma clang diagnostic pop
            u.file = juce::String::fromUTF8 (file.UTF8String);
            u.isExtension = (a.componentFlags & kAudioComponentFlag_IsV3AudioUnit) != 0;
            UInt32 version = 0;
            AudioComponentGetVersion (c.audioComponent, &version);
            u.version = version;
            if (! instrument)
            {
                NSNumber* fits = runsHere[file];
                if (fits == nil)
                {
                   #if JUCE_ARM
                    const NSInteger mine = NSBundleExecutableArchitectureARM64;
                   #else
                    const NSInteger mine = NSBundleExecutableArchitectureX86_64;
                   #endif
                    NSArray<NSNumber*>* const made = c.availableArchitectures;
                    runsHere[file] = fits = @(made.count == 0 || [made containsObject: @(mine)]);
                }
                u.runsHere = fits.boolValue;
            }
            auto& d = u.d;
            d.name = d.descriptiveName = juce::String::fromUTF8 (c.name.UTF8String).trim();
            d.manufacturerName = juce::String::fromUTF8 (c.manufacturerName.UTF8String).trim();
            d.pluginFormatName = "AudioUnit";
            d.version = juce::String::fromUTF8 (c.versionString.UTF8String);
            d.isInstrument = instrument;
            // As JUCE writes it; it looks at the part after the slash only.
            d.fileOrIdentifier = prefix + juce::String (instrument ? "Synths/" : "Effects/") + fourChars (a.componentType) + ","
                                 + fourChars (a.componentSubType) + "," + fourChars (a.componentManufacturer);
            d.uniqueId = d.deprecatedUid = (int) (a.componentType ^ a.componentSubType ^ a.componentManufacturer);
            if (d.name.isNotEmpty()) list.push_back (std::move (u));
        }
    }
    return list;
}
