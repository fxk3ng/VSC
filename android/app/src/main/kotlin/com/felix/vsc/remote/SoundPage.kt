package com.felix.vsc.remote

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

// What you listen with, and what VSC does to the sound: everything that is switched, not edited.
@Composable fun SoundPage(remote: Remote, onPage: (Page) -> Unit) = Scrolling("Sound") {
    val on = remote.link == Link.On; val s = remote.sound; val now = remote.switching ?: remote.mode
    if (!on) Lost(remote) { onPage(Page.Pair) }
    Caption("Listen with")
    Block { for (m in Mode.entries) Line(m.title, remote.outputs[m]?.text ?: "", glyphOf(m), now == m, pick = true, enabled = on && remote.switching == null) { remote.listen(m) } }
    Caption("Correction")
    Block {
        Line(if (now == Mode.Headphones) "Headphones" else "Loudspeakers", s.own.name, on = s.own.on, enabled = on && s.own.filled) { remote.setOwn(!s.own.on) }
        if (now != Mode.Headphones) Line("Room", s.room.name, on = s.room.on, enabled = on && s.room.filled) { remote.setRoom(!s.room.on) }
        Line("Your presets", if (remote.presets.isEmpty()) "None saved yet" else "Choose another one", enabled = on && remote.presets.isNotEmpty()) { onPage(Page.Presets) }
        Line("Equalizer", "Shape the sound, or find your ${if (now == Mode.Headphones) "headphones" else "loudspeakers"}", enabled = on) { onPage(Page.Eq) }
    }
    Caption("Playback")
    Block {
        if (now == Mode.Multichannel) Line("Upmix", "Stereo on all loudspeakers" + if (remote.upmix.layout.isEmpty()) "" else ", ${remote.upmix.speakers}", on = remote.upmix.on, enabled = on) { remote.setUpmix(!remote.upmix.on) }
        Line("Mono", "Both channels as one", on = remote.monitor.mono, enabled = on) { remote.set(remote.monitor.copy(mono = !remote.monitor.mono)) }
    }
}
private fun glyphOf(m: Mode) = when (m) { Mode.Headphones -> Glyphs.headphones; Mode.Loudspeakers -> Glyphs.stereo; Mode.Multichannel -> Glyphs.many }

@Composable fun PresetsPage(remote: Remote, onBack: () -> Unit) = Column(Modifier.widthIn(max = 640.dp).fillMaxSize()) {
    Top("Your presets", onBack)
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(12.dp, 4.dp, 12.dp, 16.dp).navigationBarsPadding(), Arrangement.spacedBy(10.dp)) {
        Block { for (p in remote.presets) Line(p, on = p == remote.sound.own.name && remote.sound.own.filled, pick = true, enabled = remote.link == Link.On) { remote.loadPreset(p) } }
        Text("A preset brings its EQ. The routing saved with it stays out: VSC on the computer can load that, too.", Modifier.padding(horizontal = 6.dp), Look.dim)
    }
}

// Everything that is set up now and then, each on a page of its own. They come from VSC.
@Composable fun MorePage(remote: Remote, onPage: (Page) -> Unit) = Scrolling("More") {
    val on = remote.link == Link.On; val phones = remote.mode == Mode.Headphones
    if (!on) Lost(remote) { onPage(Page.Pair) }
    Block {
        Line("Equalizer", "Curve, database and measurements", Glyphs.curve, enabled = on) { onPage(Page.Eq) }
        Line("Loudspeakers", if (phones) "Not with headphones" else "Level, distance, subwoofers, upmix", Glyphs.many, enabled = on && !phones) { onPage(Page.Speakers) }
        Line("Measure", if (phones) "Not with headphones" else "Your loudspeakers in your room", Glyphs.pulse, enabled = on && !phones) { onPage(Page.Measure) }
        Line("Routing", "Which channel goes where", Glyphs.wires, enabled = on) { onPage(Page.Routing) }
        Line("Microphone", "Its EQ and its channels", Glyphs.mic, enabled = on) { onPage(Page.Microphone) }
        Line("Scenes and ducking", "Save the volumes, and who gets quieter", Glyphs.faders, enabled = on) { onPage(Page.Apps) }
    }
    Block {
        Line("Settings of VSC", "Devices, format, MIDI, browser plugin", Glyphs.gear, enabled = on) { onPage(Page.Settings) }
        Line("Computers", remote.computer?.title ?: "", Glyphs.computer) { onPage(Page.Computers) }
    }
}

@Composable private fun Scrolling(title: String, content: @Composable () -> Unit) = Column(Modifier.widthIn(max = 640.dp).fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp).padding(bottom = 16.dp), Arrangement.spacedBy(10.dp)) {
    Title(title, Modifier.fillMaxWidth().heightIn(min = 60.dp).wrapContentHeight().padding(start = 6.dp).semantics { heading() }); content()
}
