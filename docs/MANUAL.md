# VSC manual

How to use VSC, and how it calculates. Installing it is in the [README](../README.md), building it in [DEVELOPMENT.md](DEVELOPMENT.md).

- [Use](#use)
- [Plugins](#plugins)
- [Loudspeakers and subwoofers](#loudspeakers-and-subwoofers)
- [All lines at once](#all-lines-at-once)
- [Upmix](#upmix)
- [Measuring loudspeakers](#measuring-loudspeakers)
- [If something is wrong](#if-something-is-wrong)

## Use

Open **VSC Engine**. The same controls are also at <http://localhost:8777> in any browser on this Mac. New here? **Settings > About > Tour** shows you around.

| Where | What you can do |
|---|---|
| EQ | On top the signal chain, from your apps to the output: what is loaded into each part, and a switch to hear the difference. Click a part to open it below. **Edit by hand**: drag a point for frequency and gain, scroll on it for the width, double-click for a new one. Or load a **Measurement**, a correction from the **Database**, or one of **Your presets**. Every step can be undone |
| Headphones, 2.0 / 2.1, Multichannel | The three buttons at the top switch the output, the EQ and the correction in one go, and show only what this mode has a use for. Choose the device and the channels of each under EQ > Output or Settings > Output |
| Loudspeakers | Which ones you have, where they are connected, a check by ear, subwoofers, crossover and the upmix, see below. Not with headphones |
| Routing | Pull a line from an upper dot to a lower one. **1:1**, and in Multichannel **All to L/R**, set all lines at once, see [below](#all-lines-at-once). With more than two loudspeakers, one page has their signals on the way to the outputs, the other one what your apps play into them. |
| Microphone | The way of a microphone into VSC, for recording: which one, its EQ, a plugin, and the channels it goes to |
| Apps | Volume, mute and transport for each app. At 0 dB an app plays untouched; at any other volume it runs through VSC. **Master** and **Slave** set who lowers whom; press the lit one again to leave an app out |
| Measure | The setup assistant for placement and measurement, single measurements, and the stored ones, see below |
| Settings | Devices, format, browser plugin, access from other devices, tour and setup guide |

Blue always means: this is on, you hear it. What you are only looking at is marked in white.

A **preset** keeps the EQ of the headphones or the loudspeaker under a name. The routing and the microphone EQ are saved with it,
but loading a preset changes only the EQ, unless you tick the box below the list. The room correction is not part of a preset.
After a change by hand the name stays and "changed" stands next to it.

The three modes can be on different devices or on one: with loudspeakers on channels 1/2 and headphones
on 3/4 of the same interface, the switch fades one out and the other in (about 40 ms) without opening the
device again. **As in Routing** uses up to eight channels of a device the way you connect them there, and with a subwoofer or in **Multichannel** up to 16, as set up in **Loudspeakers**;
a pair always gets the left and right of Routing. If a pair is missing, for example because an interface has
fewer channels at 192 kHz, VSC stays silent and says so instead of playing somewhere else.

Keyboard:

| Where | Keys |
|---|---|
| Everywhere | **⌘Z** undoes, **B** switches the open part of the chain off and on |
| A point in the EQ | Tab to it, arrow keys to move it, **+** and **−** for the width, Delete to remove it |
| A dot in Routing | Enter, arrow keys to choose the other end, Enter to connect |
| Comparing a measurement | **0** to **9** for the curves, **R** for the room correction |

**−** and **+** at the top right change the size of the whole interface; click the percentage for 100 %.

Closing the window keeps the sound running; click VSC Engine in the Dock to get it back. **⌘Q** quits
VSC and gives the Mac its own output back.

## Plugins

Click **Plugin** in the signal chain, in **EQ** for everything you hear or in **Microphone** for what you record, and choose one.
**Open window** shows its own controls. The switch on the card lets you compare, **Remove plugin** takes it out, **Undo** brings it back.

- VSC uses effects that are **VST3 plugins** or **Audio Units**, among them those by Apple that every Mac has (AUGraphicEQ, AUDynamicsProcessor,
  AUMatrixReverb and others). Not instruments, not the older VST2, not app extensions (Audio Unit version 3), and on Apple silicon no plugins
  made only for Intel. **What is not in the list** names what was left out, and why.
- In the playback it works on channels 1 and 2, before the correction for headphones or loudspeakers. It stays when you change the
  output, but each output remembers whether it is on. It is not part of a preset.
- At the microphone it comes after the EQ. With several inputs, you choose the pair or the one it works on.
- Some plugins delay the sound. VSC shows by how much and delays the other channels equally. The delay stays while the plugin is only switched
  off, so that switching does not jump; **Remove plugin** takes it away. In videos, a long delay puts the picture ahead of the sound.
- VSC tests each plugin in a separate process before it is used for the first time. One that crashes or hangs is not loaded. If VSC still
  ends while a plugin starts, it leaves that plugin out the next time. **A plugin that crashes later, while it plays, ends VSC**; the Mac
  then gets its own sound output back.
- Measurements of loudspeakers never go through a plugin.

**macOS blocks a plugin:** it was downloaded, and Apple does not know its maker. "Open Anyway" in System Settings is meant for apps and does
not help here (seen on macOS 27). If you trust the maker, take the mark of the download away in Terminal, with the path of the plugin:
`xattr -dr com.apple.quarantine "/Library/Audio/Plug-Ins/VST3/Name.vst3"`. VSC shows this command, too.

## Loudspeakers and subwoofers

There are three modes, each with its own output, EQ and setup:

- **Headphones**: no loudspeaker, no measuring.
- **2.0 / 2.1**: left and right, and with **Subwoofer** a crossover. Any number of subwoofers.
- **Multichannel**: 3.0, 4.0, 5.0, 7.0 and 5.0+2 (two at the top), each also with subwoofers (3.1 to 5.1+2). 4.0 is left, right and two
  surrounds, without a centre. Films play as they are: VSC 16ch takes L R C LFE Ls Rs Lb Rb on channels 1 to 8. The **Upmix** makes these channels out of stereo.

**Channel check** is there in 2.0, too. The noise then goes where **Routing** leads left and right.

Under **Loudspeakers > By hand**:

1. Choose the loudspeakers you have. The channels come from Audio MIDI Setup, if you told your Mac there where they are.
2. Switch **Channel check** on and click the loudspeakers in the drawing, one after the other. Each makes a short noise while everything else is silent, and you see
   its channel. If the wrong one plays, choose another channel beside the drawing.
3. Set its distance, so that the sound of all arrives together, and its level.
4. **Crossover** is where the subwoofers take over (80 Hz is usual). Under **Bass**, a small loudspeaker can have a crossover of its own, and a large one **Plays all of it**.
   The subwoofer channel of a film (LFE) plays up to 120 Hz and 10 dB louder, as it is meant to.

**Add subwoofer** connects another one. All get the same signal and share the level (1/√n each), and each has a level, a delay and Ø of its own.

**From a measurement** does steps 3 and 4 for you. In **Measure**, make a **New measurement**: VSC plays one sweep from each loudspeaker and each
subwoofer, all in one recording, about 21 s per position for 7 of them. **Use this measurement** then shows level, distance and
crossover of each, and with several subwoofers three ways to use them. Click one and you hear it:

- **Same signal**: all play the same.
- **All seats alike**: level, delay and phase of each, so that the bass differs least from seat to seat. Measure **Sofa** or an own grid over all seats for it.
- **Absorb**: for subwoofers in front of you and at the wall behind you. Those behind play the same upside down, as late as the sound needs
  to get there, and take in the wave instead of letting it come back. The room then booms much less. It works best with the
  same subwoofers at the same places on both walls, and up to about 170 Hz divided by the distance between two of them in metres.

For each way it says how much the seats differ, how fast the bass dies away and how loud it is, all calculated from your measurement. It also tells you if a
subwoofer is too quiet, does not join well at the crossover, or if a loudspeaker seems to be connected the wrong way round. Type one distance, from the first loudspeaker to the
microphone; the others follow from when the sound arrives. The distance of a subwoofer also makes up for its own delay, so it can be longer than it is.

**Correct with EQ** leads to the correction: each loudspeaker gets filters of its own, all subwoofers the same ones, so that they go on
working together, and the target curve is for all alike. **Check at position 1** measures again through everything.

So far this is tested in calculated rooms only. In one of 6 x 4 x 2.5 m with two subwoofers at each end, **Absorb** halved the time in which the bass dies away.

## All lines at once

Buttons in **Routing**. The one that is lit is how the lines are now, and **Undo** brings the old ones back.

- **1:1** connects 1 to 1, 2 to 2, 3 to 3 and so on. All other lines go away.
- **All to L/R**, only in **Multichannel**, connects all left ones to the left, all right ones to the right and the centre to both. The channels of VSC count as films use them: 1 L, 2 R, 3 centre, 4 subwoofer, 5 and 7 left,
  6 and 8 right, and above that odd ones left, even ones right. The subwoofer channel stays out, as is usual for stereo (ITU-R BS.775).

The buttons change lines only, never a fader. From your apps, every line plays at full level, so films get louder than usual in stereo: ITU-R BS.775 takes the centre and the surround channels down by 3 dB.
For the same, turn the faders of 3 and 5 to 8 to -3 dB. From the signals to the outputs, one that plays on two outputs is 3 dB lower on each by itself.

## Upmix

**Upmix** in **Loudspeakers**, for Multichannel only. It is on until you switch it off, and each output keeps its own setup.

**Centre** and **Surround** say how much moves there. Without a subwoofer, bass stays in left and right.

**As loud as stereo** makes up for what the upmix is quieter, so that switching it on and off (**B**) compares the sound and not the loudness. It is off at first. The number beside it
is what VSC adds right now. The centre then needs more room: if VSC says that peaks get turned down, lower the volume of the Mac or the master in **Routing**.

**The signals in Routing:** VSC always makes all signals of the layout, also for an output with only two channels. **Routing** shows each of them with
its level, a fader, **Ø** for the phase and **S** to hear it alone, and lines to the outputs. Pull them as you like: one signal to several
outputs (it stays as loud in total), several to one, or none. **Reset wires** goes back to what fits the output.

- With enough channels, each signal has its own.
- With too few, they share two: left, surround left and back left on the left, the others on the right, the centre on both. The subwoofer is
  not connected then, and the bass stays where it is. **S** lets you hear it anyway. All together is the original, as loud as without the upmix.
- EQ, room correction and the lower faders belong to the outputs, not to the signals. So a correction stays with its loudspeaker, whatever plays there.
- Distances belong to the loudspeakers, too: if several signals share one, the first of them sets it.
- VSC plays on up to 16 channels at once. On a bigger interface, choose the ones above under **Loudspeakers > Channel**.

How it is calculated:

- **Centre**: what left and right have in common, found by least squares in narrow bands, after C. Faller. Four window lengths
  (11 to 85 ms) are calculated at once. At every frequency the ones that suit it count most: long ones for bass and tones, short ones for treble and attacks.
  What two different signals could have in common by chance counts little.
- **Surround**: from what is left without the centre, the part that has no direction, which is reverb, applause and wide effects, and the part in opposite phase.
  It arrives 8 to 16 ms after the front, so that it is not heard as coming from there.
- **Moved, not copied**: what goes to the centre is taken out of left and right, and so is half of the room sound. With Surround at 0 %, left, centre and right
  together are the original again (to -120 dB or better), so errors of the separation cancel to a large part in the room.
- **Delay**: 512 samples, 10.7 ms at 48 kHz and 11.6 ms at 44.1 kHz; 1024 samples above 50 kHz. All channels are 3 dB quieter than before, because the
  centre needs the room; not if two outputs share everything, and not with **As loud as stereo**.
- **As loud as stereo**: all loudspeakers together get the same power as left and right had, weighted like loudness in ITU-R BS.1770. A fixed gain would not do: with music, the upmix is 3.0 to 4.2 dB
  quieter, with Centre at 50 % up to 6 dB, and with Surround at 200 % it can be louder. VSC compares input and output over 3 s and changes only the common gain, by -3 to +7.6 dB at most. Loud and quiet passages
  stay as they are. In 23 programmes with 10 settings, 0.3 dB were left over a whole programme, and 0.5 dB in any 3 s (0.9 dB with Surround at 200 %).
  It counts what is sent to the loudspeakers, so set their levels first, best **From a measurement**. What it does not count: the same low voice from two loudspeakers adds up at the seat, by up to 3 dB more than from the centre alone.
  With the volume of the Mac at full, loud music would need up to 4 dB more than there is, and the limiter takes that off again; from about -4 dB down there is enough room.

Against a phasy or watery sound:

- **Two loudspeakers for everything** play exactly the original, up to Surround 100 %. A delayed copy in the same loudspeaker would be a comb filter, so there is none; above
  100 % there is more room sound, still without a delay. The same holds for every surround signal that you wire to an output of the front.
- **Steady gains**: the averages last five windows, 0.05 to 0.4 s. Attacks are left to the short windows.
- **Half of the room sound stays in front.** Taking out all of it leaves holes that come and go.
- **No filters with a colour of their own**: left and right of the surround are 90 degrees apart at every frequency. Without that they would be partly in opposite phase, because the centre is missing in both.
  Side and back play the same room sound, the back 6 ms later and also turned.

Measured with six mixes whose parts are known, which were not used for tuning (speech, singing, bands, with rooms from 0.4 to 2.6 s):

| | Faller 2006 | Paulus and Torcoli 2022 | VSC |
|---|---|---|---|
| Centre left over in left and right, lower is better | -9.9 dB | -13.0 dB | -13.7 dB |
| Sides heard in the centre, lower is better | -10.6 dB | -11.2 dB | -9.9 dB |
| Clean sound of left and right, 0 to 100 | 18 | 29 | 63 |
| Clean sound of the centre, 0 to 100 | 30 | 48 | 65 |
| Clean sound of the surround, 0 to 100 | 37 | 39 | 64 |
| Delay at 48 kHz | not compared | 21 ms | 11 ms |

Both others are our own versions of what the papers describe. "Clean" is the 2f-model, a formula that predicts listening tests, here for each signal alone and compared with the same parts mixed with
fixed levels. It is our own version, too, and no listening test: good for comparing, not as an absolute grade.

A voice alone in the middle goes to the centre completely (-70 dB left over); a voice in a dense mix leaves a rest. Instruments that are far to one
side leak into the surround on that side a little (-3 to -9 dB). It uses about 4 % of one processor core at 48 kHz and 16 to 20 % at 192 kHz; there, choose a buffer of at least 256 samples.

Sources: C. Faller, *Multiple-Loudspeaker Playback of Stereo Signals*, J. Audio Eng. Soc. 54(11), 2006;
J. Paulus and M. Torcoli, [*Geometrically-Motivated Primary-Ambient Decomposition With Center-Channel Extraction*](https://arxiv.org/abs/2206.02125), 2022;
C. Avendano and J.-M. Jot, *A Frequency-Domain Approach to Multichannel Upmix*, J. Audio Eng. Soc. 52(7/8), 2004;
D. Mauler and R. Martin on low-delay windows, EUSIPCO 2007;
E. Vickers, [*Frequency-Domain Two- to Three-Channel Upmix for Center Channel Derivation and Speech Enhancement*](https://audioroundtable.com/misc/CenterChannelFrequencyDomainUpmix.pdf), AES 127, 2009, on the artefacts;
M. Torcoli, T. Kastner and J. Herre, [*Objective Measures of Perceptual Audio Quality Reviewed*](https://arxiv.org/abs/2110.11438), 2021, on the 2f-model.

## Measuring loudspeakers

**Measure** at the top. You need a microphone at your seat, best a measurement microphone with
its calibration file; the one in a Mac is too close to its loudspeakers.

**Setup assistant** takes you through everything, for two loudspeakers:

1. **Room**: your room from above, as a rectangle, L, T, U or with a cut corner, and with a proposal for loudspeakers and seat. Drag walls,
   loudspeakers and seat, or type the numbers in the drawing, until it looks like your room. A few centimetres matter.
   **Turn** puts the loudspeakers at another wall.
2. **Microphone**: which one, and how to set it up at your seat.
3. **Check**: one sweep from each loudspeaker. VSC shows which one is closer or louder, where bass is missing at your seat, and which
   surfaces reflect too much. If another place promises a more even bass, it says what to move and how far. Move it, measure
   again, and compare it with what you tried before.
4. **Furniture**: how long the room goes on sounding, and what would change it, see below.
5. **Measure**: the measurement around your seat, position by position.

**New measurement** starts with step 5, and with a subwoofer or in Multichannel it measures all loudspeakers (see above). It says where the microphone goes next, and how far from where it is:

- **Quick** (3 positions in a row), **One seat** (3 x 3, 15 cm apart), **Sofa** (5 in a row, 30 cm apart) or **Own grid** (up to 25). Position 1 is where your head usually is.
- VSC finds a level, beginning quietly, and plays one sweep (15 Hz to 22 kHz, 5.5 s) from each loudspeaker. With **Go on by itself** you
  have 10 s to move the microphone.
- It tells you if a position was too quiet or distorted, or if the microphone was too far to the left or right.
- Every position is stored at once. You can add more later with **Open**. **Use this measurement** loads it for loudspeaker and room.

It opens in the **EQ** under **Measurement**. Play some music and compare. There are two stages:

- **Loudspeaker**: **Without**, **Flat**, **Neutral**, **Warm** or a curve of your own (keys 0 to 9). It corrects the loudspeaker and gives it its tone.
- **Room**: **Without** or **With room correction** (key R). It evens out resonances of the room in the bass, for left and right separately.

All combinations are played equally loud (weighted as in ITU-R BS.1770, for this loudspeaker). The last one stays in use;
**Undo** brings back what was there before. If you leave while hearing it without, the correction stays loaded and is switched off. The room correction also stays when you load a preset or a correction from the
database, because the room is still the same.

Each stage can use a measurement of its own: click the stage and choose one from the list. One taken close to the loudspeaker
shows the loudspeaker itself better, one at your seat shows the room.

Change what you like, now or weeks later: slope and bass of a curve, the frequency below which the room decides (300 Hz to
begin with), the range and the boost, the positions that count, and the window, which should end before the first strong
reflection. You hear changes to the curve in use at once, and they are stored with the measurement. The built-in curves stay as
they are; a change makes a copy with its own name, which you can use with every measurement. **Check at position 1** measures
again through both stages.

Measurements are files (`.vscm`) in `~/Library/Application Support/VSC/measurements`, with the recordings and all settings.
**Show in Finder** leads there. To use one on another Mac, copy it and choose **Import a file**.

### Reverberation and furniture

**Furniture** is a step of the setup assistant, and a button at every stored measurement. It shows the reverberation time (until the
sound has fallen by 60 dB) from 125 Hz to 4 kHz. 0.2 to 0.4 s are good for listening. If it is longer, VSC proposes what to add:
rug, curtain, sofa, bookshelf, absorbers, or wood panels for the bass. Press minus and plus to try something else; the blue curve and
the drawing follow. The amounts come on top of what is in the room now. **Use the proposal** brings back what VSC suggests.

Afterwards press **Measure again**: the dashed curve is how it was before. Furniture comes before the measurement around the seat,
because the correction should be made for the room as it stays.

- Bass that lasts too long needs thick absorbers or thin wood with air behind it. Rugs and curtains take only the treble, and too many
  of them make a room dull and boomy at once.
- Spread things over the floor and the walls. A rug alone does little for the sound between two bare walls.
- The size of the room comes from your drawing. Without one, VSC says so and calculates with 5 x 4 m.

How it is calculated:

- Backward integration of the impulse responses in octaves, averaged over loudspeakers and positions, and a line from -5 to -25 dB
  (T20, as in ISO 3382), or to -15 dB if the noise is close. The noise is subtracted. If it is too close, there is no number. The direct
  sound is left out, because your seat is closer to the loudspeakers than that standard wants the microphone to be.
- What is good comes from EBU Tech 3276: 0.2 to 0.4 s on average from 200 Hz to 4 kHz, and more in the bass (0.55 s at 125 Hz).
- The change is calculated with the absorption of each material and the size of the room, for each direction of the room by
  itself (Arau-Puchades). Mineral wool is from a laboratory report, the other values are from common tables. For bookshelves the tables
  differ a lot, so VSC uses the lower value.
- It is an estimate. In a calculated room with absorption on floor, sides and front, it was right to within 12 %. In an empty room
  with everything on one surface, the real change is smaller than calculated.

### The measurement

How it is calculated:

- Exponential sweep, divided out in the frequency domain. Harmonic distortion separates from the impulse response and is
  reported. The speed difference between the clocks of the microphone and the output is measured and taken out. A sweep
  with a dropout is refused.
- A microphone in a room hears loudspeaker and room together. What tells them apart is time and frequency: above the split
  only what arrives first counts (your window, but at least three periods), below it the whole half second, because a
  resonance needs time to build up. Around the split one goes over into the other within an octave. Below it, a weakness of the
  loudspeaker itself is treated as part of the room.
- The loudspeaker stage corrects only broad errors (an octave wide in the lower mids, a third of an octave in the treble) and is
  the same for left and right, so the stereo image stays as it is. The room stage cuts resonances by up to 15 dB and raises
  broad hollows by up to 3 dB; dips narrower than half an octave are cancellations and stay.
- Positions are brought to the same level and averaged by power. The more they differ, the less is corrected.
- All filters are fitted together (Levenberg-Marquardt), with as few as needed, up to 16 for each stage. The correction
  fades out where the loudspeaker ends.

How the assistant calculates:

- The bass of a closed room from its resonances (25 to 250 Hz), for left, right and both together: by formula for a rectangle,
  numerically (Rayleigh-Ritz) for every other outline. Walls are upright and the ceiling is flat; enter the average height of a sloping one. The proposal is
  the place where it is most even, in a triangle of about 60°. After the check, damping, size of the room and low end of the
  loudspeakers are fitted to what was measured, and only then does it suggest a move. If your room does not behave like a closed
  box, it says so and suggests nothing.
- Unevenness is in dB. Holes count twice as much as peaks, because the EQ can cut a peak but not fill a hole.
- Reflections between 1 and 8 kHz within 15 ms should be 10 dB below the direct sound (EBU Tech 3276, ITU-R BS.1116). Which
  surface it is follows from the delay and your measures, so it says "probably".
- Both sweeps are in one recording. So the difference between left and right does not depend on the latency of the interface.

So far this is tested in calculated rooms only. The best suggestion made the bass more even in 57 of 59 closed rooms, by 1.7 dB on
average, in 33 of 36 rooms that are not closed boxes, by 1.0 dB, and in 34 of 34 rooms with an L, T, U or cut corner, by 1.1 dB. For those, the
calculated bass agrees with a simulation of the wave itself to within 1 dB; as a rectangle it would be 2 to 7 dB off. In a real room, the second measurement decides.

Reflections are kept out of the calculation of the filters; they are not cancelled. That would take long FIR filters, and holds only for
one point in the room. Sweeps never exceed -6 dB and never go through mono, dim, mute or the howling protection. Measuring works
only on the Mac itself. Stored measurements can also be used from paired devices.

## Control from other devices

Switch on **Settings > Other devices** on the Mac, and open the link shown there on the phone or tablet. It is in the same network, and the link pairs it.

- All devices and the window on the Mac show the same: EQ, Routing, volumes, loudspeakers, modes, presets and measurements. A change on one is on the others
  after a moment, also while you are still moving something. Two people can move different faders at the same time.
- Which view is open, and how large it is, is up to each device.
- **Undo** takes back the last change of the sound, Routing or the loudspeakers, also if it was made on another device.
- If two devices move the same thing, the last one counts. In the EQ this goes for all points of the headphones or the loudspeaker together.
- New devices are paired on the Mac, and measuring is done there, too. **Unpair all devices** ends every pairing.
- The connection is not encrypted. Use it only in a network you trust.

## If something is wrong

- **VSC is "waiting for the sound service of macOS":** that service is stuck, for every app. Restart your Mac.
- **No sound:** check the setup guide (Settings → About), then Settings → **Restart audio**.
- **No sound after an update:** without a paid certificate, macOS may treat each new version as a new
  app. In Privacy & Security, under **Microphone** and under **Screen & System Audio Recording**,
  switch VSC Engine off and on again. If that does not help, remove it with **−** and open VSC again.
- **"Controls are not available":** another program uses port 8777. VSC keeps trying.
- **A plugin says that it reports an error when it starts:** ask its maker for a newer version. Apple's own test in Terminal shows the same
  for Audio Units: `auval -a` lists them, `auval -v` with the three codes tests one.
- **An app is missing under Apps:** it appears once it plays something.
