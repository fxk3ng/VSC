#pragma once

#include <condition_variable>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <thread>
#include <vector>
#include <juce_core/juce_core.h>
#include "PeakMeter.h"
#include "AudioEngine.h"
#include "AppMixer.h"
#include "ConfigStore.h"
#include "Formats.h"
#include "MeasurementStore.h"
#include "MidiDevices.h"
#include "MidiLogic.h"

namespace httplib { class Server; }

//==============================================================================
// The web server: the page (webui/dist) and everything it can ask for or change, plus
// what is kept in files. Requests run on threads of their own. The audio thread gets
// what changed without a lock; a change of device waits for the message thread.
//==============================================================================
class ControlServer
{
public:
    ControlServer (AudioEngine& engine, int port, juce::String webuiDir);
    ~ControlServer();

    bool start();   // returns false if the port could not be bound
    void stop();

    int getPort() const { return port; }
    bool isRemoteEnabled() const { return remoteAccess; }
    bool isListening() const { return listening.load(); }
    void everySecond();                        // message thread
    juce::String getLocalUrl() const { return "http://localhost:" + juce::String (port); }
    // What a page on this computer wants of the window or the panel (see /api/window); on a thread of the server.
    std::function<void (const juce::String& what, int height, bool more)> onWindow;

private:
    bool buildAndListen();                 // (re)create the server, register routes, bind on the current address
    // The routes by topic. Sound, devices and plugins: ControlSound.cpp; apps, browser and
    // scenes: ControlApps.cpp; the others in the file of their name, settings here.
    void addSoundRoutes();
    void addDeviceRoutes();
    void addPluginRoutes();
    void addAppRoutes();
    void addBrowserRoutes();
    void addSceneRoutes();
    void addSettingsRoutes();
    void addSpeakerRoutes();
    void addSourceRoutes();
    void addMeasureRoutes();
    void addMidiRoutes();
    void addSyncRoutes();
    juce::String changesJson();            // a mark for each part of the settings: what differs has changed
    void countChange (const std::string& path);
    struct { std::atomic<int> sound { 0 }, mic { 0 }, routing { 0 }, routingIn { 0 }, monitor { 0 }, settings { 0 }, source { 0 }; } counted;
    void stopListening();                  // stop the listen thread + close the socket (keeps config)
    const char* bindAddress() const { return remoteAccess ? "0.0.0.0" : "127.0.0.1"; }
    static juce::String lanIPv4();         // first non-loopback IPv4, or empty
    void saveDucking (const AppMixer::DuckSettings& d);   // merge into settings.json
    void updateSettings (const std::function<void (juce::DynamicObject&)>& change);   // read-modify-write
    void newPairingToken();                    // create + store; unpairs every device
    void persistState();                       // schedule a save of state + current device profile
    void writeNow();                           // do it, if one is due
    void saveLoop();
    void saveProfileFor (const juce::String& uid);    // snapshot EQ + app gains + label under a UID
    void saveProfileEq (const juce::String& uid, const juce::var& eq, const juce::String& label);
    void saveCurrentProfile();                        // ...under the current output UID
    bool hasProfile (const juce::String& uid);
    void applyProfileFor (const juce::String& uid);   // recall a device's profile, or flat if none
    void handleOutputChanged (const juce::String& newUid);   // swap profiles on device change

    // Headphones, two loudspeakers (2.0 and 2.1) or more of them: what is in use. Each
    // has its own output, EQ and name of the correction; the button swaps all three.
    // `kept` is what comes back. For the one in use it is only a copy from the last
    // change; what counts there is the open device and the EQ in the engine.
    enum Listening { headphones = 0, loudspeakers = 1, multichannel = 2, numListening };
    struct Kept
    {
        juce::String device, deviceName;
        int channel = 0;            // left plays on this channel of the device, right on the next; 0: all, as routed
        juce::String label;
        juce::var eq;               // none yet: starts flat
    };
    juce::String switchListening (int to);                              // these two return an error or ""
    // "Plays on". The EQ goes along, or with `recall` the new device brings back its
    // own, as after any change of the output. channel -1: as it was, or all.
    juce::String moveListening (int which, const juce::String& uid, int channel, bool recall);
    int modeFor (const juce::String& uid);                              // whose settings count on this device
    int ownerOf (const juce::String& uid);                              // the same for one that is not in use, or -1
    int outputPairFor (const juce::String& uid);

    // The loudspeakers at an output: which there are, where each signal goes, and what it
    // takes to make them sound as one. Kept apart for 2.0 / 2.1 and for multichannel,
    // which may be on the same output.
    struct SpeakerSetup
    {
        bool upmix = true, withSub = false;                             // upmix: else the channels as the apps send them. Only for multichannel, like the layout
        int layout = Upmix::five;
        bool even = false;                                              // the upmix as loud as stereo
        float centre = 1.0f, surround = 1.0f, crossover = 80.0f;        // crossover in Hz, 0: full range
        std::array<bool, Upmix::numRoles> own {};                       // wired by hand. Else as it fits the output
        std::array<std::vector<int>, Upmix::numRoles> wires;            // the channels it goes to then, from 1. None: nowhere
        std::array<bool, Upmix::numRoles> phase {};                     // inverted
        std::array<float, Upmix::numRoles> levelDb {}, distance, cut;   // distance to the seat in cm. cut: its own crossover, -1: the common one
        struct Sub { float levelDb = 0, delayMs = 0; bool phase = false, back = false; };
        std::map<int, Sub> subs;                                        // of several subwoofers, by channel: on top of what the signal has. back: at the back wall
        SpeakerSetup() { distance.fill (200.0f); cut.fill (-1.0f); levelDb[Upmix::sub] = -10.0f; }   // receivers add 10 dB there
    };
    std::map<juce::String, SpeakerSetup> setups;
    struct Wired
    {
        std::array<std::vector<int>, Upmix::numRoles> to;               // the channels of each signal
        std::vector<int> outs;                                          // the channels VSC plays on, left and right of the correction first
        std::array<int, SignalPatch::kMax> first {};                    // whose loudspeaker each of them is: the first signal on it, or -1
        bool shared = false;                                            // too few channels: the signals share the first two
    };
    Wired wiredNow;                                                     // of what plays now, empty for plain left and right
    SignalPatch::Config patchNow;
    int soloRole = -1;                                                  // not kept
    bool speakersDue = false;                                           // to be written with the rest
    juce::String setupKey (const juce::String& uid);
    SpeakerSetup setupFor (const juce::String& uid);
    Wired wiredFor (const SpeakerSetup&, const juce::String& uid, int outputs);
    struct Direct { std::vector<int> channels; std::array<float, OutputPatch::kMaxBus> gain {}; };     // the channels of the output, and how loud on each of the bus
    Direct directFor (const juce::String& uid, int role);
    juce::var outsToVar (const Wired&);
    OutputPatch::Plan planFor (const juce::String& uid);                // also hands the settings to upmix, crossover and wires
    void applyPlan (const juce::String& uid);
    juce::var speakersToVar();

    // What the apps play into VSC: a format in some order of channels, or nothing said (format -1).
    // Then the wires of Routing lead from the channels to the loudspeakers, and without the upmix in
    // multichannel films play as they are. See ControlSource.cpp.
    struct Source
    {
        int format = -1;
        formats::Channels channels {};
        bool even = true;                                               // as loud as on loudspeakers of its own
        using Levels = std::map<std::pair<int, int>, float>;            // {of the source, loudspeaker}: dB
        std::map<juce::String, Levels> own;                             // set by hand, by mixKey(). What is not in it is as usual
        bool isSaid() const { return format >= 0; }
    } source;
    struct Played { bool on = false; formats::Channels channels {}; formats::Roles to = 0; formats::Mix usual {}, mix {}; };
    juce::String mixKey (const SpeakerSetup&) const;                    // whose mix it is: the format and the loudspeakers
    Played playedFor (const SpeakerSetup&, int mode, bool plain);       // plain: only left and right
    bool isPlain (const SpeakerSetup&, int mode, int outputs) const;
    juce::var sourceToVar (bool forPreset = false) const;               // as it is kept. A preset has only the mixes of its own format
    void applySource (const juce::var&);                                // nothing in it: nothing said. Mixes of other formats stay
    juce::var sourceForPage();
    juce::String changeSource (const juce::var& body);                  // returns an error or ""
    juce::String changeSpeakers (const juce::var& body);                // returns an error or ""
    void loadSpeakers (const juce::var& all, bool old);
    void saveSpeakers();
    void keepListening (const juce::String& device);
    void applyKept (const Kept&);
    void followOutput (const juce::String& uid);
    void noteChosenOutput (const juce::String& uid);
    void loadListening (const juce::var&);
    void saveListening();
    juce::var listeningToVar();
    juce::String outputName (const juce::String& uid);

    // Guards everything below that several HTTP threads and the message thread
    // share, including the files. Never hold it while waiting for the message
    // thread (switchOutput, switchInput, setAudioParams): its hot-plug handler
    // takes this lock too.
    std::recursive_mutex stateMtx;
    std::string pairingToken;                  // 32 hex digits; LAN clients need it

    // Counted, because what they are about is in files or takes long to compare. See ControlSync.cpp.
    int pairings = 0;                          // guarded by stateMtx
    std::atomic<int> planChanges { 0 }, sceneChanges { 0 }, presetChanges { 0 }, measurementChanges { 0 };

    //--------------------------------------------------------------------------
    // Faders moved by a MIDI device; see ControlMidi.cpp. Guarded by stateMtx.
    struct Fader { double at; double most = 1.0; };                     // where it stands, 0 to 1, and how far up it goes
    struct MidiLink
    {
        juce::String target, label;                                     // which fader, and its name for people
        MidiDevices::Device device;
        std::string openId;                                             // the device as it is plugged in now. Empty: it is not
        midi::Control control;
        midi::Reader reader;
        midi::Pickup pickup;
        double movedAt = -10.0;                                         // meterClock
    };
    std::vector<MidiLink> midiLinks;
    bool midiJumps = false;                                             // the fader goes to where the control is, at once
    juce::String learning, learningLabel;                               // the fader that gets the control that is moved next
    midi::Learner learner;
    juce::String movedFader;                                            // the last one, and when
    double movedAt = -10.0, midiWantedUntil = -10.0;
    std::optional<Fader> readFader (const juce::String&);
    void moveFader (const juce::String&, double at);
    EqRack& rackOf (const juce::String& where);
    void startMidi();
    void restMidi();
    void takeMidi (const std::vector<MidiDevices::Message>&);
    void findMidiDevices();
    static juce::var linkToVar (const MidiLink&);
    void linksFromVar (const juce::var&);
    juce::var midiToVar();
    void saveMidi();
    MidiDevices midiDevices;

    std::mutex saveMtx;                        // delayed saving
    std::condition_variable saveCv;
    bool saveDue = false, saveQuit = false;
    std::thread saver;

    AudioEngine& engine;
    int port;
    juce::String webuiDir;
    ConfigStore config;
    MeasurementStore measurements { config.getFolder().getChildFile ("measurements") };
    std::atomic<bool> listening { false };
    juce::uint32 lastListenAttempt = 0;
    std::atomic<bool> remoteAccess { false };            // false = localhost only; true = bind to the LAN
    bool autoProfiles = true;              // recall EQ + app gains per output device on switch
    juce::String lastProfiledUid;          // device whose profile is currently applied
    juce::String currentPresetLabel;       // name of the loaded preset/headphone, "" = custom
    juce::String roomLabel;                    // the same for the room stage
    juce::var roomToVar();
    void applyRoom (const juce::var&);         // nothing: no room correction
    juce::var soundToVar();                    // both stages
    // Whose EQ it is: the mode and its output. Empty while that is changing. A change that names its place
    // counts only there: one that another device sent just before a switch must not end up in the EQ of the other mode.
    juce::String soundPlace() const { return changingListening ? juce::String() : juce::String (listeningTo) + "|" + lastProfiledUid; }
    bool isOutdated (const juce::var& change) const { const auto p = change.getProperty ("place", {}).toString(); return p.isNotEmpty() && p != soundPlace(); }
    void applySound (const juce::var&);
    int listeningTo = headphones;           // guarded by stateMtx, like the next three
    Kept kept[numListening];
    int listeningBefore = loudspeakers;    // what was in use before. Decides if two play on one output
    bool changingListening = false;        // the device change under way was caused by the button
    std::mutex listeningMtx;               // one switch at a time. Never taken by the message thread

    //--------------------------------------------------------------------------
    // Browser tabs, reported by the VSC browser extension.
    //
    // Firefox has no scripting dictionary, so nothing outside it can reach its
    // tabs; and per-tab VOLUME is impossible from our side for any browser,
    // because they mix all tabs into one output stream before CoreAudio sees it.
    // The extension therefore owns both, and syncs over a single POST: it sends
    // the tab list and receives any queued commands in the reply.
    struct BrowserTab
    {
        int id = 0;
        std::string title, url, icon;   // icon = the picture itself, as a data: URI
        // What the page publishes via the Media Session API, when it does.
        std::string npTitle, npArtist, npAlbum, npArt;
        bool audible = false, muted = false, playing = false;
        double volume = 1.0;
    };
    // A tab has the ducking role of its browser unless it was given one of its own,
    // which lasts until the tab is closed. Tab ids mean nothing after that.
    enum class Role { master, slave, none };
    struct TabCommand { int tabId = 0; std::string cmd; double value = 0; };

    // Keyed by browser ("firefox", "chrome") so several extensions can run at
    // once without overwriting each other — and so a command goes to the browser
    // that owns that tab id, since ids are only unique within one browser.
    struct BrowserState
    {
        std::vector<BrowserTab> tabs;
        std::vector<TabCommand> queue;     // drained by that browser's next sync
        std::map<int, Role> roles;         // only tabs that differ from their browser
        std::set<int> ducked;              // turned down at least once, so they get told the end, too
        // What the extension measured in the page, before the volume of the app. Only
        // while several tabs play; see TabLevels.h.
        struct Measured { PeakMeter level; float energy = 0; double at = 0; };
        std::map<int, Measured> measured;
        std::map<int, double> heardAt;     // meterClock: when a tab could be heard last
        int protocol = 0;                  // of the extension: 2 carries out roles, 3 measures and is brief
        std::string rev;                   // which tab list this is, so that it is sent only when it changed
        double lastSync = 0;               // juce::Time::getMillisecondCounterHiRes
        static constexpr int newest = 3;
        bool connected() const { return lastSync > 0 && juce::Time::getMillisecondCounterHiRes() - lastSync < 4000.0; }
    };
    std::atomic<double> levelsAskedAt { -10.0 };   // meterClock: somebody looks at the meters of apps and tabs
    std::mutex tabsMtx;
    std::map<std::string, BrowserState> browsers;
    juce::var pluginToVar();
    void updateBrowserPlugin();
    juce::Array<juce::var> duckTabs (const std::string& name, BrowserState&);
    void takeTabs (BrowserState&, const juce::Array<juce::var>&);
    std::string levelsJson();

    std::unique_ptr<httplib::Server> server;
    std::thread listenThread;
};
