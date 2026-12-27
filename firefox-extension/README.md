# VSC Tab Control (Firefox add-on)

Gives the VSC mixer **play/pause**, **volume** and **level** of every tab in Firefox.

## Why an add-on is required

Two independent limits force this:

1. **Nothing outside Firefox can reach its tabs** in a way that is fit for daily
   use; see below. Chrome and Safari *can* be driven externally — VSC does that
   directly, no add-on needed — but Firefox cannot.
2. **Per-tab volume is impossible from VSC's side for any browser.** Browsers mix
   every tab into a single output stream before CoreAudio sees it, so a process
   tap sees one "Firefox" and cannot separate tabs. Volume has to be applied
   inside the page, on the media elements themselves.

### What newer versions of Firefox offer instead

Looked at in December 2026, with version 162. None of it replaces the add-on:

- **AppleScript**: the dictionary still has windows only, no tabs. Mozilla is
  working on it ([bug 1655268](https://bugzilla.mozilla.org/show_bug.cgi?id=1655268)).
  Worth another look once it is released; it would bring the list of tabs at most.
- **Remote control in the running browser** (WebDriver BiDi): the code is in the
  release, but behind a preference that is off (`remote.experimental.dynamicstart.enabled`),
  and only Nightly has a button for it. It would give VSC the whole browser with
  all its pages and logins, for the sake of a volume control.
- **`--remote-debugging-port`**: works in the release, but Firefox has to be started
  that way every time. Any program on the Mac could then control it without being
  asked, and websites see `navigator.webdriver`, which some of them refuse.

What did change is `captureStream()`, standard since version 149. The level of a
tab is only possible because of it.

## Install (temporary, for development)

Firefox only permanently installs add-ons signed by Mozilla, so for now load it
temporarily — this has to be redone after each Firefox restart:

1. Open `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on…**
3. Select `firefox-extension/manifest.json`

Tabs appear underneath the Firefox row in the VSC mixer's **Apps** tab within a
second or so. For a permanent install the add-on needs signing via
`web-ext sign` and a Mozilla add-on account.

`scripts/sign_firefox_addon.sh` does that; the next build puts the signed add-on
into the app. By hand, or for the public store: `docs/FIREFOX_LISTING.md`.

The id in the manifest is public and must stay as it is once Mozilla has signed a
version: with another one, Firefox takes it for a different add-on.

## Ducking

The reply also lists every tab that VSC turns down for a master, with a factor.
The add-on multiplies the tab's own volume by it and gives the volume back when
the tab is no longer listed, or when VSC cannot be reached. Only `<video>` and
`<audio>` elements can be turned down, not sound made with WebAudio. A tab counts
as playing while the browser marks it as audible, which it does for two to three
seconds after the last sound.

## How it works

The add-on calls VSC with one `POST /api/browser/sync` after the other: it sends the
tab list if that changed, and receives any queued commands in the reply. One round
trip, no server push. VSC says how soon it wants the next one: after 50 or 100 ms
while somebody looks at the tabs or they have roles for ducking, else after 500 ms.

- **Loops** — two independent timers: a fast heartbeat (tab list + commands) and
  a slower scanner that probes one tab at a time. The heartbeat never touches a
  web page: injection can take seconds or never return, and letting it share that
  loop repeatedly killed the extension.
- **Level** — as long as one tab plays, its level is that of the whole browser, which
  VSC measures itself: exact, for every site, and without touching the page. Only
  when several tabs play *and* somebody looks at the meters do pages measure
  (`meter.js`, the same file for both browsers). It listens to the media element with
  `captureStream()`; the element keeps playing on its own way.
  - A capture that starts while an element plays costs a dropout of about 0.1 s in
    Firefox (none in Chrome). Right after `play` it costs none, so that is the only
    moment the add-on does it. A tab that was playing already gets what is left of
    the browser's level when the other tabs are taken away (`TabLevels.h`).
  - The same goes for a tab that cannot be measured: protected media, media from
    another site without permission (Firefox hands out silence, Chrome refuses), and
    sound made with WebAudio. With two such tabs at once, both only say "playing".
  - `mozCaptureStream()`, all there was before version 149, **silences the element**.
    Never use it. Older versions simply do not measure.
- **Listing** — a tab qualifies as soon as it has ever been audible (free, no
  injection) *or* a periodic scan finds a `<video>`/`<audio>` element in it, so a
  YouTube tab you have not played yet is still controllable. A tab is dropped
  **only when it is actually closed**, never on a timer; VSC decides which ones it
  shows. The scan only runs while somebody looks. Tabs that contain no
  media are re-checked at most every 30 s, and only until media is found, which
  keeps the scan cheap with many tabs open.
- **Finding media** — every lookup walks *open shadow roots* as well as the
  document. Modern embedded players (NYTimes, ARD Mediathek and many others) keep
  their `<video>` inside a shadow root, where a plain `document.querySelectorAll`
  cannot see it — such a tab would list (it was audible) but could not be paused,
  metered or turned down. Closed shadow roots remain unreachable by anything.
  The walk is cached for a second.
- **Play/pause** — injected JS pauses everything playing in the tab; if nothing
  was playing, it resumes the first element with content loaded. Pausing the raw
  element is not enough on its own: players with their own state machine (the
  NYTimes one, and most embedded players) put playback straight back, which
  showed up as a brief dropout and nothing more. The element is therefore held
  paused for ~1.5 s so their auto-resume loses, then released so the site's own
  controls keep working. Resuming can also simply be refused — `play()` needs to
  be tied to a user gesture and an injected script is not one — in which case use
  the tab title to jump there and press play in the page.
- **Jump to tab** — clicking a tab's title selects it *and* focuses its window,
  otherwise the tab is switched to in a window that stays behind whatever you are
  looking at.
- **Icons** — the extension fetches the favicon and inlines it as a `data:` URI.
  Handing the UI a bare URL meant it had to load it itself, which fails for sites
  that block hotlinking or need the page's cookies, and the icon then silently
  vanished.
- **Volume** — sets `.volume` on every media element, in all frames (embedded
  players live in subframes). Re-applied every 3 s, because navigating or
  starting a new video resets it.
- **Mute** — uses Firefox's own tab mute, independent of volume.
- **Track info** — whatever the page publishes through the Media Session API
  (title, artist, album, cover), which web players such as Deezer, Spotify web,
  YouTube and SoundCloud all set for the OS media controls. Nothing is inferred:
  a page that publishes none simply shows none. Audio format (sample rate, bit
  rate) is not exposed to the web at all, so it never appears for a tab.

## Limits worth knowing

- **Attenuation only.** `element.volume` caps at 1.0, so the slider stops at
  0 dB — no boost. Boost would need a WebAudio `GainNode`, which breaks on DRM.
- **DRM/EME content** (Netflix, Spotify web) may ignore volume changes; untested.
- **Pure Web Audio sites** (some games, web DAWs) have no media element to
  control, so neither play/pause nor volume applies.

## Security

The add-on talks only to `127.0.0.1:8777`. VSC accepts these requests **only**
from `moz-extension://` and `chrome-extension://` origins — not `*` — because the
control API has no authentication and any web page can reach localhost. A page
cannot forge its `Origin` header, so this keeps ordinary sites out.
