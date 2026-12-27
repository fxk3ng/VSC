#pragma once

#include <sys/stat.h>
#include <juce_core/juce_core.h>

//==============================================================================
// ConfigStore — file-backed persistence under ~/Library/Application Support/VSC.
//   state.json          : the current EQ rack, auto-saved on every change and
//                         restored on startup (so the EQ survives a restart).
//   presets/<name>.json : named presets the user saves/loads from the web UI.
// The stored JSON is exactly the rack shape: {global:[...], left:[...], right:[...]}.
//==============================================================================
class ConfigStore
{
public:
    ConfigStore()
    {
        // ~/Library (userApplicationDataDirectory on macOS) -> Application Support/VSC.
        auto lib = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory);
        dir = lib.getChildFile ("Application Support").getChildFile ("VSC");
        presetsDir = dir.getChildFile ("presets");
        stateFile  = dir.getChildFile ("state.json");
        settingsFile = dir.getChildFile ("settings.json");
        scenesFile = dir.getChildFile ("scenes.json");
        profilesFile = dir.getChildFile ("profiles.json");
        dir.createDirectory();
        presetsDir.createDirectory();

        // Migrate config from the earlier ~/Library/VSC location, if present.
        auto legacy = lib.getChildFile ("VSC");
        if (legacy.isDirectory() && legacy != dir && ! stateFile.existsAsFile())
            legacy.copyDirectoryTo (dir);

        ::chmod (dir.getFullPathName().toRawUTF8(), 0700);   // settings hold the pairing token

        for (auto& f : { stateFile, settingsFile, scenesFile, profilesFile, dir.getChildFile ("plugins.json") })
            checkFile (f);
    }

    juce::File getFolder() const { return dir; }

    // Empty, or what happened to damaged files at start-up (shown in the UI).
    juce::String getRecoveryNote() const { return recoveryNote; }

    juce::String loadState() const
    {
        return stateFile.existsAsFile() ? stateFile.loadFileAsString() : juce::String();
    }
    void saveState (const juce::String& json) const
    {
        stateFile.replaceWithText (json);
    }

    // App-level settings (remote access, etc.) — small JSON object, separate from
    // the EQ/routing state so it never rides along with presets.
    juce::var loadSettings() const
    {
        if (! settingsFile.existsAsFile()) return juce::var (new juce::DynamicObject());
        auto v = juce::JSON::parse (settingsFile.loadFileAsString());
        return v.isObject() ? v : juce::var (new juce::DynamicObject());
    }
    void saveSettings (const juce::var& v) const
    {
        settingsFile.replaceWithText (juce::JSON::toString (v));
    }

    // Scenes: per-app gains + ducking, one JSON array, machine-local like settings.
    juce::var loadScenes() const
    {
        if (! scenesFile.existsAsFile()) return juce::var (juce::Array<juce::var>());
        auto v = juce::JSON::parse (scenesFile.loadFileAsString());
        return v.isArray() ? v : juce::var (juce::Array<juce::var>());
    }
    void saveScenes (const juce::var& v) const { scenesFile.replaceWithText (juce::JSON::toString (v)); }

    // Per-output-device profiles: { "<deviceUID>": { eq, appGains } }.
    juce::var loadProfiles() const
    {
        if (! profilesFile.existsAsFile()) return juce::var (new juce::DynamicObject());
        auto v = juce::JSON::parse (profilesFile.loadFileAsString());
        return v.isObject() ? v : juce::var (new juce::DynamicObject());
    }
    void saveProfiles (const juce::var& v) const { profilesFile.replaceWithText (juce::JSON::toString (v)); }

    juce::StringArray listPresets() const
    {
        juce::StringArray names;
        for (auto& f : presetsDir.findChildFiles (juce::File::findFiles, false, "*.json"))
            names.add (f.getFileNameWithoutExtension());
        names.sortNatural();
        return names;
    }

    juce::String loadPreset (const juce::String& name) const
    {
        auto f = presetFile (name);
        return f.existsAsFile() ? f.loadFileAsString() : juce::String();
    }
    void savePreset (const juce::String& name, const juce::String& json) const
    {
        presetFile (name).replaceWithText (json);
    }
    void deletePreset (const juce::String& name) const
    {
        presetFile (name).deleteFile();
    }

private:
    // Keep the last good copy next to each file. A damaged file is set aside, not
    // overwritten, and the last good copy takes its place.
    void checkFile (const juce::File& f)
    {
        if (! f.existsAsFile()) return;
        auto valid = [] (const juce::File& x) { return x.existsAsFile() && juce::JSON::parse (x.loadFileAsString()).isVoid() == false; };
        const auto backup = f.getSiblingFile (f.getFileName() + ".bak");
        if (valid (f)) { f.copyFileTo (backup); return; }

        const auto aside = f.getSiblingFile (f.getFileNameWithoutExtension() + ".damaged-"
                                             + juce::Time::getCurrentTime().formatted ("%Y%m%d-%H%M%S") + ".json");
        f.moveFileTo (aside);
        const bool restored = valid (backup) && backup.copyFileTo (f);
        recoveryNote << f.getFileName() << " was damaged. "
                     << (restored ? "The last good copy was restored." : "VSC started with defaults for it.")
                     << " The damaged file is kept as " << aside.getFileName() << ". ";
        juce::Logger::writeToLog ("ConfigStore: " + recoveryNote);
    }

    juce::File presetFile (const juce::String& name) const
    {
        auto clean = juce::File::createLegalFileName (name).trim();
        while (clean.startsWithChar ('~')) clean = clean.substring (1).trim();   // JUCE would read it as a home folder
        if (clean.isEmpty()) clean = "preset";
        return presetsDir.getChildFile (clean + ".json");
    }

    juce::String recoveryNote;
    juce::File dir, presetsDir, stateFile, settingsFile, scenesFile, profilesFile;
};
