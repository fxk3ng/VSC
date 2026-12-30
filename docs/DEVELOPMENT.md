# Building and changing VSC

| Part | Folder | What it is | Licence |
|---|---|---|---|
| Driver | `driver/` | Only on macOS: BlackHole 0.7.1 with other names, sound device "VSC 16ch" (see [driver/README.md](../driver/README.md)). No processing | GPL-3.0 |
| Engine | `engine/` | JUCE 8 app: sound processing, app volumes, control server on port 8777 | AGPL-3.0 |
| Web UI | `webui/` | React, TypeScript, Vite. Copied into the app | AGPL-3.0 |
| Extensions | `chrome-extension/`, `firefox-extension/` | Volume and transport per browser tab | AGPL-3.0 |

VSC runs on macOS and Linux. The engine is one program for both; what each system does in its own way is in `engine/Source/mac/` and
`engine/Source/linux/`, behind the same headers (`SystemAudio.h`, `DeviceList.h`, `AppMixerCore.h`, `NowPlaying.h`, `MediaControl.h`, `BrowserSetup.h`, `AudioUnits.h`, `Platform.h`).
The web UI asks which one it is (`webui/src/system.ts`). More about Linux [below](#linux).

## Signal flow

```
             apps / system audio                         a DAW records
                     │                                   VSC 16ch  ▲
                     ▼                                              │
   ┌─────────  VSC 16ch (loopback)  ──────────┐        ┌───────────┘
   │  OUTPUT path                             │        │  INPUT path (optional)
   │  VSC in → mixer → per-channel EQ → phys  │        │  mic → per-channel EQ → mixer → VSC out
   └──────────────────────┬───────────────────┘        └───────────▲──────────────
                          ▼                                         │
                  physical output                          physical input (mic/interface)
```

There are three modes, `headphones`, `loudspeakers` (2.0 / 2.1) and `multichannel`. Headphones and plain 2.0 take the path in the drawing. With a subwoofer
or in multichannel: VSC in → `Router::process` (faders of the sources, and their wires or `SourceMix`) → plugin → `Upmix` or nothing →
`BassManager` → `SignalPatch` → `Router::finish` (faders of the outputs, master) → EQ → room EQ.

- **Signals** have fixed places: L R C Sub Ls Rs, then Lb Rb, Lw Rw, Tl Tr, Tml Tmr, Tbl Tbr as far as there are any, with a gap for a missing centre or subwoofer. That is also the usual order of the channels in VSC 16ch.
- **What the source is** (`Formats`, `SourceMix`, `ControlSource.cpp`): `formats::channels` has the formats and the orders of their channels, `formats::mix` the usual mix of one set of loudspeakers to another, in fixed steps for whole pairs: single ones become pairs, then top,
  wide, back and side, centre, LFE. Keep these steps the same for all formats, without rules for single channels and without filters. `SourceMix` replaces the wires of the router by gains; `ControlServer::planFor` always makes one except for *Automatic* in stereo and with the upmix, where the wires count. For
  headphones and 2.0 the mix goes to left and right and from there where the first two rows of the wires lead.
- **Same loudness** (`SourceMix`): the K-weighted covariance C of all channels over 3 s; the gain is √(Σ wᵢ Cᵢᵢ / Σ cₒ hₒᵀ C hₒ), w and c the weights of BS.1770, h the mix to loudspeaker o. The faders are in w and h, so they count at once. It is exactly 1 if both are the same. In the first 0.4 s of sound it still assumes in part that no two
  channels have anything in common. With the upmix behind it, left and right are multiplied by what that makes of their power (`Upmix::getGrowth`), and `Settings::before` keeps the upmix from doing it again. Everything is measured, no metadata.
- With a format, `Upmix::Settings::given` says which loudspeakers get something from the source, and `Upmix::makes` what is left to make: whole groups only (centre, surround, top, wide).
- `BassManager` is the crossover: Linkwitz-Riley of 4th order, a frequency for each signal, all bass into the signal Sub. LFE is 10 dB louder and ends at 120 Hz. With the
  upmix the centre goes there 3 dB louder, because it was taken from left and right.
- `SignalPatch` brings the signals to the channels of the output: level, phase, 1/√n for a signal on n outputs, +3 dB if the upmix is on, at most two outputs are used and the centre is not on
  one alone (`Config::lift`). Each output waits (farthest distance − its own) / 343 m/s, a subwoofer also its own delay (at most 80 ms).
- **The upmix leaves the front alone**: left and right are the input less the centre, and never less the ambience; the surround is added. The top is a late, quiet copy of the input and gets nothing of
  the ambience. Both are on purpose, and so are the plain averages without any estimate of how loud centre and ambience are by themselves. Keep it like that; whoever wants to change it asks the maintainer first.
- **As loud as stereo** (`Upmix::Settings::even`): `weigh()` averages K-weighted sums over input x, centre c and ambience a (their powers and what each two have in common) and the top, `balance()` puts the settings into
  |x - Cc + Da|² + 2C²c² + the ambience elsewhere + the top, and the gain is the root of input over output. D is not 0 only above 100 %, where surrounds share a loudspeaker with the front. So a moved slider needs no time to settle. It must know what shares a loudspeaker (`dry`, `centreInFront`) and what
  `SignalPatch` adds (`lift`), and stands still during a solo (`hold`). `GET /api/speakers` has `even`, and `evenDb` while it is in use.
- `OutputPatch::Plan` lists the channels of the device that are used, up to 16, the pair for left and right first; EQ, room EQ, output faders, `outputs` of the meters and `channels` of a measurement
  are in this order. `ControlServer::wiredFor` decides what goes where, `planFor` makes the plan and tells the upmix which surround signals share an output with the front (`Settings::dry`,
  `joined`): those add nothing there up to 100 %, and above that they play without delay and phase, or the output would be a comb filter. Their meters show what they would play (`Upmix::getAlone`). New wires glide; only another list, layout or `split` (a subwoofer is connected) goes through the fade of `OutputPatch`.
- An output without such a setup still has at most eight channels (`numOutputs`).
- A measurement goes past all of it, one channel after the other. The check goes through all of it, one signal after the other.

**Several loudspeakers from one measurement** (`webui/src/bass.ts`, no interface in there). All sweeps are in one recording and overlap (Majdak, Balazs and Laback 2007): the next one starts
`max(1.5, 2.7 L)` s later, L = T / ln(f2/f1), so that its harmonics up to the 3rd land behind the sound of the one before. `Shot.lag` says when each arrived; everything else needs only differences,
so the latency of the devices does not matter.

- `plan()`: levels to the quietest one, distances from the arrival, crossover 80 Hz or half an octave above the lower end of the loudspeaker, level of the subwoofers without what the room adds, and when
  they join in (the whole of both should be heard around each crossover; ±25 ms, both polarities).
- `even()`: Welti and Devantier 2006, without their filters. `absorb()`: the double bass array, with delay and level found by what is left 30 ms after the first wave. A longer window would also accept a delay that is one round trip through the room too long.
- `arriving()`: what one loudspeaker and the subwoofers do together at each place, as set up now. `useStages.ts` designs from it: each loudspeaker on its own above its crossover, all subwoofers one common set
  below 1.1 times the highest one, and the target curve as a set for all channels. Filters in the bass would otherwise undo how the subwoofers work together.
- In tests, `webui/e2e/system.spec.ts` has an engine that really plays: loudspeakers in a calculated room, with the crossover, delays and filters it was sent.

The EQ of the output is two racks in a row: the device stage (`getEq`, headphones or loudspeakers) and the room
stage (`getRoomEq`). Both are kept for each of the two and for each output device; presets hold only the first.
`POST /api/eq` with a `room` object sets both at once, `/api/eq/room` only the second.

A plugin (VST3 or Audio Unit) sits on the side of the apps, so that corrections stay next to the hardware: in the output after the mixer and before the
device stage, in the input after the EQ and before the mixer. `PluginSlot.h` is the audio part (delay of the other channels, fades, exchange
without a click, what to do with NaN); it takes no lock it could wait for. `PluginHost.*` finds, loads and shows plugins, all on the message
thread, and keeps their settings in `plugins.json`. A sweep skips the plugin. Two things keep a bad one from doing harm:

- `Contents/Helpers/vsc-plugin-check` (`PluginCheckMain.cpp`) opens each VST3 plugin in a process of its own for the list, and any plugin for a
  run with noise before the first use. It has 30 seconds. The list of Audio Units comes from macOS, without loading one (`AudioUnits.mm`).
- `plugin-starting.txt` in the settings folder names a plugin while it starts and 30 seconds longer. If it is there at the next start, VSC ended
  in between, and that plugin is left out until the user tries again.

Whatever loads plugins must export no symbols (`-no_exported_symbols`, on Linux `--exclude-libs,ALL`). Many plugins contain JUCE, too, and macOS would merge its symbols
with ours; that crashed in the tests.

MIDI comes in three layers. `MidiDevices.*` opens devices, and only while a fader is assigned or a page wants to assign one. `MidiLogic.h` is
without devices or time: it reads controls (7 and 14 bits, pitch bend, endless knobs), finds the one that is being moved (`Learner`), and lets a fader
wait for its control (`Pickup`). `ControlMidi.cpp` gives each fader a name, such as `app:<id>`, `out:master` or `eq:out:-1:0`, and moves it on a thread
of its own, at most 50 times a second. In the web UI, `midi.tsx` puts a spot on every fader; a new fader needs one, too, and `webui/sync/midi.spec.ts` looks for faders without.

Measurements are one file each (`engine/Source/MeasurementStore.h` describes the format). The engine only checks the
frame and stores them; the web UI calculates the filters (`webui/src/measure.ts`, `useStages.ts`) from the impulse
responses each time. Which measurement plays is known by the label of the stage: `<name>, <curve> · measured (3 positions)`.

The setup assistant calculates in `webui/src/placement.ts`: `propose()` (first placement), `listen()` (what one check shows),
`calibrate()` (fits the room to it), `suggest()` (moves within the limits), `early()` and `explain()` (reflections and their
surfaces). Below a `trust` of 0.3 it suggests nothing. The outline of a room is a list of corners (`roomShape.ts`), empty for a
rectangle; `roomModes.ts` finds the resonances of any outline and is checked against M. Dauge's benchmark for an L. `RoomPlan.tsx` draws
the room and lets the user change it. The tests calculate rooms in another way (`webui/e2e/room.ts`: image sources for rectangles,
`webui/e2e/waves.ts`: finite differences in time for any outline), so that a mistake in one does not hide in the other.

`webui/src/reverb.ts` calculates reverberation times from the same impulse responses (`reverb()`), what furniture changes
(`withThings()`), a proposal (`propose()`) and where it goes (`spotsOf()`); `Furniture.tsx` shows it. The times of a check are kept in
its trial (`rt`), and the amounts that are being tried out in the room (`things`, with the measurement they belong to). Where the numbers
come from: limits from EBU Tech 3276; 10 cm mineral wool from a laboratory report by Rockwool (ISO 354, RW3); rug, curtain, seats and
thin wood from the tables of Sengpiel and pyroomacoustics; bookshelf from two tables on the web that name no source, the lower value of each octave.
`furniture.spec.ts` checks it with decays of a known length and with the mirror-image room.

The input path writes to VSC's output channels; the loopback makes them appear on
VSC's input, where a DAW captures them. By default the mic is injected onto **VSC
3/4** — recordable but *not* monitored by the output path (which defaults to VSC
1/2), so no accidental feedback.

## Build

On a Mac you need CMake 3.22, Node 20 or newer, and Xcode (the full app, for the driver).

```sh
scripts/build_engine.sh       # web UI and engine for this Mac
scripts/build_driver.sh       # driver, into driver/build
scripts/install_driver.sh     # installs that driver; asks for your password, sound stops for a moment
scripts/build_release.sh      # everything for a release, into release/
```

On Linux you need CMake, Ninja, a C++17 compiler, Node, and the packages named at the top of `scripts/build_linux.sh`:

```sh
(cd webui && npm ci && npm run build)
cmake -S engine -B engine/build -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build engine/build
engine/build/VSCEngine_artefacts/Release/vsc-engine      # runs from there
scripts/build_linux.sh                                   # .deb, .rpm and .tar.gz, into release/
```

The packages run on systems that are as new as the one they were built on, or newer. So those of a release are built in a clean Debian 12, for each processor.

The Android app in `android/` needs a JDK 17 or newer and the Android SDK (platform 37.2). `scripts/build_release.sh` builds it, too, if there is an SDK:

```sh
cd android && ./gradlew :app:assembleRelease       # app/build/outputs/apk/release/
```

The first engine build downloads JUCE and cpp-httplib and applies the patch in `engine/patches/` for this system.

After changing a dependency, run `scripts/collect_licenses.sh`. The version number is in `engine/CMakeLists.txt` (the Android app takes it from there),
`webui/package.json` and both `manifest.json` files. The driver has its own in `scripts/build_driver.sh`; raise it whenever the driver
changed, and only then: the installer restarts coreaudiod for another version, and leaves it alone for the same one.

## Test

```sh
ctest --test-dir engine/build                  # DSP, plugins, HTTP rules, and the real app without audio
VSC_TEST_JOBS=2 ctest --test-dir engine/build  # if opening audio is slow on this Mac: fewer apps at once
cd webui && npx playwright test                # web UI against a mocked engine
packaging/test_uninstall.sh                    # uninstaller, in a temporary folder
packaging/test_install.sh                      # when the installer restarts coreaudiod, also there
node browser-extension-test.mjs                # browser extensions, logic
node browser-extension-live-test.mjs           # and in the real Firefox and Chromium, silently, 30 s
android/test.sh                                # Android app, logic
android/test.sh emulator-5554                  # and on a phone or emulator, against webui/dev/mock-engine.mjs, 1 min
```

The app icon is drawn in `packaging/icon/icon.mjs`; `node packaging/icon/make.mjs` makes all files from it, for every system and size.

The pictures and the demo in the README come from the real engine in its test mode, with made-up apps, devices and measurements.
After a change that is visible there (needs `ffmpeg`, takes a minute): `cd webui && npx playwright test -c pictures`

Two pages on one real engine, without audio, as with a phone beside the window on the Mac: `cd webui && npx playwright test -c sync`. `VSC_APP` names the app if it is not in `engine/build`.

For work on the web UI without audio: `cd webui && npm run build && node dev/mock-engine.mjs`.
With a running engine: `npm run dev`.

The app itself has switches for tests: `VSC_TEST_NO_AUDIO=1` opens no device and changes no system setting,
`VSC_TEST_OUTPUTS` names a file with made-up outputs (`uid|channels`), `VSC_TEST_SIGNAL=1` runs the whole chain with a made-up signal,
`VSC_TEST_MIDI` names a file with made-up MIDI devices (lines `+ id|name`, `- id`, `> id b0 07 40`; `real` for those of the computer), `VSC_TEST_PORT` sets the port, `CFFIXED_USER_HOME` (on Linux `HOME`) gives it a settings folder of its own, and
`VSC_TEST_PLUGINS` is searched for plugins instead of the folders of the system (and of the Audio Units only those by Apple are listed). Never
put a real `com.apple.quarantine` on a test plugin, macOS then asks the user about it; `VSC_TEST_QUARANTINE` names another mark. The tests build a plugin that can crash and hang on purpose
(`engine/tests/plugin/`); it is not part of a release.

## Linux

There is no driver. The engine talks to PipeWire (0.3.65 or newer, with WirePlumber) and makes "VSC 16ch" itself: a sink that leads nowhere, whose outputs the engine listens to. It is gone when the engine is,
however that ends, and the session manager brings the apps back to the output they had.

- `Graph.*` is the one connection for everything that is not sound: devices, apps, wires, the default output, the volumes of apps. `Filter.h` is a node with inputs and outputs, asked for sound in every cycle.
  `SoundDevice.cpp` makes an audio device for JUCE of it. All of them share one clock, so there is no `ClockLock` here.
- **Channels.** With headphones, 2.0, 2.1 and the upmix the device has left, right and 14 channels without a name; PipeWire folds a film to stereo. In multichannel without the upmix the channels have the names of the
  loudspeakers that are there. PipeWire cannot rename channels, so a new device takes the place of the old one, under the same name (`Graph::makeDevice`).
- **The device asks for the same cycle as the engine** (`Graph::setCycle`). Else the apps have a longer one for the moment in which the engine opens another output, and one that uses PipeWire directly is sometimes never asked for
  sound again afterwards (6 of 24 changes with `pw-play` 1.0.5, with it 0 of 170). For the same reason a level meter lets go of an app before its connection changes (`Graph::letGo`).
- **Volumes of apps** are the soft volumes of their streams, on top of what the app and the system have set. PipeWire goes on reporting them when they no longer count, which is after every change of the other ones. So they are set
  again after each change that is not the answer to our own (`applyGain`). `vsc-output-guard` takes them back if the engine crashes.
- **WebKitGTK** shows the window. It is loaded while VSC runs; without it, or without a display, the controls are at http://localhost:8777. It is in a process of its own. The patch for JUCE finds it by the names that every system has, and ends that process if VSC crashes.
- To see what is connected: `pw-link -l`, `pw-top`, `wpctl status`. In a virtual machine short cycles drop out without VSC, too: look with `cyclictest`.

- **The icon** (`linux/MenuBar.cpp`) goes over the session bus as a StatusNotifierItem, with a menu as dbusmenu, because GNOME passes no click on. Without a watcher on the bus that shows icons, `isThere()` is false and
  closing minimises the window. Coordinates in `Activate` are where the click was; from the menu there are none, and the panel goes to the end of the desktop's bar.
- **Pages do not notice that they are hidden**, because WebKitGTK is in a window of ours. `platform::saySeen()` tells them; else the closed panel went on asking for levels (275 packets/s, with it 3).

## Things to know on macOS

- **The window and the icon** (`mac/MenuBar.mm`): closing hides the window, and `setInDock` follows whether any window is left, also that of a plugin. The panel is a non-activating `NSPanel`, so the app in front stays there. It closes when it
  loses the keyboard, so a window that opens closes it, too. Opening VSC again arrives as the Apple event `rapp`, which JUCE does not pass on. The size comes from the page (`sizeMenu`).
  The icon belongs to another process, and since macOS 27 `NSApp.currentEvent` need not be the click (Apple TN3212): held keys are asked for with `NSEvent.modifierFlags`. Each click writes a line to the system log:
  `log show --last 5m --predicate 'process == "VSC Engine" AND eventMessage BEGINSWITH "VSC icon"'`.
- **Never force-quit an engine that hangs while it opens a device.** Once, all sound input of the Mac was
  stuck afterwards until `sudo killall coreaudiod`.
- **Restart coreaudiod as rarely as possible.** Apple's `AirPlayXPCHelper` keeps running and seems to register
  itself twice as often after each restart: it was there 1024 times after 10 installations of VSC, and after the 11th
  coreaudiod answered no program within 45 s, with one core at 100 %. Restarting the Mac should clear it. So the installer
  restarts coreaudiod only for another version of the driver, and VSC says that it is waiting if there is no answer within 5 s.
- **Permissions belong to the exact build.** Each local build has a new ad-hoc signature, so macOS may ask
  again or silently deliver silence. `tccutil reset Microphone com.felix.vsc.engine` clears the old answer.
- **`launchctl kickstart` does not restart coreaudiod** while System Integrity Protection is on; `killall` does.
  Never switch that protection off for VSC.
- **Clock:** VSC 16ch follows the clock of the output device through the driver's rate control
  (`engine/Source/ClockLock.*`), so there is no resampling and no slow drift into dropouts.
- **Sleep:** VSC does not count as a reason to keep the Mac awake; an app that plays does.

## Signing with a Developer ID

`build_release.sh` signs ad hoc. With a Developer ID, set `VSC_SIGN_APP` and `VSC_SIGN_PKG` (see the top of the
script), then run `xcrun notarytool submit` and `xcrun stapler staple` on the `.pkg`. The "Open Anyway" step goes away
and permissions survive updates.

## Android app

Kotlin and Compose, without Google services and without any library for the network or the camera. It talks to the same REST API as the web UI, with the token in the
cookie `vsc_pair`.

- `Remote.kt` is the connection and all that is shown: it watches the marks of `/api/changes` and fetches a part when its mark has changed, only while the app is on the screen.
  `Own.kt` keeps a fader where the finger has put it until VSC reports the same. `Volume.kt` has the way of a fader, which has to stay the same as in `RoutingView.tsx` and `MidiLogic.h`.
- `Screen.kt` has the three pages at the bottom, the master above them, and the way back. `Tile.kt` is the volume: `isSideways` decides once, at the end of the touch slop, whether a finger moves it or
  scrolls the page. `RemoteTest.kt` swipes over the tiles at several angles and speeds; no volume may move.
- `WebPage.kt` is one view of the web UI in a WebView, `/?app=` with `eq`, `routing`, `speakers`, `measure`, `mic`, `apps` or `settings`: without the bar, its name in `document.title` for the bar of the app.
  It opens nothing but the paired address; other links go to the browser.
- `Search.kt` asks all neighbours for VSC, only after a tap. Who does not answer like VSC does to a stranger never gets to see the token. `SearchTest.kt` checks that.
- The code in Settings is made in `webui/src/qr.ts` and read with ZXing in the app. `webui/e2e/pairing-code.txt` is the sample that both sides are tested with.
- `targetSdk` is 36. From 37 on, Android asks the user before an app may use the local network, so `ACCESS_LOCAL_NETWORK` has to be asked for while pairing.
- **Who signs it.** Android installs an update only if the same key has signed it. Without `android/signing.properties` (see `app/build.gradle.kts`) the release is signed with the
  debug key of the computer that builds it: good for testing, not for publishing. The key and its password are not in the repository; whoever loses them cannot publish updates any more.

For the picture in the README: `PAIR=<32 letters> node webui/dev/mock-engine.mjs webui/dist 8798`, `adb reverse tcp:8798 tcp:8798`, and share
`http://localhost:8798/?pair=<the same>` with the app.

## Publishing a version

1. Raise the version (see Build), and write what is new into `CHANGELOG.md`. If the interface changed, make new pictures (see Test).
2. `scripts/publish_github.sh "VSC 1.2.0"` prepares the public commit, then `git push github github:main`.
3. Clone the public repository somewhere else and run `scripts/build_release.sh` there. So the installer comes from exactly the source that everybody sees.
4. The same with `scripts/build_linux.sh` in a clean Debian 12, once on ARM and once on x86-64 (on an Apple chip in a virtual machine with Rosetta). Install the packages on the
   oldest and the newest system that they are for: Debian 12 has PipeWire 0.3.65, and the interface looks a little different in older versions of WebKitGTK.
5. `gh release create v1.2.0 --draft` with the files in `release/`, look at it, and publish it.

## Web UI

`App.tsx` is the frame, `Crash.tsx` keeps a mistake in one view from taking the others along. `useEngine.ts` holds the state and what is open, with `useDevices.ts`, `useApps.ts`, `usePlugins.ts` and `useStages.ts` for
their parts, and `useSteps.ts` for undo. All requests go through `api.ts`. Views: `EqView.tsx`
(signal chain from `Chain.tsx`; below it `Editor.tsx`, `Measured.tsx`, `ModelSearch.tsx`, `PresetList.tsx` or `OutputOf.tsx`), `RoutingView.tsx`,
`SignalRouting.tsx` (Routing with more than left and right), `wires.tsx` (its buttons for all lines at once), `SpeakersView.tsx` (with `speakerSetup.ts`; from a measurement `SystemSetup.tsx` with `bass.ts`), `AppsView.tsx`, `MicView.tsx`, `MeasureView.tsx` (from there `Assistant.tsx`, `Recording.tsx` and `Furniture.tsx`); `PluginPanel.tsx` is used in the EQ and the microphone view. Rules, checked in `webui/e2e/clarity.spec.ts`:

**Several pages at once** (`sync.ts`, `ControlSync.cpp`, `webui/sync`). `GET /api/changes` has a mark for each part of the settings. A page looks at the marks four times a second, and every 60 ms
while something moves; when one is new, it fetches that part (`useNews`, or `part` in `usePoll`).

- A mark is made of what the engine holds and of how often a page has changed it (`countChange`), so it never comes back to an earlier one. Without the count, a page that switches
  something on, while another one switches it off again before the next look, would go on showing "on".
- What this page changes itself goes through an `Own`. While it is on its way, and 120 ms longer, no answer is taken over: it may be older than what is shown.
- Something dragged is sent every 40 ms, always the newest, and the next one only after the answer to the last (`Later`, `flush` in `useEngine.ts`), so it is heard on the way and arrives in order.
- Routing sends only what was moved (`useRouting.ts`). The EQ is sent as a whole for each stage: if two devices move points in the same one, the last counts.
- A change from elsewhere is one step for undo per second of movement; in Routing, faders and wires are steps of their own. With another output or mode, the steps are gone: they belong to the EQ of the old one.
- Changes of the EQ, Routing and the loudspeakers name their `place`, the mode and its output (`placed()`). The engine ignores one for another place (`isOutdated`):
  an EQ that is being dragged on the phone while the Mac switches to the loudspeakers must not end up in theirs.
- Filters from a measurement are calculated in the page. After a change from elsewhere it gives up its choice (`others` in `useStages.ts`); otherwise two pages would send theirs in turns.
- A new part of the settings needs its mark in `changesJson()`, and a test in `sync.spec.ts`.

**Touch and phones** (`phone.ts`, `webui/e2e/phone.spec.ts`). `data-touch` on the page: a finger is the pointer; `data-phone`: it is also at most 600 px wide. What is not to grab lets the page scroll
(`touch-action`), and what is has a larger area around it (`grip`). Faders are `Range` in `ui.tsx`: with a finger they move from where they are, as the browser's own would jump to it.

**The panel in the menu bar** (`Menu.tsx`, `/?menu`) is a page of its own, loaded apart from `App.tsx`. With `#more` it also shows `MenuMore.tsx`, below the apps, so that nothing else moves: `MenuBar` sets that
after a click with the Option key, and remembers a height for each of the two. It uses the same hooks for apps, monitor and Routing, and the rows are chosen by `useAppList`, as in the view Apps.

- Blue is only for what is on. A view, a tab or a card that is open is marked in white; the one next step is a white button.
- Nothing moves under the pointer: no state changes the weight of a label, and buttons are disabled instead of hidden.
- Every change to EQ and routing can be undone, with its name. A label ends in ` · changed` after a change by hand (`library.ts`).

**The tour** (`Tour.tsx`, `webui/e2e/tour.spec.ts`) is a list of steps, each with the part of the page it is about (`at`), what opens it (`go`), and for something to try: how to
see that it was done (`did`) and how it goes back (`back`). After a change in a view, look whether its step still fits.

## REST API

The routes are in `engine/Source/Control*.cpp`, by topic: `Sound` (EQ, routing, presets, devices, plugins, meters), `Speakers`, `Apps` (also browsers and scenes), `Measure` and `Sync` (what has changed); `ControlServer.cpp` has the
rest: the page, access, settings. Answers go through `ControlJson.h`; one that refuses has `error`, a text for the user.

Everything is mirrored per side (`…` / `…/in` = output / input).

| Endpoint | Purpose |
|---|---|
| `GET/POST /api/eq` · `/api/eq/in` | Rack `{global, channels[], numChannels}` (+ `bypass` on GET). With `on` in a POST the switch is set too, without it the switch stays |
| `POST /api/eq/bypass` · `/api/eq/in/bypass` | Bypass `{on}`. Kept for each output, not in presets |
| `GET/POST /api/speakers` | Setup of the open output in its mode: `{mode, upmix, layout: "2", "3", "4", "5", "7", "5+2", "5+4", "7+2", "7+4", "9+4" or "9+6" (around you + above), sub, centre, surround, crossover, solo, speakers: [{role, wires: [channels], level, phase, distance, cut, placed}], subs: [{channel, level, delay, phase, back}]}`. `cut`: Hz, 0 full range, −1 the common crossover. `back` is only a note for the interface. POST any part; `speakers` and `subs` may name just the ones that change; `wires: {role: [channels]}`, or `null` for what fits the output. Answers also `outputs`, `delayMs`, `shared` (too few channels), `custom` (wired by hand), `bus` (the signals in the order of Routing) and `outs` (`[{channel, plays}]`, the channels in the order of EQ); both are empty for headphones and plain 2.0 |
| `GET/POST /api/source` | What the apps play: `{format, order, channels: [16 roles or null], even}`, the mix in use as `mix: [[dB or null]]`, channels × `to`, what differs from the usual one in `own: {"Ls>L": dB or null}`, `mixes` (else the wires count), `made` by the upmix, `evenDb`, and to choose from `formats` and `orders`. POST any of `{format: "5.1.4" or "auto"}`, `{order: "smpte", "film", "dts" or "wav"}`, `{channel: {index, role}}` (swaps), `{channels}`, `{even}`, `{level: {from, to, db}}` with `null` for off or `"usual"`, `{mix: {…} or null}` |
| `POST /api/speakers/noise` | A short noise from one loudspeaker, `{role, channel}`; the channel is for one of several subwoofers. Through wires, faders and EQ; in plain 2.0 `L` and `R` through the matrix. 409 if it is off or not connected |
| `POST /api/listening` | `{mode: "headphones", "loudspeakers" or "multichannel", device, channel}` |
| `GET/POST /api/routing` · `/api/routing/in` | Mixer matrix, per-strip gain/phase, master. A POST can have only a part; `null` in a list leaves that one as it is |
| `GET /api/midi` | `{devices, links: [{target, label, device, control, kind, channel, number, connected, at}], pickup, learn, hint, moved}`. `at` (0..1): the fader waits, and the control is there |
| `POST /api/midi` | One of `{open: true}` (keeps the devices open for 5 s), `{learn: "<fader>", label}` (empty = stop), `{remove: "<fader>"}`, `{links}` (all of them, for Undo), `{pickup}` |
| `POST /api/window` | Only on the computer itself: `{do: "show", "hide", "quit", "openMenu", "openMore", "closeMenu" or "sizeMenu", height, more}` |
| `GET /api/changes` | A short mark for each part of the settings (`{sound, mic, routing, …}`). It is another one after a change of that part, and after a start |
| `GET /api/output-devices` · `POST /api/output-device` | List / select output |
| `GET /api/input-devices` · `POST /api/input-device` | List / select input (`{uid}`, `"none"` = off) |
| `GET/POST /api/audio-settings` | Sample rate + buffer size (`{sampleRate, bufferSize, sampleRates[], bufferSizes[]}`) |
| `GET /api/app-mixer` · `POST /api/app-mixer/gain` | Apps with volume (`{available, apps[{id,pid,name,icon,level,gain,inUse}]}`). `icon` is a link. `inUse`: its output runs, or it was heard in the last 10 minutes |
| `GET /api/app-mixer/levels` | Only the levels, for 25 readings a second: `{levels: {"<app id>": 0..1, "<browser>:<tab id>": 0..1 or null}}`. `null`: it plays, but nobody knows how loud |
| `POST /api/browser/sync` | For the browser extensions: `{browser, protocol: 3, rev, open, tabs, levels: {id: [peak, mean square]}}`, `open` and `tabs` only if they changed. Answers `{commands, duck, resend, watched, next}` |
| `GET /api/browser/tabs` · `/api/browser/icon` | Tabs of all connected browsers, and the icon of one |
| `GET /api/setup` | State for the setup guide (`{device, microphone, selected, status}`) |
| `GET /api/spectrum` · `/api/spectrum/in` | Spectra: output `{in,outMono,outL,outR}`, input `{in,proc}` |
| `GET /api/meters` · `/api/meters/in` | Peak meters of `inputs` and `outputs`, and `signals` of the upmix (before their faders) |
| `GET/POST /api/presets`, `/api/presets/{save,load,delete}` | Named presets (EQ + routing, both sides, and the input format; one without a format sets Automatic). `load` with `only: "eq"` sets nothing but the EQ of the output; loading always switches it on |
| `GET /api/measurements` | `{items: [{name, info}], curves, rooms}`: stored measurements without the recordings, the user's target curves, and the rooms of the assistant |
| `GET/POST /api/measurements/file?name=` | A whole file (`application/octet-stream`). A name that exists is refused without `&replace=1` |
| `GET /api/measure` · `POST /api/measure/start` | State of a measurement; start one with `{mic, channel, seconds, levelDb}`. With `then` (a second channel) both sweeps are in one recording, the second one `thenAt` seconds later. `channels: [...]` (places in `outs`) for any number, or `signals: [roles]` through crossover, wires and EQ; `starts` says when each begins |
| `POST /api/measurements/room` | `{output, room}`: room, placement and earlier tries for the assistant, one per output, in `rooms.json`. Without `room` it is removed |
| `POST /api/measurements/{info,rename,delete,show,curves}` | Settings of a measurement, its name, the file in the Finder (only on this Mac), target curves |
| `GET /api/plugins` · `/api/plugins/found` | What is in the two chains, `{playback, recording, searching, …}`, and the list of what is installed |
| `POST /api/plugins/search` | Look for plugins; with `{again: true}` also at those that did not work |
| `POST /api/plugins/{use,undo,switch,window,channels}` | `{chain: "playback" or "recording"}` and `id` (empty = none), `on`, `show`, or `first` and `count`. Only plugins from the list, never a path. Status 400 and `error` if one does not work |
| `GET /api/levels` | Diagnostic signal meters and counters of the audio callbacks |
