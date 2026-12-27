#include "MediaControl.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

#include <map>
#include <set>

namespace MediaControl
{
namespace
{
    // Per-app AppleScript. Keyed by bundle ID; the three entries are
    // playpause / next / prev. Only apps whose dictionary we have actually
    // verified belong here - a wrong guess produces a silent no-op, which is
    // worse than reporting Capability::None and offering mute instead.
    struct Scripts { const char* playpause; const char* next; const char* prev; };

    const std::map<std::string, Scripts>& scriptTable()
    {
        static const std::map<std::string, Scripts> t = {
            { "com.spotify.client", {
                "tell application \"Spotify\" to playpause",
                "tell application \"Spotify\" to next track",
                "tell application \"Spotify\" to previous track" } },
            { "com.apple.Music", {
                "tell application \"Music\" to playpause",
                "tell application \"Music\" to next track",
                "tell application \"Music\" to previous track" } },
            { "com.apple.iTunes", {
                "tell application \"iTunes\" to playpause",
                "tell application \"iTunes\" to next track",
                "tell application \"iTunes\" to previous track" } },
            { "org.videolan.vlc", {
                "tell application \"VLC\" to play",       // toggles
                "tell application \"VLC\" to next",
                "tell application \"VLC\" to previous" } },
        };
        // Deliberately omitted: QuickTime Player. It can play/pause by script but
        // has no next/previous, and "full" must mean all three commands work —
        // a button that does nothing is worse than one that isn't there.
        return t;
    }

    //--------------------------------------------------------------------------
    // Browsers. Media keys are useless here: they follow the system "now playing"
    // app, so pressing play on Chrome's row starts Spotify if Spotify played last.
    // Driving the browser's own tabs via injected JavaScript is genuinely per-app.
    // Chrome-family and Safari use different scripting verbs for the same idea.
    struct Browser { const char* app; bool safariStyle; };

    const std::map<std::string, Browser>& browserTable()
    {
        static const std::map<std::string, Browser> t = {
            { "com.google.Chrome",         { "Google Chrome",        false } },
            { "com.google.Chrome.beta",    { "Google Chrome Beta",   false } },
            { "com.google.Chrome.canary",  { "Google Chrome Canary", false } },
            { "com.brave.Browser",         { "Brave Browser",        false } },
            { "com.microsoft.edgemac",     { "Microsoft Edge",       false } },
            { "com.vivaldi.Vivaldi",       { "Vivaldi",              false } },
            { "com.apple.Safari",          { "Safari",               true  } },
        };
        return t;
    }

    // Browsers nothing outside them can drive: no AppleScript dictionary at all.
    // Kept separate from the media-key tier deliberately — see Capability docs.
    bool isUnscriptableBrowser (const std::string& bundleId)
    {
        static const std::set<std::string> t = {
            "org.mozilla.firefox",
            "org.mozilla.firefoxdeveloperedition",
            "org.mozilla.nightly",
            "org.torproject.torbrowser",
            "com.operasoftware.Opera",       // Chromium-based but ships no dictionary
        };
        return t.find (bundleId) != t.end();
    }

    // Pause every playing media element in a tab, reporting how many it stopped.
    constexpr const char* kJsPause =
        "(function(){var m=document.querySelectorAll('video,audio'),k=0;"
        "for(var i=0;i<m.length;i++){if(!m[i].paused){m[i].pause();k++}}return k})()";
    // Resume the first paused media element, reporting whether it found one.
    constexpr const char* kJsPlay =
        "(function(){var m=document.querySelector('video,audio');"
        "if(m&&m.paused){m.play();return 1}return 0})()";

    std::string browserToggleScript (const Browser& b)
    {
        const std::string app = b.app;
        const std::string run  = b.safariStyle ? "do JavaScript \"%JS%\" in t"
                                               : "execute t javascript \"%JS%\"";
        auto with = [&run] (const char* js)
        {
            std::string s = run;
            s.replace (s.find ("%JS%"), 4, js);
            return s;
        };
        // Pause whatever is playing across all tabs; if nothing was playing,
        // resume the first tab that has something paused. Mirrors what a user
        // means by "play/pause this browser".
        return "tell application \"" + app + "\"\n"
               "  set n to 0\n"
               "  repeat with w in windows\n"
               "    repeat with t in tabs of w\n"
               "      try\n"
               "        set n to n + (" + with (kJsPause) + ")\n"
               "      end try\n"
               "    end repeat\n"
               "  end repeat\n"
               "  if n = 0 then\n"
               "    repeat with w in windows\n"
               "      repeat with t in tabs of w\n"
               "        try\n"
               "          if (" + with (kJsPlay) + ") = 1 then return\n"
               "        end try\n"
               "      end repeat\n"
               "    end repeat\n"
               "  end if\n"
               "end tell";
    }

    std::string browserProbeScript (const Browser& b)
    {
        const std::string app = b.app;
        return b.safariStyle
            ? "tell application \"" + app + "\" to do JavaScript \"1\" in current tab of front window"
            : "tell application \"" + app + "\" to tell active tab of front window to execute javascript \"1\"";
    }

    // NSAppleScript is not safe for concurrent use; serialise every send.
    dispatch_queue_t scriptQueue()
    {
        static dispatch_queue_t q = dispatch_queue_create ("com.felix.vsc.mediacontrol",
                                                           DISPATCH_QUEUE_SERIAL);
        return q;
    }

    void runScriptAsync (const std::string& source)
    {
        if (source.empty()) return;
        NSString* src = [NSString stringWithUTF8String:source.c_str()];
        if (src == nil) return;
        dispatch_async (scriptQueue(), ^{
            @autoreleasepool
            {
                NSAppleScript* s = [[NSAppleScript alloc] initWithSource:src];
                NSDictionary* err = nil;
                [s executeAndReturnError:&err];   // first call may block on a TCC prompt
                if (err != nil)
                    NSLog (@"VSC MediaControl: AppleScript failed: %@", err);
            }
        });
    }

    // NX_KEYTYPE_* from IOKit/hidsystem/ev_keymap.h (not importable cleanly here).
    enum { kKeyPlay = 16, kKeyNext = 17, kKeyPrev = 18 };

    void postMediaKey (int key)
    {
        // Down then up. Without Accessibility these posts are dropped silently,
        // so callers must gate on accessibilityTrusted() to stay honest.
        for (int down = 1; down >= 0; --down)
        {
            const int mod = down ? 0x0a00 : 0x0b00;
            NSEvent* ev = [NSEvent otherEventWithType:NSEventTypeSystemDefined
                                             location:NSZeroPoint
                                        modifierFlags:(NSEventModifierFlags) mod
                                            timestamp:0
                                         windowNumber:0
                                              context:nil
                                              subtype:8
                                                data1:((key << 16) | mod)
                                                data2:-1];
            if (ev != nil)
                if (CGEventRef cg = [ev CGEvent])
                    CGEventPost (kCGHIDEventTap, cg);
        }
    }

    bool runScriptSync (const std::string& source)
    {
        @autoreleasepool
        {
            NSString* src = [NSString stringWithUTF8String:source.c_str()];
            if (src == nil) return false;
            NSAppleScript* s = [[NSAppleScript alloc] initWithSource:src];
            NSDictionary* err = nil;
            NSAppleEventDescriptor* r = [s executeAndReturnError:&err];
            return err == nil && r != nil;
        }
    }

    // Whether a browser's "allow JavaScript from Apple Events" bridge is on.
    // Probed ASYNCHRONOUSLY and cached: capabilityFor() runs on every UI poll
    // (~10 Hz) and must never run AppleScript inline. Re-probed periodically
    // because the user can flip the setting while we run.
    struct JsState { bool enabled = false, known = false, probing = false; double checked = 0; };
    std::mutex jsMtx;
    std::map<std::string, JsState> jsCache;

    bool browserJsEnabled (const std::string& bundleId, const Browser& b)
    {
        std::lock_guard<std::mutex> lk (jsMtx);
        auto& st = jsCache[bundleId];
        const double now = CFAbsoluteTimeGetCurrent();
        if (! st.probing && (! st.known || now - st.checked > 5.0))
        {
            st.probing = true;
            const std::string src = browserProbeScript (b);
            const std::string key = bundleId;
            dispatch_async (scriptQueue(), ^{
                const bool ok = runScriptSync (src);
                std::lock_guard<std::mutex> lk2 (jsMtx);
                auto& s2 = jsCache[key];
                s2.enabled = ok; s2.known = true; s2.probing = false;
                s2.checked = CFAbsoluteTimeGetCurrent();
            });
        }
        return st.known && st.enabled;
    }
}

//==============================================================================
bool accessibilityTrusted()
{
    return AXIsProcessTrusted();
}

void requestAccessibility()
{
    if (accessibilityTrusted()) return;
    NSDictionary* opts = @{ (__bridge NSString*) kAXTrustedCheckOptionPrompt: @YES };
    AXIsProcessTrustedWithOptions ((__bridge CFDictionaryRef) opts);
}

Capability capabilityFor (const std::string& bundleId)
{
    if (scriptTable().find (bundleId) != scriptTable().end()) return Capability::Script;

    if (auto it = browserTable().find (bundleId); it != browserTable().end())
        return browserJsEnabled (bundleId, it->second) ? Capability::PlayPause
                                                       : Capability::BrowserSetup;

    // Never fall through to media keys for a browser: the key would be delivered
    // to whatever is "now playing", i.e. a different app entirely.
    if (isUnscriptableBrowser (bundleId)) return Capability::BrowserExtension;

    return accessibilityTrusted() ? Capability::MediaKey : Capability::None;
}

bool send (const std::string& bundleId, const std::string& command)
{
    if (auto it = scriptTable().find (bundleId); it != scriptTable().end())
    {
        const char* src = command == "next" ? it->second.next
                        : command == "prev" ? it->second.prev
                                            : it->second.playpause;
        if (src == nullptr || *src == '\0') return false;   // unsupported for this app
        runScriptAsync (src);
        return true;
    }

    if (auto it = browserTable().find (bundleId); it != browserTable().end())
    {
        // Only play/pause: the web has no "next track" to call, and falling back
        // to a media key here would silently control a different app entirely.
        if (command != "playpause") return false;
        if (! browserJsEnabled (bundleId, it->second)) return false;
        runScriptAsync (browserToggleScript (it->second));
        return true;
    }

    if (! accessibilityTrusted()) return false;
    postMediaKey (command == "next" ? kKeyNext : command == "prev" ? kKeyPrev : kKeyPlay);
    return true;
}

} // namespace MediaControl
