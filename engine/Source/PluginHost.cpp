#include "PluginHost.h"
#include "MessageThread.h"

#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <set>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char** environ;

namespace
{
    // Time enough to answer a licence question, too.
    int checkSeconds() { if (auto* s = std::getenv ("VSC_TEST_CHECK_SECONDS")) return juce::String (s).getIntValue(); return 30; }
    constexpr juce::uint32 noteMs = 30000;

    juce::var object() { return juce::var (new juce::DynamicObject()); }
    void set (juce::var& v, const char* key, const juce::var& value) { v.getDynamicObject()->setProperty (key, value); }

    // "Fx|Dynamics|Stereo" -> "Dynamics"
    juce::String kindOf (const juce::PluginDescription& d)
    {
        auto parts = juce::StringArray::fromTokens (d.category, "|", "");
        for (auto* none : { "Fx", "Stereo", "Mono", "Surround", "OnlyRT", "NoOfflineProcess", "Audio Module Class" })
            parts.removeString (none, true);
        return parts.joinIntoString (", ");
    }
}

//==============================================================================
// The plugin's own window, or a plain list of its controls if it has none.
class PluginHost::Window : public juce::DocumentWindow
{
public:
    Window (PluginHost& h, Chain c, juce::AudioProcessor& p, const juce::String& title)
        : DocumentWindow (title, juce::Colour (0xff17181a), closeButton | minimiseButton), host (h), chain (c)
    {
        setUsingNativeTitleBar (true);
        auto* editor = p.hasEditor() ? p.createEditorIfNeeded() : nullptr;
        if (editor == nullptr) editor = new juce::GenericAudioProcessorEditor (p);
        setContentOwned (editor, true);
        setResizable (editor->isResizable(), false);
        centreWithSize (getWidth(), getHeight());
        setVisible (true);
    }
    ~Window() override { clearContentComponent(); }           // before the plugin goes

    void closeButtonPressed() override
    {
        auto& h = host; const auto c = chain;                 // this object is gone after the first line
        h.windows[c] = nullptr;
        { std::lock_guard<std::mutex> lk (h.m); h.windowOpen[c] = false; }
        h.keepSettings();
    }

private:
    PluginHost& host;
    const Chain chain;
};

//==============================================================================
PluginHost::PluginHost (PluginSlot& playbackSlot, PluginSlot& recordingSlot) : slots { &playbackSlot, &recordingSlot }
{
    formats.addFormat (new juce::VST3PluginFormat());
   #if JUCE_PLUGINHOST_AU
    formats.addFormat (new juce::AudioUnitPluginFormat());
   #endif
}

PluginHost::~PluginHost() { shutdown(); }

void PluginHost::open (const juce::File& settingsFolder, const juce::File& checkProgram)
{
    folder = settingsFolder;
    checker = checkProgram;

    const auto found = juce::JSON::parse (folder.getChildFile ("plugins-found.json"));
    const auto stored = juce::JSON::parse (folder.getChildFile ("plugins.json"));
    const auto noteFile = folder.getChildFile ("plugin-starting.txt");
    const auto unfinished = noteFile.existsAsFile() ? noteFile.loadFileAsString().trim() : juce::String();
    note ({});

    std::lock_guard<std::mutex> lk (m);
    if (auto* list = found.getProperty ("files", {}).getArray())
        for (auto& v : *list)
        {
            auto b = std::make_unique<Bundle>();
            b->changed = (juce::int64) v.getProperty ("changed", 0);
            b->problem = v.getProperty ("problem", {}).toString();
            b->tried = juce::StringArray::fromLines (v.getProperty ("tried", {}).toString());
            if (auto xml = juce::parseXML (v.getProperty ("plugins", {}).toString()))
                for (auto* e : xml->getChildIterator())
                    if (juce::PluginDescription d; d.loadFromXml (*e)) b->plugins.add (new juce::PluginDescription (d));
            const auto path = v.getProperty ("path", {}).toString();
            // What helps against that is up to this version of VSC, not to the one that searched.
            if (b->problem.contains ("blocks it"))
                if (const auto text = blockedText (path); text.isNotEmpty()) b->problem = text;
            files[path] = std::move (b);
            searched = true;
        }

    for (size_t c = 0; c < 2; ++c)
    {
        const auto v = stored.getProperty (names[c], {});
        auto& u = uses[c];
        u.id    = v.getProperty ("id", {}).toString();
        u.name  = v.getProperty ("name", {}).toString();
        u.maker = v.getProperty ("maker", {}).toString();
        u.on    = (bool) v.getProperty ("on", true);
        u.first = juce::jlimit (0, PluginSlot::kMaxChannels - 1, (int) v.getProperty ("first", 0));
        u.count = juce::jlimit (1, 2, (int) v.getProperty ("count", 2));
        slots[c]->setOn (u.on);
        slots[c]->setChannels (u.first, u.count);
        if (u.id.isNotEmpty() && unfinished == names[c] + juce::String (" ") + u.id)
        {
            u.problem = "VSC ended while this plugin was starting, so it was left out this time.";
            juce::Logger::writeToLog ("PluginHost: left out " + u.name);
        }
        if (auto* list = v.getProperty ("settings", {}).getArray())
            for (auto& s : *list) settings[c][s.getProperty ("id", {}).toString()] = s.getProperty ("data", {}).toString();
    }
    startTimer (500);
}

void PluginHost::restore()
{
    if (starter.joinable()) return;
    starter = std::thread ([this]
    {
        std::lock_guard<std::mutex> one (jobs);
        readAudioUnits();                                     // there may have been an update
        for (auto c : { playback, recording })
        {
            juce::String id;
            { std::lock_guard<std::mutex> lk (m); if (uses[c].problem.isEmpty()) id = uses[c].id; }
            if (id.isEmpty() || quitting) continue;
            juce::PluginDescription d;
            if (! find (id, d) && ! searching.exchange (true)) { runSearch (false); searching = false; }
            const auto err = useNow (c, id);
            if (err.isEmpty() || quitting) continue;
            juce::Logger::writeToLog ("PluginHost: " + err);
            std::lock_guard<std::mutex> lk (m);
            uses[c].problem = err;
        }
    });
}

void PluginHost::shutdown()
{
    if (quitting.exchange (true)) return;
    stopTimer();
    {
        const messagethread::ScopedClosing closing;           // they may be waiting for this very thread
        if (starter.joinable())  starter.join();
        if (searcher.joinable()) searcher.join();
    }
    if (folder == juce::File()) return;                       // never opened
    keepSettings();
    for (auto& w : windows) w = nullptr;
    for (size_t c = 0; c < 2; ++c)
        if (auto old = slots[c]->exchange (nullptr)) { old->removeListener (this); live[c] = nullptr; }
    writeUse();
    note ({});
}

//==============================================================================
juce::StringArray PluginHost::filesToSearch()
{
    juce::VST3PluginFormat format;
    if (auto* dir = std::getenv ("VSC_TEST_PLUGINS")) return format.searchPathsForPlugins (juce::FileSearchPath (juce::String::fromUTF8 (dir)), true, false);
    return format.searchPathsForPlugins (format.getDefaultLocationsToSearch(), true, false);
}

// A plugin is a folder, and an update may leave the time of its top alone.
juce::int64 PluginHost::changeTime (const juce::File& f)
{
    juce::int64 t = 0;
   #if JUCE_MAC
    for (auto* part : { "", "Contents", "Contents/Info.plist", "Contents/MacOS" })
   #else
    for (auto* part : { "", "Contents", "Contents/moduleinfo.json", "Contents/x86_64-linux", "Contents/aarch64-linux" })
   #endif
        t = juce::jmax (t, (*part == 0 ? f : f.getChildFile (part)).getLastModificationTime().toMilliseconds());
    return t;
}

juce::int64 PluginHost::versionOf (const juce::String& pathOrId) const
{
    if (! audiounits::is (pathOrId)) return changeTime (juce::File (pathOrId));
    std::lock_guard<std::mutex> lk (m);
    const auto i = files.find (pathOrId);
    return i != files.end() ? i->second->changed : 0;
}

void PluginHost::readAudioUnits()
{
    const auto units = audiounits::all();
    std::lock_guard<std::mutex> lk (m);
    std::map<juce::String, std::unique_ptr<Bundle>> now;
    for (auto& u : units)
    {
        auto b = std::make_unique<Bundle>();
        b->changed = u.version;
        b->component = u.file;
        if (u.isExtension)     b->problem = "It is an app extension (Audio Unit version 3). VSC cannot use those yet.";
        else if (! u.runsHere)
           #if JUCE_ARM
            b->problem = "It is made for Intel Macs only. Its maker may have a version for Apple silicon.";
           #else
            b->problem = "It is not made for Intel Macs.";
           #endif
        b->plugins.add (new juce::PluginDescription (u.d));
        if (auto i = files.find (u.d.fileOrIdentifier); i != files.end() && i->second->changed == u.version) b->tried = i->second->tried;
        now.try_emplace (u.d.fileOrIdentifier, std::move (b));
    }
    for (auto i = files.begin(); i != files.end();) i = audiounits::is (i->first) ? files.erase (i) : std::next (i);
    for (auto& n : now) files[n.first] = std::move (n.second);
    ++foundVersion;
}

// Asks the separate program. Without an id it lists what is in the file, with one it
// runs that plugin. Returns what is wrong, or "".
juce::String PluginHost::check (const juce::String& path, const juce::String& id, juce::XmlElement* answer)
{
    if (! checker.existsAsFile()) return "The program that checks plugins is missing. Install VSC again.";
    const juce::TemporaryFile temp (".xml");
    const auto program = checker.getFullPathName().toStdString(), file = path.toStdString(),
               out = temp.getFile().getFullPathName().toStdString(), which = id.toStdString();
    char* argv[] = { const_cast<char*> (program.c_str()), const_cast<char*> (file.c_str()), const_cast<char*> (out.c_str()),
                     which.empty() ? nullptr : const_cast<char*> (which.c_str()), nullptr };

    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init (&actions);
    posix_spawn_file_actions_addopen (&actions, STDIN_FILENO,  "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_addopen (&actions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
    posix_spawn_file_actions_addopen (&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
    pid_t pid = 0;
    const int failed = ::posix_spawn (&pid, program.c_str(), &actions, nullptr, argv, environ);
    posix_spawn_file_actions_destroy (&actions);
    if (failed != 0) return "It could not be checked (error " + juce::String (failed) + ").";

    int state = 0;
    for (const auto start = juce::Time::getMillisecondCounter();;)
    {
        const auto r = ::waitpid (pid, &state, WNOHANG);
        if (r == pid) break;
        if (r < 0 && errno != EINTR) return "It could not be checked.";
        const bool late = juce::Time::getMillisecondCounter() - start > (juce::uint32) checkSeconds() * 1000u;
        if (late || quitting || messagethread::closing() > 0)
        {
            ::kill (pid, SIGKILL);
            ::waitpid (pid, nullptr, 0);
            if (! late) return "The test was interrupted. Try again.";
            auto where = path;
            if (std::lock_guard<std::mutex> lk (m); audiounits::is (path))
                if (auto i = files.find (path); i != files.end()) where = i->second->component;
            const auto blocked = blockedText (where);
            return blocked.isNotEmpty() ? blocked : "It did not answer within " + juce::String (checkSeconds()) + " seconds.";
        }
        juce::Thread::sleep (10);
    }
    if (WIFSIGNALED (state)) return "It crashed in a test, so VSC does not load it.";
    const auto xml = juce::parseXML (temp.getFile());
    if (xml == nullptr) return "It ended in a test without a result, so VSC does not load it.";
    if (answer != nullptr) *answer = *xml;
    return xml->getStringAttribute ("problem");
}

void PluginHost::search (bool alsoFailed)
{
    if (quitting || searching.exchange (true)) return;
    std::lock_guard<std::mutex> lk (m);
    if (searcher.joinable()) searcher.join();                 // has ended: `searching` was false
    searcher = std::thread ([this, alsoFailed] { runSearch (alsoFailed); searching = false; });
}

void PluginHost::runSearch (bool alsoFailed)
{
    readAudioUnits();                                         // first, because they are there at once
    const auto paths = filesToSearch();
    {
        std::lock_guard<std::mutex> lk (m);
        total = paths.size();
        position = 0;
        for (auto i = files.begin(); i != files.end();)
            i = audiounits::is (i->first) || paths.contains (i->first) ? std::next (i) : files.erase (i);
    }
    for (auto& path : paths)
    {
        if (quitting) return;
        const auto changed = changeTime (juce::File (path));
        {
            std::lock_guard<std::mutex> lk (m);
            ++position;
            if (auto i = files.find (path); i != files.end() && i->second->changed == changed)
            {
                const auto& problem = i->second->problem;
                const bool freed = problem.contains ("blocks it") && blockedText (path).isEmpty();
                if (! freed && ! (alsoFailed && problem.isNotEmpty())) continue;
            }
        }
        auto b = std::make_unique<Bundle>();
        juce::XmlElement xml ("PLUGINS");
        b->problem = check (path, {}, &xml);
        if (quitting) return;
        b->changed = changed;
        for (auto* e : xml.getChildIterator())
            if (juce::PluginDescription d; d.loadFromXml (*e)) b->plugins.add (new juce::PluginDescription (d));
        std::lock_guard<std::mutex> lk (m);
        files[path] = std::move (b);
        ++foundVersion;
    }
    { std::lock_guard<std::mutex> lk (m); searched = true; ++foundVersion; }
    writeFound();
}

bool PluginHost::find (const juce::String& id, juce::PluginDescription& d) const
{
    std::lock_guard<std::mutex> lk (m);
    for (auto& f : files)
        for (auto* p : f.second->plugins)
            if (idOf (*p) == id && f.second->problem.isEmpty() && formats.doesPluginStillExist (*p)) { d = *p; return true; }
    return false;
}

// Once for every version of a plugin: let the separate program run it.
juce::String PluginHost::testRun (const juce::String& id)
{
    juce::PluginDescription d;
    if (! find (id, d)) return id.upToLastOccurrenceOf ("-", false, false) + " is not installed any more.";
    const auto changed = versionOf (d.fileOrIdentifier);
    {
        std::lock_guard<std::mutex> lk (m);
        if (auto i = files.find (d.fileOrIdentifier); i != files.end() && i->second->changed == changed && i->second->tried.contains (id)) return {};
    }
    if (const auto problem = check (d.fileOrIdentifier, id, nullptr); problem.isNotEmpty()) return d.name + " is not used. " + problem;
    {
        std::lock_guard<std::mutex> lk (m);
        if (auto i = files.find (d.fileOrIdentifier); i != files.end())
        {
            if (i->second->changed != changed) i->second->tried.clear();
            i->second->changed = changed;
            i->second->tried.addIfNotAlreadyThere (id);
        }
    }
    writeFound();
    return {};
}

//==============================================================================
juce::String PluginHost::use (Chain c, const juce::String& id)
{
    std::lock_guard<std::mutex> one (jobs);
    juce::String before;
    bool beforeOn = true;
    { std::lock_guard<std::mutex> lk (m); before = uses[c].id; beforeOn = uses[c].on; }
    const auto err = useNow (c, id);
    if (err.isEmpty() && before != id)
    {
        std::lock_guard<std::mutex> lk (m);
        uses[c].before = before;
        uses[c].beforeOn = beforeOn;
        uses[c].canUndo = true;
    }
    return err;
}

juce::String PluginHost::undo (Chain c)
{
    std::lock_guard<std::mutex> one (jobs);
    juce::String id;
    bool on = true;
    {
        std::lock_guard<std::mutex> lk (m);
        if (! uses[c].canUndo) return {};
        id = uses[c].before;
        on = uses[c].beforeOn;
    }
    const auto err = useNow (c, id, on);
    std::lock_guard<std::mutex> lk (m);
    if (err.isEmpty()) uses[c].canUndo = false;
    return err;
}

juce::String PluginHost::useNow (Chain c, const juce::String& id, bool on)
{
    juce::PluginDescription d;
    if (id.isNotEmpty())
    {
        if (const auto problem = testRun (id); problem.isNotEmpty()) return problem;
        find (id, d);
    }
    juce::String err;
    return messagethread::call ([&] { err = change (c, id, d, on); }) ? err : juce::String ("VSC is quitting.");
}

juce::String PluginHost::change (Chain c, const juce::String& id, const juce::PluginDescription& d, bool on)
{
    if (quitting) return "VSC is quitting.";
    auto& slot = *slots[c];
    keepSettings();
    Use u;
    juce::String state;
    {
        std::lock_guard<std::mutex> lk (m);
        u = uses[c];
        if (auto s = settings[c].find (id); s != settings[c].end()) state = s->second;
    }

    std::unique_ptr<juce::AudioProcessor> next;
    if (id.isNotEmpty())
    {
        note (names[c] + juce::String (" ") + id);
        juce::String reason;
        auto p = formats.createPluginInstance (d, slot.getSampleRate(), slot.getBlockSize(), reason);
        if (p == nullptr) { note ({}); return d.name + " could not be started."; }
        if (juce::MemoryOutputStream data; state.isNotEmpty() && juce::Base64::convertFromBase64 (data, state))
            p->setStateInformation (data.getData(), (int) data.getDataSize());
        if (! PluginSlot::arrange (*p, c == recording))
        {
            note ({});
            return d.name + (c == playback && PluginSlot::arrange (*p, true) ? " works on one channel only, and the playback has two. You can use it for the microphone."
                                                                             : " does not take in one or two channels and return as many.");
        }
        next = std::move (p);
        next->addListener (this);
    }

    windows[c] = nullptr;
    if (id != u.id) u.on = on;                                // you hear what you choose
    slot.setOn (u.on);
    auto* const now = next.get();
    auto old = slot.exchange (std::move (next));
    live[c] = now;
    if (old != nullptr) old->removeListener (this);
    old = nullptr;

    u.id = id;
    u.name = id.isEmpty() ? juce::String() : d.name;
    u.maker = id.isEmpty() ? juce::String() : d.manufacturerName;
    u.loaded = id.isNotEmpty();
    u.problem = {};
    {
        std::lock_guard<std::mutex> lk (m);
        uses[c] = u;
        windowOpen[c] = false;
    }
    noteSince = juce::jmax (1u, juce::Time::getMillisecondCounter());
    juce::Logger::writeToLog (juce::String ("PluginHost: ") + names[c] + ": " + (id.isEmpty() ? "none" : d.name));
    writeUse();
    return {};
}

void PluginHost::setOn (Chain c, bool on)
{
    if (on) tryAgain[c] = true;
    {
        std::lock_guard<std::mutex> lk (m);
        uses[c].on = on;
        if (on && uses[c].loaded) uses[c].problem = {};
    }
    slots[c]->setOn (on);
    useChanged = true;
}

void PluginHost::setChannels (Chain c, int first, int count)
{
    {
        std::lock_guard<std::mutex> lk (m);
        uses[c].first = juce::jlimit (0, PluginSlot::kMaxChannels - 1, first);
        uses[c].count = juce::jlimit (1, 2, count);
    }
    slots[c]->setChannels (first, count);
    useChanged = true;
}

juce::String PluginHost::showWindow (Chain c, bool show)
{
    juce::String err;
    const bool ran = messagethread::call ([&]
    {
        if (! show) { if (windows[c] != nullptr) windows[c]->closeButtonPressed(); return; }
        if (live[c] == nullptr) { err = "No plugin is running here."; return; }
        if (juce::Desktop::getInstance().getDisplays().displays.isEmpty()) { err = "The window of the plugin needs a screen on the computer that VSC runs on."; return; }
        juce::String title;
        { std::lock_guard<std::mutex> lk (m); title = uses[c].name + (c == playback ? " (playback)" : " (microphone)"); windowOpen[c] = true; }
        if (windows[c] == nullptr) windows[c] = std::make_unique<Window> (*this, c, *live[c], title);
        windows[c]->setMinimised (false);
        juce::Process::makeForegroundProcess();               // the click may have come from a browser
        windows[c]->toFront (true);
    });
    return ran ? err : juce::String ("VSC is quitting.");
}

juce::var PluginHost::switchToVar (Chain c) const
{
    std::lock_guard<std::mutex> lk (m);
    if (uses[c].id.isEmpty()) return {};
    auto v = object();
    set (v, "id", uses[c].id);
    set (v, "on", uses[c].on);
    return v;
}

void PluginHost::applySwitch (Chain c, const juce::var& v)
{
    {
        std::lock_guard<std::mutex> lk (m);
        if (! v.isObject() || uses[c].id.isEmpty() || v.getProperty ("id", {}).toString() != uses[c].id
            || (bool) v.getProperty ("on", true) == uses[c].on) return;
    }
    setOn (c, (bool) v.getProperty ("on", true));
}

//==============================================================================
void PluginHost::timerCallback()
{
    const auto now = juce::Time::getMillisecondCounter();
    if (delayChanged.exchange (false)) for (auto* s : slots) s->updateDelay();

    for (size_t c = 0; c < 2; ++c)
    {
        if (tryAgain[c].exchange (false)) slots[c]->retry();
        else if (slots[c]->hasFailed())
        {
            std::lock_guard<std::mutex> lk (m);
            if (! uses[c].on) continue;
            uses[c].on = false;
            uses[c].problem = "It returned something that is no sound, so VSC switched it off. Switch it on to try again.";
            slots[c]->setOn (false);
            useChanged = true;
            juce::Logger::writeToLog ("PluginHost: " + uses[c].name + " returned invalid samples");
        }
    }

    // Some report a change with every movement of a meter, so not too often.
    if (dirty && now - lastKept > (windows[0] != nullptr || windows[1] != nullptr ? 2000u : 30000u)) keepSettings();
    if (useChanged.exchange (false)) writeUse();
    if (noteSince != 0 && now - noteSince > noteMs) note ({});
}

void PluginHost::keepSettings()
{
    dirty = false;
    lastKept = juce::Time::getMillisecondCounter();
    for (size_t c = 0; c < 2; ++c)
    {
        if (live[c] == nullptr) continue;
        juce::MemoryBlock data;
        live[c]->getStateInformation (data);
        const auto text = juce::Base64::toBase64 (data.getData(), data.getSize());
        std::lock_guard<std::mutex> lk (m);
        auto& kept = settings[c][uses[c].id];
        if (kept == text) continue;
        kept = text;
        useChanged = true;
    }
}

// "" takes the note away. See above.
void PluginHost::note (const juce::String& text)
{
    const auto f = folder.getChildFile ("plugin-starting.txt");
    noteSince = 0;
    if (text.isEmpty()) f.deleteFile(); else f.replaceWithText (text);
}

void PluginHost::writeUse()
{
    auto root = object();
    {
        std::lock_guard<std::mutex> lk (m);
        for (size_t c = 0; c < 2; ++c)
        {
            auto v = object();
            set (v, "id", uses[c].id);       set (v, "name", uses[c].name);    set (v, "maker", uses[c].maker);
            set (v, "on", uses[c].on);       set (v, "first", uses[c].first);  set (v, "count", uses[c].count);
            juce::Array<juce::var> list;
            for (auto& s : settings[c]) { auto e = object(); set (e, "id", s.first); set (e, "data", s.second); list.add (e); }
            set (v, "settings", list);
            set (root, names[c], v);
        }
    }
    folder.getChildFile ("plugins.json").replaceWithText (juce::JSON::toString (root));
}

void PluginHost::writeFound() const
{
    juce::Array<juce::var> list;
    {
        std::lock_guard<std::mutex> lk (m);
        for (auto& f : files)
        {
            if (audiounits::is (f.first) && f.second->tried.isEmpty()) continue;    // macOS knows them
            juce::XmlElement xml ("PLUGINS");
            for (auto* p : f.second->plugins) xml.addChildElement (p->createXml().release());
            auto v = object();
            set (v, "path", f.first);
            set (v, "changed", f.second->changed);
            set (v, "problem", f.second->problem);
            set (v, "tried", f.second->tried.joinIntoString ("\n"));
            set (v, "plugins", xml.toString (juce::XmlElement::TextFormat().singleLine().withoutHeader()));
            list.add (v);
        }
    }
    auto root = object();
    set (root, "files", list);
    folder.getChildFile ("plugins-found.json").replaceWithText (juce::JSON::toString (root));
}

//==============================================================================
juce::var PluginHost::status() const
{
    std::lock_guard<std::mutex> lk (m);
    auto root = object();
    for (size_t c = 0; c < 2; ++c)
    {
        const auto& u = uses[c];
        auto v = object();
        set (v, "id", u.id);            set (v, "name", u.name);       set (v, "maker", u.maker);
        set (v, "loaded", u.loaded);    set (v, "on", u.on);           set (v, "problem", u.problem);
        set (v, "first", u.first + 1);  set (v, "count", u.count);     set (v, "window", windowOpen[c]);
        set (v, "delay", slots[c]->getDelay());
        set (v, "delayMs", 1000.0 * slots[c]->getDelay() / slots[c]->getSampleRate());
        set (v, "load", juce::roundToInt (slots[c]->getLoad() * 1000.0f) / 1000.0);
        if (u.canUndo)
        {
            auto b = object();
            set (b, "id", u.before);
            set (b, "name", u.before.upToLastOccurrenceOf ("-", false, false));
            set (v, "undo", b);
        }
        set (root, names[c], v);
    }
    set (root, "searching", searching.load());
    set (root, "searched", searched);
    set (root, "position", position);
    set (root, "total", total);
    set (root, "version", foundVersion);
    return root;
}

juce::var PluginHost::found() const
{
    std::lock_guard<std::mutex> lk (m);
    juce::Array<juce::var> plugins, problems;
    std::set<juce::String> seen, vst3;                        // ids; "maker, name" of the VST3 plugins
    int instruments = 0, layouts = 0, twice = 0;
    auto called = [] (const juce::PluginDescription& p) { return (p.manufacturerName + ", " + p.name).toLowerCase(); };
    for (auto& f : files)
        if (! audiounits::is (f.first))
            for (auto* p : f.second->plugins) if (! p->isInstrument) vst3.insert (called (*p));
    for (auto& f : files)
    {
        const bool unit = audiounits::is (f.first);
        if (f.second->problem.isNotEmpty())
        {
            if (unit && f.second->plugins[0]->isInstrument) { ++instruments; continue; }
            // One Audio Unit file can hold hundreds, so it is named only once.
            const auto name = juce::File (unit ? f.second->component : f.first).getFileNameWithoutExtension();
            if (unit && ! seen.insert (f.second->component).second) continue;
            auto v = object();
            set (v, "name", name);
            set (v, "problem", f.second->problem);
            problems.add (v);
            continue;
        }
        for (auto* p : f.second->plugins)
        {
            const auto id = idOf (*p);
            if (! seen.insert (id).second) continue;          // the same one in both folders
            if (p->isInstrument) { ++instruments; continue; }
            if (id != uses[0].id && id != uses[1].id)
            {
                if (p->name.contains ("->")) { ++layouts; continue; }             // "(m->s)", as Waves call them
                if (unit && vst3.count (called (*p)) > 0) { ++twice; continue; }
            }
            auto v = object();
            set (v, "id", id); set (v, "name", p->name); set (v, "maker", p->manufacturerName); set (v, "kind", kindOf (*p));
            set (v, "format", unit ? "Audio Unit" : "VST3");
            plugins.add (v);
        }
    }
    struct ByName { static int compareElements (const juce::var& a, const juce::var& b)
    {
        const auto maker = a["maker"].toString().compareNatural (b["maker"].toString(), false);
        return maker != 0 ? maker : a["name"].toString().compareNatural (b["name"].toString(), false);
    } } byName;
    plugins.sort (byName);
    problems.sort (byName);
    auto root = object();
    set (root, "plugins", plugins);
    set (root, "problems", problems);
    set (root, "instruments", instruments);
    set (root, "layouts", layouts);                           // more or fewer channels out than in
    set (root, "twice", twice);                               // Audio Units that are also there as VST3
    set (root, "version", foundVersion);
    return root;
}
