<p align="center">
  <img src="docs/images/icon.png" width="112" alt="">
</p>
<h1 align="center">VSC</h1>
<p align="center">
  <b>The sound controls your computer doesn't have.</b><br>
  A volume for every app, an equalizer for everything you hear, and loudspeakers that fit your room.
</p>
<p align="center">
  macOS 14.4+ and Linux with PipeWire · Free and open source (AGPL v3) · No account, no ads, no tracking
</p>
<p align="center">
  <a href="https://github.com/fxk3ng/VSC/releases/latest"><b>⬇️ Download</b></a> &nbsp;·&nbsp;
  <a href="docs/MANUAL.md"><b>📖 Manual</b></a> &nbsp;·&nbsp;
  <a href="https://ko-fi.com/fxk3ng"><b>☕ Support VSC on Ko-fi</b></a>
</p>

<p align="center">
  <img src="docs/images/demo.gif" alt="Half a minute with VSC: turning down one app and muting one browser tab, loading a headphone correction, dragging the equalizer, stereo on 7.1 loudspeakers, routing, planning the room, and choosing a target curve for measured loudspeakers">
</p>

VSC is a virtual sound card. Your computer plays into the device **VSC 16ch**; the app **VSC Engine** takes that sound, processes
it and sends it to your real loudspeakers, headphones or audio interface. You control it in its window, in a browser or, if
you allow it, on a paired phone or tablet.

## What it does

**🎚️ A volume for every app.** With level, mute and play/pause, and with the browser plugin also for every single tab.
Mark a call as master, and the music gets quieter while it plays.

**🎧 Headphones the way they should sound.** Corrections from [AutoEq](https://github.com/jaakkopasanen/AutoEq), about 8,800
profiles, and an equalizer to change them by ear.

<table>
  <tr>
    <td width="50%"><img src="docs/images/apps.png" alt="Volume, level, ducking and mute for each app and browser tab"></td>
    <td width="50%"><img src="docs/images/eq.png" alt="Equalizer with a headphone correction and the live spectrum"></td>
  </tr>
  <tr>
    <td align="center"><sub>Every app and every tab on its own</sub></td>
    <td align="center"><sub>A correction for your headphones, and the EQ to tune it</sub></td>
  </tr>
</table>

**🔊 Stereo on all your loudspeakers.** The upmix moves voices to the centre and lets the surrounds play the room sound, for 3.0
to 9.1.6, with 11 ms of delay. Films in 5.1 and 7.1 play as they are.

**🎬 Any format in, any loudspeakers out.** Mixing in 5.1.4 and want to hear it in stereo, on headphones or in 5.1? Choose the format of your DAW,
and VSC mixes it down, or up, as loud as the original. The order of the channels and every level of the mix are yours to change.

**🎛️ Routing.** 16 channels to any outputs, with level, phase and solo. Headphones, stereo and multichannel each keep their
own device, channels and sound, and one button switches between them.

<table>
  <tr>
    <td width="50%"><img src="docs/images/loudspeakers.png" alt="A 7.1 setup with the upmix, crossover and the level of each loudspeaker"></td>
    <td width="50%"><img src="docs/images/routing.png" alt="The signals of the upmix with faders and lines to the outputs"></td>
  </tr>
  <tr>
    <td align="center"><sub>Upmix and bass management for up to 9.1.6</sub></td>
    <td align="center"><sub>Every signal goes where you want it</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/formats.png" alt="A mix in 5.1.4 on two loudspeakers: the ten channels, their lines and the level of each"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>A mix in 5.1.4 on two loudspeakers, as loud as on ten</sub></td>
  </tr>
</table>

**📐 A good place for loudspeakers and seat.** Draw your room, and VSC proposes where everything goes. After a measurement it
shows missing bass and strong reflections, and says what to move and how far. It also measures the reverberation time and proposes
furniture against it: how much rug, curtain or bookshelf, where, and what that will change.

**🎤 Measuring and correcting.** With a microphone, at up to 25 positions: one stage corrects the loudspeaker, another one the
room. Compare flat, neutral, warm and your own curves, all equally loud. About 1,100 loudspeakers also have ready-made
corrections from [Spinorama](https://www.spinorama.org).

<table>
  <tr>
    <td width="50%"><img src="docs/images/room.png" alt="Setup assistant with an L-shaped room, loudspeakers and seat"></td>
    <td width="50%"><img src="docs/images/measurement.png" alt="Measured loudspeakers before and after the correction, with the target curve"></td>
  </tr>
  <tr>
    <td align="center"><sub>Your room, any shape, with a proposal</sub></td>
    <td align="center"><sub>Measured, corrected, and compared by ear</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/furniture.png" alt="Reverberation time before and after, the room from above with rug, curtain and absorbers, and the amount of each"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>How long the room goes on sounding, and what a rug or a curtain would change</sub></td>
  </tr>
</table>

**🔈 Subwoofers.** Any number, with crossover, level, delay and phase. From a measurement VSC sets them up so that all seats
sound alike, or so that those at the back wall absorb the bass.

**🎚 Real faders.** Give any fader of VSC to a fader or knob of a MIDI device: click it, move the control, done. For apps, tabs, channels,
loudspeakers and the EQ, also with the window closed.

<img src="docs/images/midi.png" alt="Volumes of apps with the MIDI control of each, and a strip that says: now move a fader or knob on your device for Games">

**🪟 Out of the way.** Close the window and VSC goes on. Its icon in the menu bar has the volume of every app and tab, the master, your
scenes, and the way back to the window. Hold ⌥ while you click it for devices, sample rate, buffer, EQ presets and exact levels.

<p align="center"><img src="docs/images/menu.png" width="380" alt="The panel under the icon in the menu bar: headphones or loudspeakers, the master, Mono, Dim, EQ, scenes, and the volumes of apps and browser tabs"></p>

**📱 Remote for Android.** Your apps and tabs as large tiles: swipe one sideways and it gets louder or quieter. The master is always under your
thumb, and **Master** or **Slave** decides for each app and tab who gets quieter for whom. Headphones, loudspeakers, corrections, EQ and Routing
have pages made for the phone. Scan a code once and it is paired.

<p align="center"><img src="docs/images/android.png" width="760" alt="Three pages of the app on a phone: the mixer with scenes, ducking, apps and tabs and the master at the bottom; the sound with headphones or loudspeakers and the corrections; the EQ with one band to edit"></p>

**🎙️ Microphone and plugins.** Equalize a microphone and record the result. Put a VST3 plugin, or on a Mac an Audio Unit, into
the playback and one into the recording.

<sub>The pictures show VSC itself, in its test mode. Apps, tracks, device names, spectrum and room are made up.</sub>

## What you need

| | |
|---|---|
| **Mac** | macOS 14.4 or newer. Developed on Apple silicon; the app also contains the Intel version, which nobody has tried yet |
| **or Linux** | with PipeWire 0.3.65 or newer and WirePlumber, on Intel, AMD or ARM: Ubuntu 24.04, Debian 12, Fedora, and newer ones |
| **Volume for browser tabs** | the browser plugin: for Firefox [from Mozilla's store](https://addons.mozilla.org/firefox/addon/vsc-tab-control/), for Chrome, Brave, Edge and other Chromium browsers it comes with VSC |
| **Measuring** | a microphone, best a measurement microphone with its calibration file |
| **Remote for Android** | Android 8 or newer, in the same network. Any other phone or tablet can use its browser instead |
| **More than two loudspeakers** | an audio interface with enough outputs |

**VSC is young.** So far it has been used on one Mac. The Linux version is new and has been tested in virtual machines only. The multichannel setup, the ways to combine subwoofers and
the advice of the setup assistant have been tested in calculated rooms only. Reports from real ones help most.

## Install on a Mac

VSC has no paid Apple certificate, so macOS stops the installer once.

1. Download the `.pkg` file of the [latest release](https://github.com/fxk3ng/VSC/releases/latest) and open it. macOS says it could not check it. Click **Done**, not "Move to Trash".
2. Open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to VSC.
3. Follow the installer. Sound stops for a moment while the sound device is added.
4. Open **VSC Engine** in your Applications folder and click **Allow** when macOS asks:
   - **Microphone:** macOS uses this name for any sound input. VSC only listens to its own device until you choose a microphone.
   - **System audio recording:** for the volume of each app.
5. The setup guide in the window shows what is left: choose your loudspeakers or headphones, then set the output of your Mac to **VSC 16ch**.
   After that, a short tour shows you around.

To check your download first, run `shasum -a 256` with the file in Terminal and compare the result with `SHA256SUMS.txt`.

**You already use BlackHole 16ch?** Click **Customize** in the installer and leave out "Sound device". VSC then uses BlackHole.

**Remove:** open **Uninstall VSC** in Applications → Utilities. It asks whether to keep your settings, which are in
`~/Library/Application Support/VSC`.

## Install on Linux

1. Download the file for your system from the [latest release](https://github.com/fxk3ng/VSC/releases/latest) and install it in a terminal. For a computer with an
   ARM processor take the one with `arm64` or `aarch64` in its name.
   - Ubuntu, Debian, Mint: `sudo apt install ./vsc_1.5.0_amd64.deb`
   - Fedora: `sudo dnf install ./vsc-1.5.0-1.x86_64.rpm`
   - Others: unpack the `.tar.gz` anywhere and start `usr/bin/vsc`
2. Open **VSC** from your applications.
3. The setup guide in the window shows what is left: choose your loudspeakers or headphones, then click **Use VSC as the output**.

There is no driver: the sound device is there while VSC runs. When you quit VSC, your old output is back by itself. `vsc --quit` ends it from a terminal.
Without WebKitGTK the controls open in your browser instead of a window.

**Remove:** `sudo apt remove vsc` or `sudo dnf remove vsc`. Your settings stay in `~/.config/VSC`.

## Install the remote for Android

1. On the phone, download `VSC-Remote-1.5.0.apk` from the [latest release](https://github.com/fxk3ng/VSC/releases/latest) and open it. Android asks once whether your
   browser may install apps.
2. On the computer, open **VSC > Settings > Other devices** and switch on **Allow control from paired devices in your network**.
3. In the app, tap **Scan the code**.

It asks for the camera to scan the code, and for nothing else. Without the camera, paste the link that is next to the code.

## Browser tabs

The browser plugin gives you a volume for each tab.

- **Firefox:** add [VSC Tab Control](https://addons.mozilla.org/firefox/addon/vsc-tab-control/) from Mozilla's store. It stays installed and updates itself.
  The button in VSC 1.5.0 still shows the old way, which lasts only until you quit Firefox.
- **Chrome, Brave, Edge and other Chromium browsers:** click **Install the plugin** in Settings. VSC opens the right page. Switch on Developer mode and drag the folder in. The plugin stays
  installed. Leave Developer mode on, or the browser turns it off.

**No sound, or something missing?** See [If something is wrong](docs/MANUAL.md#if-something-is-wrong).

## Private by design

- **No account, no tracking, no ads**, and no server of VSC that could know you.
- **The internet is used only for** the list of headphone profiles when you click **Update list**, the loudspeaker corrections you ask
  for (both from GitHub), and the small icons of the websites you have open. Plugins are programs of other makers and may go to
  the internet on their own.
- **The microphone is never on your loudspeakers** unless you switch that on.
- **Control from other devices is off** until you switch it on, and needs a pairing link. It is not encrypted, so use it only in a network
  you trust.

## How it works

The [manual](docs/MANUAL.md) describes every view and how VSC calculates: the upmix with its measured quality, the filters from a
measurement, the subwoofers and the advice for your room, with the papers behind them.
[DEVELOPMENT.md](docs/DEVELOPMENT.md) has the signal flow, the API and the tests.

## Build it

You need Xcode, CMake 3.22 and Node 20 or newer.

```sh
scripts/build_release.sh      # installer, browser plugins, Android app, source and checksums, into release/
ctest --test-dir engine/build # after scripts/build_engine.sh
```

## Take part

Bug reports, measurements from real rooms and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md) has the few rules.

VSC has nothing to buy and nothing to unlock. If it is useful to you, you can support its development on
[Ko-fi](https://ko-fi.com/fxk3ng).

## Licence

Engine, web interface and browser plugins: [GNU AGPL v3 or later](LICENSE). Sound device: GNU GPL v3, a [modified build](driver/README.md)
of [BlackHole](https://github.com/ExistentialAudio/BlackHole) by Existential Audio, which does not make or support VSC. The
headphone corrections are part of VSC (AutoEq, MIT). The loudspeaker corrections are not: VSC loads them from Spinorama when you ask
for them, and they may not be used commercially ([CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)). All
licences: [licenses.txt](webui/public/licenses.txt). VST is a registered trademark of Steinberg Media Technologies GmbH.

What changed: [CHANGELOG.md](CHANGELOG.md).
