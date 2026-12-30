package com.felix.vsc.remote

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

// main: one of the three at the bottom. view: a page of VSC itself, see webui/src/App.tsx.
enum class Page(val title: String, val main: Boolean = false, val view: String = "") {
    Mixer("Mixer", true), Sound("Sound", true), More("More", true), Presets("Your presets"),
    Eq("Equalizer", view = "eq"), Routing("Routing", view = "routing"), Speakers("Loudspeakers", view = "speakers"), Measure("Measure", view = "measure"), Microphone("Microphone", view = "mic"), Apps("Scenes and ducking", view = "apps"), Settings("Settings", view = "settings"),
    Computers("Computers"), Pair("Pair"), Licences("Licences")
}

// The way to the page that is open. Back goes the same way, and from the others to the mixer.
class Way {
    var all by mutableStateOf(listOf(Page.Mixer))
    val now get() = all.last()
    fun go(page: Page) { all = if (page == Page.Mixer) listOf(page) else if (page.main) listOf(Page.Mixer, page) else all - page + page }
    fun back() { if (all.size > 1) all = all.dropLast(1) }
}

@Composable fun Screen(remote: Remote, way: Way) {
    val shown = if (remote.link == Link.None) Page.Pair else way.now
    LaunchedEffect(shown) { remote.watching = shown.main }
    BackHandler(way.all.size > 1 && remote.link != Link.None) { way.back() }
    LaunchedEffect(remote.message) { if (remote.message.isNotEmpty() && shown != Page.Pair) { delay(5000); remote.message = "" } }

    BoxWithConstraints(Modifier.fillMaxSize().background(Look.back)) {
        val wide = maxWidth >= 600.dp                                     // a phone on its side or a tablet: the three pages are at the side
        Row(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)).imePadding()) {
            if (wide && shown.main) Rail(shown, way::go)
            Column(Modifier.weight(1f)) {
                Box(Modifier.weight(1f).fillMaxWidth(), Alignment.TopCenter) {
                    when (shown) {
                        Page.Mixer -> MixerPage(remote, onComputers = { way.go(Page.Computers) }, onPair = { way.go(Page.Pair) })
                        Page.Sound -> SoundPage(remote, way::go)
                        Page.More -> MorePage(remote, way::go)
                        Page.Presets -> PresetsPage(remote, way::back)
                        Page.Computers -> ComputersPage(remote, onPair = { way.go(Page.Pair) }, onLicences = { way.go(Page.Licences) }, onBack = way::back, onChosen = { way.go(Page.Mixer) })
                        Page.Licences -> LicencesPage(way::back)
                        Page.Pair -> PairPage(remote, onBack = if (remote.link == Link.None) null else way::back) { way.go(Page.Mixer) }
                        else -> key(shown) { WebPage(remote, shown, way::back) }
                    }
                    if (remote.message.isNotEmpty() && shown != Page.Pair) Notice(remote.message, Modifier.align(Alignment.BottomCenter)) { remote.message = "" }
                }
                if (shown.main) {
                    Moving(remote)
                    Column(Modifier.background(Look.panel).windowInsetsPadding(WindowInsets.navigationBars.only(WindowInsetsSides.Bottom))) { MasterDock(remote); if (!wide) Row(Modifier.fillMaxWidth().padding(bottom = 4.dp)) { for (p in MAIN) Tab(p, p.first == shown, Modifier.weight(1f)) { way.go(p.first) } } }
                }
            }
        }
    }
}

@Composable private fun Notice(text: String, modifier: Modifier, onClose: () -> Unit) = Row(
    modifier.padding(12.dp).widthIn(max = 600.dp).background(Look.raised, Look.round).clickable(onClickLabel = "Close", onClick = onClose).semantics { liveRegion = LiveRegionMode.Polite }.padding(16.dp, 14.dp)) { Text(text) }

// Where you are is white.
private val MAIN = listOf(Page.Mixer to Glyphs.faders, Page.Sound to Glyphs.curve, Page.More to Glyphs.more)
@Composable private fun Tab(p: Pair<Page, Glyph>, here: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val ink = if (here) Look.text else Look.dim
    Column(modifier.heightIn(min = 56.dp).clip(Look.round).selectable(here, role = Role.Tab, onClick = onClick), Arrangement.spacedBy(3.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Box(Modifier.size(58.dp, 28.dp).background(if (here) Look.higher else Color.Transparent, CircleShape), Alignment.Center) { Draw(p.second, ink) }
        Text(p.first.title, color = ink, size = 14.sp, weight = if (here) FontWeight.SemiBold else FontWeight.Medium)
    }
}
@Composable private fun Rail(now: Page, onPage: (Page) -> Unit) = Column(Modifier.width(84.dp).fillMaxHeight().background(Look.panel).windowInsetsPadding(WindowInsets.navigationBars.only(WindowInsetsSides.Bottom)), Arrangement.spacedBy(8.dp, Alignment.CenterVertically)) {
    for (p in MAIN) Tab(p, p.first == now, Modifier.fillMaxWidth()) { onPage(p.first) }
}
