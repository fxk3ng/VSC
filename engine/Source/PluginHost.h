#pragma once

#include <array>
#include <atomic>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <thread>
#if __APPLE__
 #include <sys/xattr.h>
#endif
#include <juce_audio_processors/juce_audio_processors.h>
#include "AudioUnits.h"
#include "PluginSlot.h"

//==============================================================================
// PluginHost — finds the VST3 plugins and Audio Units of this Mac and runs one in the
// playback and one in the recording. The sound itself is the business of PluginSlot.
//
// A plugin is code by somebody else that runs inside this app, and all sound of the
// Mac runs through this app. So, before a plugin gets in:
//   * Searching happens in a separate program (vsc-plugin-check), one plugin at a
//     time. One that crashes or hangs there ends up in the list of problems. Audio
//     Units need no such search, macOS has a list of them (AudioUnits.h).
//   * The first time a plugin is chosen, and after an update of it, that program
//     also runs it with some noise.
//   * While a plugin starts, and for half a minute after, a note says so. If VSC
//     finds that note at its start, it was not able to remove it, and leaves this
//     plugin out until the user tries it again.
// If a plugin crashes later, VSC goes down with it, and OutputGuard gives the Mac its
// own output back.
//
// Only plugins that a search has found can be chosen, never a path from outside.
//
// Files, next to the other settings: plugins.json (what is in use, and the settings
// of every plugin that ever was), plugins-found.json (can be deleted at any time).
//==============================================================================
class PluginHost : private juce::Timer,
                   private juce::AudioProcessorListener
{
public:
    enum Chain { playback = 0, recording = 1 };
    static constexpr const char* names[] = { "playback", "recording" };

    PluginHost (PluginSlot& playbackSlot, PluginSlot& recordingSlot);
    ~PluginHost() override;

    // At launch: open() reads the files, restore() starts the plugins that were in use,
    // in the background. shutdown() before the app quits. All on the message thread.
    void open (const juce::File& folder, const juce::File& checkProgram);
    void restore();
    void shutdown();

    // Any thread. Nothing here may be called with a lock that the message thread takes.
    juce::var status() const;
    juce::var found() const;
    void search (bool alsoFailed);                            // in the background
    juce::String use (Chain, const juce::String& id);         // "" takes it out. Returns an error or ""
    juce::String undo (Chain);                                // the plugin that was there before the last use()
    juce::String showWindow (Chain, bool show);
    void setChannels (Chain, int first, int count);
    void setOn (Chain, bool);                                 // this one never waits

    // The switch, as each output keeps it: { id, on }. Applied only if it is about the
    // plugin that is in use now.
    juce::var switchToVar (Chain) const;
    void applySwitch (Chain, const juce::var&);

    // Stays the same when the plugin is updated or moved to the other folder.
    static juce::String idOf (const juce::PluginDescription& d) { return d.name + "-" + juce::String::toHexString (d.uniqueId); }

    // macOS holds back a downloaded file if it does not know the maker. What to say if
    // such a file does not load; "" for any other. "Open Anyway" in the System Settings is
    // no way out: it opens the file like a document, finds no app for it (error -10814),
    // and remembers nothing. Seen on macOS 27.0.1.
    static juce::String blockedText (const juce::String& path)
    {
       #if JUCE_MAC
        // Tests use another name: with the real one macOS would ask the user about them.
        const char* const other = std::getenv ("VSC_TEST_QUARANTINE");
        if (::getxattr (path.toRawUTF8(), other != nullptr ? other : "com.apple.quarantine", nullptr, 0, 0, 0) <= 0) return {};
        return "macOS blocks it, because it was downloaded and Apple does not know its maker. \"Open Anyway\" in System Settings does not help with plugins. "
               "If you trust it, enter this in Terminal, then search again: xattr -dr com.apple.quarantine \"" + path + "\"";
       #else
        juce::ignoreUnused (path);
        return {};
       #endif
    }

private:
    // One file with the plugins in it, as the last search left it.
    struct Bundle
    {
        juce::int64 changed = 0;                              // for an Audio Unit its version
        juce::String problem;
        juce::String component;                               // for an Audio Unit the file it is in
        juce::OwnedArray<juce::PluginDescription> plugins;
        juce::StringArray tried;                              // ids that passed the test run
    };
    struct Use
    {
        juce::String id, name, maker, problem;                // problem: why it is not running
        bool on = true, loaded = false, canUndo = false;
        int first = 0, count = 2;
        juce::String before;                                  // for undo; "" is "none"
        bool beforeOn = true;
    };
    class Window;

    static juce::int64 changeTime (const juce::File&);
    static juce::StringArray filesToSearch();
    void readAudioUnits();
    juce::int64 versionOf (const juce::String& pathOrId) const;

    void timerCallback() override;
    void audioProcessorParameterChanged (juce::AudioProcessor*, int, float) override { dirty = true; }
    void audioProcessorChanged (juce::AudioProcessor*, const ChangeDetails& d) override
    {
        dirty = true;
        if (d.latencyChanged) delayChanged = true;
    }

    void runSearch (bool alsoFailed);
    juce::String check (const juce::String& path, const juce::String& pluginId, juce::XmlElement* answer);
    bool find (const juce::String& id, juce::PluginDescription&) const;
    juce::String testRun (const juce::String& id);
    juce::String useNow (Chain, const juce::String& id, bool on = true);                   // on: if it is another one than now
    juce::String change (Chain, const juce::String& id, const juce::PluginDescription&, bool on);   // message thread
    void keepSettings();                                      // message thread: asks the plugins for them
    void writeFound() const;
    void writeUse();
    void note (const juce::String& text);

    std::array<PluginSlot*, 2> slots;
    juce::AudioPluginFormatManager formats;
    juce::File folder, checker;

    // Message thread only.
    std::array<juce::AudioProcessor*, 2> live {};             // owned by the slot
    std::array<std::unique_ptr<Window>, 2> windows;
    juce::uint32 lastKept = 0, noteSince = 0;
    std::atomic<bool> dirty { false }, delayChanged { false }, useChanged { false };
    std::array<std::atomic<bool>, 2> tryAgain {};             // switched on again after it failed

    std::mutex jobs;                                          // one change at a time. Never taken by the message thread
    std::thread searcher, starter;
    std::atomic<bool> searching { false }, quitting { false };

    mutable std::mutex m;                                     // short: everything below
    std::array<Use, 2> uses;
    std::array<std::map<juce::String, juce::String>, 2> settings;    // id -> base64
    std::map<juce::String, std::unique_ptr<Bundle>> files;    // path, or "AudioUnit:..." -> what is in it
    bool searched = false;                                    // at least once
    int foundVersion = 1, position = 0, total = 0;
    std::array<bool, 2> windowOpen {};
};
