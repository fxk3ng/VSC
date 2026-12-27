#pragma once

#include <string>

//==============================================================================
// MediaControl - transport (play/pause, next, previous) for other applications.
//
// macOS offers no single API for this, so capability is tiered per app:
//
//   Script       - the app ships an AppleScript dictionary (Spotify, Music,
//                  VLC...). Reliable, genuinely per-app, all three commands.
//                  Costs an Automation TCC prompt per target app.
//   PlayPause    - a browser we can drive by injecting JavaScript into its tabs
//                  (Chrome family, Safari). Genuinely per-app, but play/pause
//                  only: the web has no "next track" to call.
//   BrowserSetup - a browser we COULD drive, but its JavaScript-from-Apple-Events
//                  bridge is switched off. The UI should point the user at the
//                  setting rather than silently falling back to media keys.
//   BrowserExtension - a browser nothing outside it can reach (Firefox has no
//                  scripting dictionary at all). Only the VSC extension can
//                  control it. Explicitly NOT MediaKey: a media key pressed on
//                  Firefox's row is delivered to whatever is "now playing", so
//                  it would start Chrome instead - which is exactly what users
//                  hit before this tier existed.
//   MediaKey     - synthesised system media keys. NOT per-app: they go to
//                  whatever macOS considers the current "now playing" app, so
//                  pressing them on a browser row can control Spotify instead.
//                  Only sensible for apps we cannot reach any other way
//                  (Firefox ships no scripting dictionary at all). Requires
//                  Accessibility permission - without it CGEvent posts are
//                  silently dropped.
//   None         - nothing applies; the caller should fall back to muting via
//                  per-app gain, and must not present that as a pause.
//
// Commands are dispatched asynchronously: a first-time Automation prompt blocks
// the Apple event until the user answers it, which must never stall the HTTP
// thread.
//==============================================================================
namespace MediaControl
{
    enum class Capability { None, Script, PlayPause, BrowserSetup, BrowserExtension, MediaKey };

    // What transport control, if any, is available for this bundle ID. Cheap:
    // browser probing happens on a background queue and this returns the cached
    // answer, so it is safe to call on every UI poll.
    Capability capabilityFor (const std::string& bundleId);

    // "playpause" | "next" | "prev". Returns false only if no path applies;
    // a true return means "dispatched", not "the app obeyed".
    bool send (const std::string& bundleId, const std::string& command);

    // Media keys are silently ignored without this. Manual System Settings
    // toggle - there is no one-click grant.
    bool accessibilityTrusted();

    // Shows the system prompt offering to open System Settings. No-op if
    // already trusted.
    void requestAccessibility();
}
