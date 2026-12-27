# VSC Tab Control (Chrome extension)

Gives the VSC mixer **play/pause**, **volume** and **level** of every tab in Chrome.
Also works in Edge, Brave and other Chromium browsers.

## Why install this when Chrome is already scriptable?

VSC can drive Chrome without any extension, via AppleScript, and uses that for
plain play/pause. The extension is still worth installing for two reasons:

1. **It does more.** AppleScript gives play/pause for the browser as a whole. The
   extension gives you the tab *list*, plus play/pause, volume, mute and level of each.
2. **It exposes less.** The AppleScript route requires switching on
   *View → Developer → Allow JavaScript from Apple Events*, which lets **any**
   app that can send Apple events run JavaScript in your tabs. With the extension
   installed you can leave that setting off.

Per-tab volume cannot come from VSC's side at all: browsers mix every tab into a
single output stream before CoreAudio sees it, so a process tap sees one
"Google Chrome" and cannot separate tabs. It has to be applied to the media
elements in the page.

## Install (unpacked, for development)

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. **Load unpacked** → select the `chrome-extension/` folder

Tabs appear underneath the Google Chrome row in the VSC mixer's **Apps** tab
within a second or so. Unlike Firefox's temporary add-ons, an unpacked Chrome
extension survives restarts.

## How it works

Identical in behaviour to `firefox-extension/`; see that README for the shared
design (how tabs are discovered and retained, how their level is measured, volume re-application, play/pause
and jump-to-tab semantics). Two things differ, both forced by Manifest V3:

- **Service worker, not a persistent background page.** Chrome kills an idle
  worker after ~30s, which would freeze the tab list. A tiny content script
  (`keepalive.js`) holds a runtime Port open and pings it, which resets that
  timer while any page is open. If the worker is recycled anyway, the next
  connect wakes it and its top-level code restarts the sync loop.
- **No string-code injection.** MV3's `chrome.scripting.executeScript` takes a
  function plus arguments rather than a code string, so the injected helpers are
  real functions here instead of template literals.

## Limits worth knowing

- **Attenuation only.** `element.volume` caps at 1.0, so the slider stops at
  0 dB — no boost. Boost would need a WebAudio `GainNode`, which breaks on DRM.
- **DRM/EME content** (Netflix, Spotify web) may ignore volume changes; untested.
- **Pure Web Audio sites** (some games, web DAWs) have no media element to
  control, so neither play/pause nor volume applies.

## Security

The extension talks only to `127.0.0.1:8777`. VSC accepts these requests **only**
from `moz-extension://` and `chrome-extension://` origins — not `*` — because the
control API has no authentication and any web page can reach localhost. A page
cannot forge its `Origin` header, so this keeps ordinary sites out.
