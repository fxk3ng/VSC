#pragma once

#include <string>

//==============================================================================
// NowPlaying - what a player application is currently playing.
//
// Sourced from each app's AppleScript dictionary, so it only works for apps that
// ship one. What is available differs per app and is NOT uniform:
//
//   Music / iTunes - title, artist, album, cover art (raw data), and real format
//                    information: sample rate, bit rate and kind.
//   Spotify        - title, artist, album and an artwork URL. Spotify exposes no
//                    format information at all, so sampleRate/bitRate stay 0.
//   everything else- nothing. Deezer's desktop app, for instance, ships no
//                    dictionary. Web players are covered separately, by the
//                    browser extension reading the Media Session API.
//
// Queries are cached and refreshed on a background queue: an Apple event costs
// tens of milliseconds and this is read from an HTTP handler.
//==============================================================================
namespace NowPlaying
{
    struct Track
    {
        bool valid = false;       // the app is running and has a current track
        bool playing = false;
        std::string title, artist, album;
        std::string artUrl;       // remote image URL (Spotify)
        // Embedded artwork (Music). Kept as raw bytes and served from its own
        // endpoint rather than inlined: a cover is a few hundred KB, and the UI
        // polls this several times a second.
        std::string artBytes, artMime;
        std::string kind;         // e.g. "Apple Music AAC audio file"
        std::string trackId;      // to notice a track change without re-reading art
        int sampleRate = 0;       // Hz, 0 = not exposed by this app
        int bitRate = 0;          // kbps, 0 = not exposed by this app
        double durationSec = 0;
        double positionSec = 0;
    };

    // True if this bundle ID is an app we can ask at all.
    bool supports (const std::string& bundleId);

    // Cheap: returns the cached answer and refreshes in the background.
    Track get (const std::string& bundleId);
}
