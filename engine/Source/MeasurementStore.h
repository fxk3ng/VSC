#pragma once

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <juce_core/juce_core.h>
#include "HttpGuard.h"

//==============================================================================
// MeasurementStore - measurements of loudspeakers, one file each, named by the
// user, so that they can be copied, backed up and used on another Mac.
//
//   <name>.vscm: "VSCM1\n", one line of JSON, "\n", then 32 bit floats, little endian
//   JSON: { info: {...}, shots: [ { key, ir, noise, ... } ] }   ir, noise: number of floats
//
// The interface writes and reads them; here only the frame is checked. `info` holds
// what can change later (positions in use, window, target), so it can be replaced
// without sending the recordings again.
//==============================================================================
class MeasurementStore
{
public:
    explicit MeasurementStore (const juce::File& folder) : dir (folder) { dir.createDirectory(); }

    // The name as it will be stored, or empty if nothing is left of it.
    static juce::String cleanName (const juce::String& name)
    {
        auto clean = juce::File::createLegalFileName (name).trim();
        while (clean.startsWithChar ('~') || clean.startsWithChar ('.')) clean = clean.substring (1).trim();
        return clean;
    }

    juce::var list() const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        juce::Array<juce::var> items;
        auto files = dir.findChildFiles (juce::File::findFiles, false, juce::String ("*") + ending);
        std::sort (files.begin(), files.end(), [] (auto& a, auto& b) { return a.getFileName().compareNatural (b.getFileName()) < 0; });
        for (auto& f : files)
        {
            juce::FileInputStream in (f);
            juce::MemoryBlock start;
            if (! in.openedOk()) continue;
            in.readIntoMemoryBlock (start, maxHeader);
            const auto head = parse (start.getData(), start.getSize());
            if (head.end == 0) continue;                   // not one of ours, or damaged
            auto* o = new juce::DynamicObject();
            o->setProperty ("name", f.getFileNameWithoutExtension());
            o->setProperty ("info", head.json.getProperty ("info", {}));
            items.add (juce::var (o));
        }
        return items;
    }

    bool exists (const juce::String& name) const { return file (name).existsAsFile(); }

    bool load (const juce::String& name, juce::MemoryBlock& to) const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        const auto f = file (name);
        return f.existsAsFile() && f.loadFileAsData (to);
    }

    // Complete, and nothing after the end?
    static bool isValid (const void* data, size_t size)
    {
        const auto head = parse (data, size);
        const auto* shots = head.json.getProperty ("shots", {}).getArray();
        if (head.end == 0 || shots == nullptr) return false;
        juce::int64 floats = 0;
        for (auto& s : *shots)
            for (auto* part : { "ir", "noise" })
            {
                const double n = s.getProperty (part, -1);
                if (! (n >= 0 && n <= 1e8)) return false;
                floats += (juce::int64) n;
            }
        return (juce::int64) (size - head.end) == floats * 4;
    }

    bool save (const juce::String& name, const void* data, size_t size) const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        return file (name).replaceWithData (data, size);   // by way of a temporary file
    }

    bool setInfo (const juce::String& name, const juce::var& info) const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        const auto f = file (name);
        juce::MemoryBlock old;
        if (! f.existsAsFile() || ! f.loadFileAsData (old)) return false;
        auto head = parse (old.getData(), old.getSize());
        if (head.end == 0) return false;
        head.json.getDynamicObject()->setProperty ("info", info);
        const auto text = juce::JSON::toString (head.json, true);
        if (text.getNumBytesAsUTF8() + 64 > maxHeader) return false;
        juce::MemoryOutputStream out;
        out << magic << text << "\n";
        out.write (juce::addBytesToPointer (old.getData(), head.end), old.getSize() - head.end);
        return f.replaceWithData (out.getData(), out.getDataSize());
    }

    // Not File::moveFileTo: it deletes the target first, which on a Mac is the
    // file itself if only upper and lower case change.
    bool rename (const juce::String& from, const juce::String& to) const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        const auto a = file (from), b = file (to);
        if (! a.existsAsFile() || (b.existsAsFile() && ! from.equalsIgnoreCase (to))) return false;
        return std::rename (a.getFullPathName().toRawUTF8(), b.getFullPathName().toRawUTF8()) == 0;
    }

    bool remove (const juce::String& name) const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        const auto f = file (name);
        return f.existsAsFile() && f.deleteFile();
    }

    juce::File file (const juce::String& name) const { return dir.getChildFile (cleanName (name) + ending); }

    // Target curves of the user, for all measurements.
    juce::var curves() const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        const auto f = dir.getChildFile ("curves.json");
        const auto v = f.existsAsFile() ? juce::JSON::parse (f.loadFileAsString()) : juce::var();
        return v.isArray() ? v : juce::var (juce::Array<juce::var>());
    }
    bool saveCurves (const juce::var& v) const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        return dir.getChildFile ("curves.json").replaceWithText (juce::JSON::toString (v));
    }

    // Rooms, by the output that plays in them: { "<output>": {...} }. Only the interface knows what is in one.
    juce::var rooms() const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        return readRooms();
    }
    bool saveRoom (const juce::String& output, const juce::var& room) const
    {
        const std::lock_guard<std::mutex> lk (mtx);
        auto all = readRooms();
        if (room.getDynamicObject() != nullptr) all.getDynamicObject()->setProperty (output, room);
        else all.getDynamicObject()->removeProperty (output);
        return dir.getChildFile ("rooms.json").replaceWithText (juce::JSON::toString (all, true));
    }

private:
    juce::var readRooms() const
    {
        const auto f = dir.getChildFile ("rooms.json");
        auto v = f.existsAsFile() ? juce::JSON::parse (f.loadFileAsString()) : juce::var();
        return v.getDynamicObject() != nullptr ? v : juce::var (new juce::DynamicObject());
    }

    struct Head { juce::var json; size_t end = 0; };       // end: where the floats begin; 0 = invalid

    static Head parse (const void* data, size_t size)
    {
        const auto* p = static_cast<const char*> (data);
        const size_t m = std::strlen (magic);
        if (size <= m || std::memcmp (p, magic, m) != 0) return {};
        const auto* line = static_cast<const char*> (std::memchr (p + m, '\n', std::min (size, maxHeader) - m));
        if (line == nullptr) return {};
        const std::string text (p + m, line);
        if (! httpguard::jsonDepthOk (text)) return {};
        Head h { juce::JSON::parse (juce::String::fromUTF8 (text.data(), (int) text.size())), (size_t) (line - p) + 1 };
        if (h.json.getDynamicObject() == nullptr || h.json.getProperty ("info", {}).getDynamicObject() == nullptr) return {};
        return h;
    }

    static constexpr const char* magic = "VSCM1\n";
    static constexpr const char* ending = ".vscm";
    static constexpr size_t maxHeader = 1024 * 1024;
    juce::File dir;
    mutable std::mutex mtx;
};
