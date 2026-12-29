#include "NowPlaying.h"

#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>

#include <map>
#include <mutex>
#include <vector>

namespace NowPlaying
{
namespace
{
    // Fields are joined with ASCII Unit Separator rather than a comma: track
    // titles contain commas, quotes and just about everything else.
    constexpr const char* kSep = "\x1F";

    struct Source { const char* app; bool appleMusic; };

    const std::map<std::string, Source>& sources()
    {
        static const std::map<std::string, Source> t = {
            { "com.spotify.client", { "Spotify", false } },
            { "com.apple.Music",    { "Music",   true  } },
            { "com.apple.iTunes",   { "iTunes",  true  } },
        };
        return t;
    }

    // NB: AppleScript reserves short ordinal-like identifiers - `st` is one
    // (as in "1st"), and `set st to ...` is a syntax error on its own. Keep
    // variable names here unambiguous.
    std::string script (const Source& s)
    {
        const std::string app = s.app;
        const std::string sep = "(ASCII character 31)";
        if (s.appleMusic)
            // Music exposes real format data, which is the whole reason for
            // treating it differently from Spotify.
            return "tell application \"" + app + "\"\n"
                   "  if not running then return \"\"\n"
                   "  try\n"
                   "    set t to current track\n"
                   "  on error\n"
                   "    return \"\"\n"
                   "  end try\n"
                   "  set pstate to (player state as string)\n"
                   "  set srate to \"\"\n"
                   "  try\n    set srate to (sample rate of t) as string\n  end try\n"
                   "  set brate to \"\"\n"
                   "  try\n    set brate to (bit rate of t) as string\n  end try\n"
                   "  set kindStr to \"\"\n"
                   "  try\n    set kindStr to kind of t\n  end try\n"
                   "  set persistId to \"\"\n"
                   "  try\n    set persistId to persistent ID of t\n  end try\n"
                   "  return (name of t) & " + sep + " & (artist of t) & " + sep +
                   "         & (album of t) & " + sep + " & \"\" & " + sep +
                   "         & ((duration of t) as string) & " + sep + " & persistId & " + sep +
                   "         & pstate & " + sep + " & srate & " + sep + " & brate & " + sep + " & kindStr & " + sep +
                   "         & ((player position) as string)\n"
                   "end tell";

        // Spotify: no format information exists in its dictionary, and duration
        // is milliseconds rather than seconds.
        return "tell application \"" + app + "\"\n"
               "  if not running then return \"\"\n"
               "  try\n"
               "    set t to current track\n"
               "  on error\n"
               "    return \"\"\n"
               "  end try\n"
               "  set aw to \"\"\n"
               "  try\n    set aw to artwork url of t\n  end try\n"
               "  return (name of t) & " + sep + " & (artist of t) & " + sep +
               "         & (album of t) & " + sep + " & aw & " + sep +
               "         & ((duration of t) as string) & " + sep + " & (id of t) & " + sep +
               "         & (player state as string) & " + sep + " & \"\" & " + sep + " & \"\" & " + sep + " & \"\" & " + sep +
               "         & ((player position) as string)\n"
               "end tell";
    }

    // Music hands artwork back as raw data, which AppleScript cannot base64 for
    // us. Write it to a temp file and read it back here instead. Only done when
    // the track actually changes.
    std::string artworkScript (const Source& s, const std::string& path)
    {
        if (! s.appleMusic) return {};
        const std::string app = s.app;
        return "tell application \"" + app + "\"\n"
               "  if not running then return \"\"\n"
               "  try\n"
               "    set aw to artwork 1 of current track\n"
               "    set d to raw data of aw\n"
               "  on error\n"
               "    return \"\"\n"
               "  end try\n"
               "end tell\n"
               "try\n"
               "  set f to open for access POSIX file \"" + path + "\" with write permission\n"
               "  set eof f to 0\n"
               "  write d to f\n"
               "  close access f\n"
               "on error\n"
               "  try\n    close access f\n  end try\n"
               "  return \"\"\n"
               "end try\n"
               "return \"ok\"";
    }

    std::string runScript (const std::string& src)
    {
        @autoreleasepool
        {
            NSString* s = [NSString stringWithUTF8String:src.c_str()];
            if (s == nil) return {};
            NSAppleScript* a = [[NSAppleScript alloc] initWithSource:s];
            NSDictionary* err = nil;
            NSAppleEventDescriptor* d = [a executeAndReturnError:&err];
            if (err != nil || d == nil) return {};
            NSString* out = [d stringValue];
            const char* text = out.UTF8String;
            return text != nullptr ? std::string (text) : std::string();
        }
    }

    std::vector<std::string> split (const std::string& s)
    {
        std::vector<std::string> out;
        size_t start = 0;
        for (;;)
        {
            auto p = s.find (kSep[0], start);
            if (p == std::string::npos) { out.push_back (s.substr (start)); break; }
            out.push_back (s.substr (start, p - start));
            start = p + 1;
        }
        return out;
    }

    bool readArtwork (NSString* path, std::string& bytes, std::string& mime)
    {
        @autoreleasepool
        {
            NSData* d = [NSData dataWithContentsOfFile:path];
            if (d == nil || d.length == 0 || d.length > 8u * 1024u * 1024u) return false;
            // Sniff the container: Music stores either JPEG or PNG.
            const uint8_t* b = (const uint8_t*) d.bytes;
            mime = (d.length > 3 && b[0] == 0x89 && b[1] == 'P') ? "image/png" : "image/jpeg";
            bytes.assign ((const char*) d.bytes, d.length);
            return true;
        }
    }

    dispatch_queue_t queue()
    {
        static dispatch_queue_t q = dispatch_queue_create ("com.felix.vsc.nowplaying", DISPATCH_QUEUE_SERIAL);
        return q;
    }

    std::mutex mtx;
    std::map<std::string, Track> cache;
    std::map<std::string, double> lastAt;
    std::map<std::string, bool> inFlight;

    void refresh (const std::string& bundleId, const Source& src)
    {
        const std::string source = script (src);
        const bool music = src.appleMusic;
        const std::string app = src.app;
        // Copy the key: a block captures a reference parameter as a reference,
        // and this block outlives the caller's frame. Capturing `bundleId`
        // directly dangled, so every result was cached under an empty key and
        // the lookup by real bundle ID never found anything.
        const std::string key = bundleId;
        dispatch_async (queue(), ^{
            Track t;
            const std::string raw = runScript (source);
            if (! raw.empty())
            {
                auto f = split (raw);
                auto at = [&f] (size_t i) { return i < f.size() ? f[i] : std::string(); };
                t.valid   = ! at (0).empty();
                t.title   = at (0);
                t.artist  = at (1);
                t.album   = at (2);
                t.artUrl  = at (3);
                t.trackId = at (5);
                t.playing = at (6) == "playing";
                t.sampleRate = std::atoi (at (7).c_str());
                t.bitRate    = std::atoi (at (8).c_str());
                t.kind       = at (9);
                t.positionSec = std::atof (at (10).c_str());
                const double dur = std::atof (at (4).c_str());
                // Spotify reports duration in milliseconds, Music in seconds.
                t.durationSec = music ? dur : dur / 1000.0;
            }

            std::string prevId, prevArt, prevMime;
            {
                std::lock_guard<std::mutex> lk (mtx);
                auto it = cache.find (key);
                if (it != cache.end())
                    { prevId = it->second.trackId; prevArt = it->second.artBytes; prevMime = it->second.artMime; }
            }

            if (music && t.valid)
            {
                if (t.trackId == prevId && ! prevArt.empty())
                {
                    t.artBytes = prevArt; t.artMime = prevMime;   // same track, keep the image
                }
                else
                {
                    // In this user's own temporary folder; other users cannot get at it.
                    NSString* path = [NSTemporaryDirectory() stringByAppendingPathComponent:@"vsc-cover-art"];
                    if (runScript (artworkScript (src, path.fileSystemRepresentation)) == "ok")
                        readArtwork (path, t.artBytes, t.artMime);
                    [NSFileManager.defaultManager removeItemAtPath:path error:nil];
                }
            }

            std::lock_guard<std::mutex> lk (mtx);
            cache[key] = t;
            lastAt[key] = CFAbsoluteTimeGetCurrent();
            inFlight[key] = false;
        });
    }
}

//==============================================================================
bool supports (const std::string& bundleId)
{
    return sources().find (bundleId) != sources().end();
}

Track get (const std::string& bundleId)
{
    auto it = sources().find (bundleId);
    if (it == sources().end()) return {};

    std::lock_guard<std::mutex> lk (mtx);
    const double now = CFAbsoluteTimeGetCurrent();
    // Refresh at most once a second: each query is a couple of Apple events, and
    // this is called from the HTTP handler on every UI poll.
    if (! inFlight[bundleId] && now - lastAt[bundleId] > 1.0)
    {
        inFlight[bundleId] = true;
        refresh (bundleId, it->second);
    }
    auto c = cache.find (bundleId);
    return c != cache.end() ? c->second : Track{};
}

} // namespace NowPlaying
