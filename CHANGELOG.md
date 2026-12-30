# Changelog

## 1.5.0

### New
- **Close the window, and VSC goes on in the background.** An icon in the menu bar opens a small panel with the volume of every app and browser tab, the master, headphones or loudspeakers, Mono, Dim, EQ, scenes, and a button that opens the window again. On Linux too, where the desktop has a place for such icons.
- **Hold the Option key while you click that icon**, and the panel also has the output and its channels, the microphone, sample rate and buffer, EQ presets, upmix, ducking, the volumes in numbers and the silent apps. On Linux it is the middle button. The key alone changes between the two while the panel is open.
- **MIDI**: move any fader of VSC with a fader or knob of a MIDI device. Apps, browser tabs, every fader in Routing, the microphone, the loudspeakers, the upmix, the crossover and the bands of the EQ. In Settings, click **Assign faders**, click a fader, move a control. It works with the window closed, too.
- A fader does not jump to where the control stands, which could be loud. It waits until the control comes past it, and a small mark shows where that is.

- **VSC Remote for Android**: every app and browser tab as a tile that you swipe sideways for its volume, with its level and play buttons, and the master, Dim and Mute always at the bottom. **Master** and **Slave** are with every app and tab, and ducking with its amount is above them. Headphones or loudspeakers, corrections, presets, upmix and scenes are one tap away, and so are the EQ, Routing and the rest of VSC. The volume keys of the phone move the master, and a tile in the quick settings mutes the computer.
- VSC in the browser of a phone has a layout of its own: larger things to grab, one EQ band at a time, and wires in Routing that you set with two taps.
- Settings > Other devices shows a code to scan, so that nobody has to type or send the pairing link.

### Fixed
- On a touch screen, a tap on a fader made it jump there. Now it moves with the finger from where it is.
- On a touch screen, the page did not scroll when the finger was on the EQ plot or in Routing.
- A fader or EQ point that was being dragged could jump, even to the top, if a message above it appeared or went away at that moment.
- The level of a loudspeaker was sometimes shown with fifteen digits.

## 1.4.0

### New
- VSC runs on Linux, with PipeWire: everything the Mac version does, except for Audio Units. As `.deb`, `.rpm` and `.tar.gz`, for Intel, AMD and ARM.
- **Input format** in Routing: tell VSC that your DAW plays 5.1.4, or any other format from 1.0 to 9.1.6 and Auro-3D, and it mixes that to what you listen with, from headphones to 9.1.6. The order of the channels can be chosen, and so can every level of the mix.
- **Same loudness**: such a mix is as loud as the original would be on loudspeakers of its own, whatever the music.
- The upmix starts from any format, too: from 5.1 to 5.1.4 it makes the top and leaves the rest alone.
- Loudspeakers in 5.1.4, 7.1.2, 7.1.4, 9.1.4 and 9.1.6.
- A new app icon.

### Changed
- Upmix: left and right keep all of the room sound, and the surround adds to it. So left, right and centre together are always the original, and the front sounds cleaner. In 5.1.2 (called 5.1+2 before) the top is no room sound any more but a quiet, later copy of left and right, like the reflection from a ceiling.

### Fixed
- Sample rate and buffer size in Settings were empty and could not be changed since 1.1.

## 1.3.0

### New
- As loud as stereo: a switch for the upmix that makes it exactly as loud as the stereo it is made from, whatever the music and the sliders (Loudspeakers, Multichannel). It is off at first.
- Routing: **1:1** connects 1 to 1, 2 to 2 and so on, all at once. In Multichannel, **All to L/R** plays everything on left and right.
- Control from other devices is in sync: what you change on a phone or tablet moves in the window on the Mac, and the other way round. Undo takes back the last change, whoever made it.

### Changed
- EQ points and faders are heard while you move them. Before, a quick movement was heard only once the pointer rested.

### Fixed
- A page that had been open for a while could undo what was changed on another device.
- An EQ point dragged on one device while another one switched the mode could end up in the EQ of the other mode.
- A pairing link opened from a mail or a chat in the browser could leave the device without access.
- A device whose pairing has ended says so, instead of that the engine is not running.
- Pulling a line in Routing, a fader or a point in the EQ marked the texts around it.

## 1.2.0

### New
- Reverberation time: every measurement now shows how long the room goes on sounding, from 125 Hz to 4 kHz, also those you already have (Measure, then Furniture).
- Furniture advice in the setup assistant: what brings the room to where it is good for listening, how much of it, and where it goes. Try more or less of each, and curve and drawing follow.

### Changed
- The Firefox add-on needs Firefox 142 or newer. Before, it was 140, which Mozilla's check warned about.

## 1.1.0

### New
- A tour through VSC: it lights up one part after the other, and you can try it right there. It is offered once, and is under Settings > About.
- Channel check under Loudspeakers: switch it on, click a loudspeaker in the drawing, and it makes a short noise. Also with two loudspeakers.
- Undo in Routing also for headphones and 2.0, and for the microphone.
- When something cannot be done, VSC says so. An output or a microphone that cannot be opened says why.
- The bar at the top stays there when you scroll, and fits in one line. A calmer look and shorter hints.

### Fixed
- An app that you had just quit could be started again by VSC.
- An app that was turned down could be at full volume for a moment when it started another process, as browsers do.
- After moving two faders in Apps quickly one after the other, the last value of the first one was lost.
- Undo and **B** could change something that was not on the screen.
- The right mouse button disconnected wires in Routing and moved points in the EQ.
- In a narrow window, the tabs of a browser covered each other in Apps.
- After VSC had started again, an open browser page kept showing what was set before.
- One damaged sample from a plugin or an app could silence a filter until the next start.
- A mistake in one view no longer empties the whole window, and damaged preset or measurement files are kept within limits.
- With two loudspeakers, the drawing shows the channels they are really connected to in Routing.
- An update no longer interrupts all sound of the Mac if the sound device in it is the same.
- Browser plugin: the icon of a page is tried again if it could not be loaded, and old ones no longer pile up in memory.

### Lighter
- The list of headphones is loaded when you open it, and the spectrum rests while nobody looks at it.

## 1.0.0

First public release.

### New
- Installer and uninstaller; the sound device is optional if BlackHole is installed.
- Setup guide that shows what is still missing.
- The controls are in the app window; a browser is no longer needed, but still works.
- New interface: readable plot, one strip per band, level and volume of each app on one scale, usable by keyboard and on a phone.
- Minus and plus at the top right make the whole interface smaller or larger, from 50 to 200 %. The size is remembered.
- Corrections for about 1,100 loudspeakers, loaded from Spinorama when you choose one.
- One place for the sound: the EQ shows the signal chain, what is loaded into each part and whether it is on. Each part is edited by hand there, or loaded from a measurement, the database or your presets.
- Presets are in a list of their own that marks the one in use, instead of a menu that showed the correction. Loading one changes only the EQ; the routing and the microphone EQ saved with it are loaded if you ask for them.
- One undo for loudspeaker and room, also for loading and removing a correction or a preset. A correction keeps its name when you change it, marked as changed.
- The switch of a correction is kept for each output, also after a restart. Before, switching the EQ off for the loudspeakers switched it off for the headphones too.
- The microphone has a view of its own, instead of a switch that turned EQ and routing into those of the microphone.
- A note when the loudspeakers of the Mac play with a correction made for something else.
- Measure your own loudspeakers with a microphone, at up to 25 positions, and get a correction for them. Works for the ones in a Mac, too.
- Loudspeakers have two filter stages: one for the loudspeaker (flat, neutral, warm or your own curve) and one for the room, which cuts resonances in the bass. Each can be switched, compared and edited on its own, and the room stage stays when you load a preset.
- A setup assistant for loudspeakers: draw your room (rectangle, L, T, U or cut corner) with all its measures, and it proposes where to put them and your seat, measures there, shows missing bass, strong reflections and differences between left and right, and says what to move and how far. Every try is compared with the ones before.
- Measuring around the seat is guided: where the microphone goes next, how far from where it is, and whether a position has to be measured again.
- Measurements are stored as files with a name. Load, rename, copy or import them, also from another Mac, and use different ones for loudspeaker and room.
- Compare target curves by ear, equally loud, and tune the correction long after the measurement: curve, split between loudspeaker and room, range, boost, positions and window.
- Headphones and loudspeakers each have their own device and their own channels, such as 3/4 of an interface, under Settings > Output.
- One button switches between headphones and loudspeakers: output, channels, EQ and correction. It also follows when you choose the output of the other one or unplug something.
- Upmix from stereo to 3, 4, 5, 7 or 5+2 loudspeakers, with or without a subwoofer: voices move to the centre, room sound to the surround. 11 ms of delay, off by default, with a setup for each output.
- Routing shows every signal of the upmix with its level and a solo button, also on an output with only two channels, and connects each of them to any outputs.
- Three modes instead of two: headphones, 2.0 / 2.1 and multichannel, each with its own output, EQ and setup. The upmix, subwoofers and measuring are only there where they have a use.
- Bass management: a crossover, also one for each loudspeaker, any number of subwoofers with level, delay and phase, and films in 5.1 and 7.1 without the upmix. Up to 16 channels.
- All loudspeakers and subwoofers are measured in one recording. From that come levels, distances, crossovers, and how several subwoofers work together: the same signal, all seats alike, or absorbing the bass at the back wall.
- A correction for each loudspeaker, and a common one for all subwoofers.
- A plugin in the playback and one in the recording, with their own windows: VST3 or Audio Unit, also those by Apple that come with macOS. Its delay is evened out on the other channels, and it is tested in a separate process before it is used.
- Ducking is set in each row of Apps: master, slave or neither, also for single browser tabs.
- A button installs the browser plugin.
- Every browser tab has its own level meter. Meters glide instead of jumping, and no longer miss peaks.
- Apps lists only what really plays, and keeps it for 10 minutes after the last sound. The rest is one click away.
- Mute for every app; it brings the previous volume back.

### Safer
- The microphone is never on the output unless you switch that on. A preset could do it before. The switch turns itself off when you change the output or the microphone, and when VSC quits.
- Websites can no longer reach the controls. Other devices need a pairing link.
- Quitting or a crash gives the Mac its own sound output back.
- Damaged settings files are replaced with the last good copy instead of being lost.
- VSC asks for microphone access before it opens a sound device.

### Better sound
- VSC 16ch follows the clock of the output device, so the two no longer drift apart.
- No clicks when EQ, routing, bypass or presets change.
- More exact filters for low frequencies at high sample rates.
- Headphone corrections include their headroom, so boosts do not distort.

### Fixed
- Crash when a device changed while it was being closed.
- The saved EQ was cleared at the start in some setups with automatic profiles.
- Quitting could hang right after access from other devices was switched.
- Brave, Edge and Chrome no longer mix up their tabs when used at the same time.
- VSC kept the Mac awake even when nothing was playing.
- Firefox tabs kept showing the first track of a playing page.
- **B** and **⌘Z** did nothing right after a click on a switch.
- A volume typed with a decimal comma was cut off, and an emptied field muted the app.

### Changed
- Needs macOS 14.4.
