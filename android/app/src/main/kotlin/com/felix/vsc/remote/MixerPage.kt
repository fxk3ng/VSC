package com.felix.vsc.remote

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.staggeredgrid.LazyVerticalStaggeredGrid
import androidx.compose.foundation.lazy.staggeredgrid.StaggeredGridCells
import androidx.compose.foundation.lazy.staggeredgrid.StaggeredGridItemSpan.Companion.FullLine
import androidx.compose.foundation.lazy.staggeredgrid.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt
import kotlinx.coroutines.delay

// What plays, each with its volume. On a wide screen the cards are next to each other.
@Composable fun MixerPage(remote: Remote, onComputers: () -> Unit, onPair: () -> Unit) {
    val on = remote.link == Link.On; val apps = remote.apps
    var silent by rememberSaveable { mutableStateOf(false) }
    val rows = rowsOf(apps ?: emptyList(), remote.tabs, silent); val hidden = if (silent) 0 else rowsOf(apps ?: emptyList(), remote.tabs, true).size - rows.size
    Column(Modifier.fillMaxSize()) {
        Head(remote, onComputers)
        LazyVerticalStaggeredGrid(StaggeredGridCells.Adaptive(330.dp), Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 12.dp, end = 12.dp, bottom = 16.dp), verticalItemSpacing = 10.dp, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            item("start", span = FullLine) { Box(Modifier) }                  // stays on top, so that what comes later comes in below it
            if (!on) item("lost", span = FullLine) { Lost(remote, onPair) }
            if (remote.scenes.all.isNotEmpty()) item("scenes", span = FullLine) {
                LazyRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    item { Text("Scene", Modifier.padding(horizontal = 6.dp), Look.dim) }
                    items(remote.scenes.all) { s -> Btn(s, on = s == remote.scenes.now, enabled = on, small = true) { remote.load(s) } }
                }
            }
            if (apps != null) item("rules", span = FullLine) { Rules(remote, on) }
            if (on && apps != null && rows.isEmpty()) item("none", span = FullLine) {
                Text(if (remote.allowed) "No app is playing audio right now. Start something and it appears here." else "VSC cannot see the apps on this computer yet. It says there, under Apps, what is missing.", Modifier.padding(16.dp, 48.dp).fillMaxWidth(), Look.dim, 17.sp, align = TextAlign.Center)
            }
            items(rows, { it.app.key }) { Card(it, remote, on) }
            if (hidden > 0 || silent) item("silent", span = FullLine) { Row(Modifier.fillMaxWidth(), Arrangement.Center) { Btn(if (silent) "Hide silent apps" else "Show silent apps ($hidden)", small = true, enabled = on) { silent = !silent } } }
        }
    }
}

// Ducking: on or off, and by how much. Who is a master and who a slave is with each app and tab.
@Composable private fun Rules(remote: Remote, on: Boolean) = Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(4.dp)) {
    val d = remote.ducking; val turns = on && d?.on == true
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Btn("Ducking", on = d?.on == true, enabled = on && d != null, small = true) { d?.let { remote.set(it.copy(on = !it.on)) } }
        Text("by", color = Look.dim)
        Step("−", "Less ducking", turns) { remote.ducking?.let { remote.set(it.by(-1)) } }
        Text(d?.let { "${it.db.roundToInt()} dB" } ?: "", Modifier.widthIn(min = 48.dp), if (turns) Look.text else Look.dim, align = TextAlign.Center, lines = 1)
        Step("+", "More ducking", turns) { remote.ducking?.let { remote.set(it.by(1)) } }
    }
    Text("While a master plays, the slaves get quieter.", Modifier.padding(horizontal = 6.dp), Look.dim, 14.sp)
}

// The levels, as long as something moves.
@Composable fun Moving(remote: Remote) = LaunchedEffect(Unit) {
    var last = 0L
    while (true) { val moves = withFrameNanos { t -> remote.meters.draw(if (last == 0L) 0.016f else ((t - last) / 1e9f).coerceAtMost(0.1f)).also { last = t } }; if (!moves) { delay(50); last = 0L } }
}

@Composable private fun Head(remote: Remote, onComputers: () -> Unit) = Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(start = 18.dp, end = 12.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
    Draw(Glyphs.curve, Look.brand)
    Column(Modifier.weight(1f)) {
        val on = remote.link == Link.On
        Text(remote.computer?.title ?: "VSC", Modifier.semantics { heading() }, size = 20.sp, weight = FontWeight.SemiBold, lines = 1)
        Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
            Canvas(Modifier.size(8.dp)) { drawCircle(if (on) Look.ok else Look.warn) }
            Text(if (on) listOfNotNull(remote.mode?.title, remote.output?.ifEmpty { "no output is open" }).joinToString(" · ").ifEmpty { "Connected" } else "Not connected", color = Look.dim, size = 14.sp, lines = 1)
        }
    }
    Key(Glyphs.computer, "Computers", onClick = onComputers)
}

@Composable fun Lost(remote: Remote, onPair: () -> Unit) = Column(Modifier.fillMaxWidth().background(Look.panel, Look.card).padding(16.dp), Arrangement.spacedBy(12.dp)) {
    val name = remote.computer?.title ?: "VSC"
    when (remote.link) {
        Link.Unpaired -> { Text("$name does not know this phone any more. Pair it again with the code in VSC."); Btn("Pair again", Modifier.fillMaxWidth(), go = true, onClick = onPair) }
        Link.Looking -> Text("Looking for $name…")
        Link.Old -> Text(tooOld(name, remote.oldVersion))                // goes on by itself as soon as a newer one answers
        else -> {
            Text("$name does not answer. Is VSC running, and are both in the same network?")
            Btn(if (remote.searching) "Searching…" else "Search this network", Modifier.fillMaxWidth(), go = true, enabled = !remote.searching) { remote.searchNetwork() }
        }
    }
}

// An app: its volume, what it plays, and its tabs if it is a browser with the plugin. A tap on its
// name folds all but the volume away; what is there is then named below the name.
@Composable private fun Card(row: Row, remote: Remote, on: Boolean) = Block {
    val a = row.app; val gain = remote.gains[a.key] ?: a.gain
    val track = remote.tracks[a.id]; val keys = when (a.transport) { "full", "mediakey" -> 3; "playpause" -> 1; else -> 0 }
    val away = a.name in remote.folded; val rank = remote.rankOf(a); val ducks = remote.ducking?.on == true
    val tabs = if (row.tabs.isEmpty()) "" else "${row.tabs.size} tab${if (row.tabs.size > 1) "s" else ""}"
    VolumeTile(a.name, gain, remote.meters.of(a.key), enabled = on, onHold = { if (it) remote.hold(a.key) else remote.release(a.key) }, onGain = { remote.setGain(a, it) }) { held ->
        Who(a.name, a.icon, 40.dp, remote, listOf(if (away && ducks && rank == Rank.Master) "Master" else "", tabs.ifEmpty { if (away) track.line else "" }).filter { it.isNotEmpty() }.joinToString(" · "), away) { remote.fold(a.name) }
        Volume(a.name, gain, gain <= 0.0001f, held, on) { remote.mute(a) }
    }
    if (away) return@Block
    if (track != null || keys > 0) Playing(track) {
        if (keys == 3) Key(Glyphs.prev, "Previous track: ${a.name}", on) { remote.transport(a, "prev") }
        if (keys > 0) Key(Glyphs.play, "Play or pause: ${a.name}", on) { remote.transport(a, "playpause") }
        if (keys == 3) Key(Glyphs.next, "Next track: ${a.name}", on) { remote.transport(a, "next") }
    }
    Ranks(a.name, rank, ducks, on) { remote.setRank(a, it) }
    for (t in row.tabs) Column {
        val volume = remote.gains[t.key] ?: t.volume
        VolumeTile(t.title, volume, remote.meters.of(t.key), most = 1f, enabled = on, onHold = { if (it) remote.hold(t.key) else remote.release(t.key) }, onGain = { remote.setGain(t, it) }) { held ->
            Who(t.title, t.icon, 28.dp, remote, t.track.line)
            Volume(t.title, volume, t.muted, held, on) { remote.mute(t) }
        }
        Ranks(t.title, remote.rankOf(t, a), ducks, on) { remote.setRank(t, a, it) }
    }
}

// The lit one tapped again: this app or tab is left out. Grey while ducking is off. rank: null if none can be chosen.
@Composable private fun Ranks(name: String, rank: Rank?, ducks: Boolean, on: Boolean, onRank: (Rank) -> Unit) = Row(Modifier.fillMaxWidth().background(Look.panel).padding(start = 64.dp, end = 12.dp, top = 6.dp, bottom = 10.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
    Text("Ducking", Modifier.weight(1f), Look.dim, 14.sp, lines = 1)
    for (r in listOf(Rank.Master, Rank.Slave)) Btn(r.name, on = rank == r, enabled = on && rank != null, name = "${r.name}: $name", small = true, lamp = if (ducks) Look.accent else Look.dim) { onRank(if (rank == r) Rank.None else r) }
}

private val Track?.line get() = if (this == null) "" else listOf(title, artist).filter { it.isNotEmpty() }.joinToString(" · ")

// away: null for a tab, which does not fold.
@Composable private fun RowScope.Who(name: String, icon: String, size: Dp, remote: Remote, about: String = "", away: Boolean? = null, onFold: () -> Unit = {}) = Row(
    Modifier.weight(1f).heightIn(min = 50.dp).clip(Look.round).then(if (away == null) Modifier else Modifier.clickable(onClickLabel = if (away) "Show all of $name" else "Show only the volume of $name", role = Role.Button, onClick = onFold)),
    Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
    val image = remote.pictures[icon]?.image; val shape = RoundedCornerShape(size / 4)
    Box(Modifier.width(40.dp), Alignment.Center) {
        if (image != null) Image(image, null, Modifier.size(size).clip(shape))
        else Box(Modifier.size(size).background(Look.raised, shape), Alignment.Center) { Text(name.take(1).uppercase(), color = Look.dim, size = (size.value * 0.5f).sp, weight = FontWeight.SemiBold) }
    }
    Column(Modifier.weight(1f)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(name, Modifier.weight(1f, fill = false), size = if (size > 30.dp) 18.sp else 17.sp, weight = FontWeight.SemiBold, lines = 1)
            if (away != null) Draw(if (away) Glyphs.right else Glyphs.down, Look.dim)
        }
        if (about.isNotEmpty()) Text(about, color = Look.soft, size = 14.sp, lines = 1)
    }
}

@Composable private fun Volume(name: String, gain: Float, muted: Boolean, held: Boolean, on: Boolean, onMute: () -> Unit) {
    Text("${dbText(gain)} dB", color = if (held) Look.text else Look.soft, weight = if (held) FontWeight.SemiBold else FontWeight.Normal)
    Key(if (muted) Glyphs.silent else Glyphs.sound, "Mute $name", on, muted, onClick = onMute)
}

@Composable private fun Playing(track: Track?, keys: @Composable () -> Unit) = Row(Modifier.fillMaxWidth().background(Look.panel).heightIn(min = 60.dp).padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
    Column(Modifier.weight(1f)) { if (track != null) { Text(track.title, size = 16.sp, weight = FontWeight.Medium, lines = 1); if (track.artist.isNotEmpty()) Text(track.artist, color = Look.dim, size = 14.sp, lines = 1) } }
    keys()
}

// Always there, where the thumb is.
@Composable fun MasterDock(remote: Remote, modifier: Modifier = Modifier) {
    val on = remote.link == Link.On; val gain = remote.gains[MASTER] ?: 1f; val m = remote.monitor
    Row(modifier.fillMaxWidth().height(IntrinsicSize.Min).padding(12.dp, 10.dp), Arrangement.spacedBy(8.dp)) {
        VolumeTile("Master", gain, remote.meters.of(MASTER), Modifier.weight(1f).clip(Look.card), enabled = on, back = Look.raised, fill = Look.higher, onHold = { if (it) remote.hold(MASTER) else remote.release(MASTER) }, onGain = remote::setMaster) {
            Text("Master", Modifier.weight(1f).padding(start = 4.dp), size = 18.sp, weight = FontWeight.SemiBold, lines = 1)
            Text("${dbText(gain)} dB", Modifier.padding(end = 6.dp), size = 20.sp, weight = FontWeight.SemiBold)
        }
        Btn("Dim", Modifier.width(66.dp).fillMaxHeight(), m.dim, enabled = on, lamp = Look.warn) { remote.set(m.copy(dim = !m.dim)) }
        Btn(if (m.mute) "Muted" else "Mute", Modifier.width(74.dp).fillMaxHeight(), m.mute, enabled = on, lamp = Look.clip) { remote.set(m.copy(mute = !m.mute)) }
    }
}
