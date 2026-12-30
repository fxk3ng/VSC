package com.felix.vsc.remote

import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri

@Composable fun ComputersPage(remote: Remote, onPair: () -> Unit, onLicences: () -> Unit, onBack: () -> Unit, onChosen: () -> Unit) = Column(Modifier.widthIn(max = 640.dp).fillMaxSize()) {
    Top("Computers", onBack)
    Column(Modifier.verticalScroll(rememberScrollState()).fillMaxWidth().padding(12.dp, 4.dp, 12.dp, 16.dp).navigationBarsPadding(), Arrangement.spacedBy(12.dp)) {
    var sure by remember { mutableStateOf<Computer?>(null) }
    for (c in remote.computers) {
        val here = c == remote.computer
        Row(Modifier.fillMaxWidth().clip(Look.card).background(if (here) Look.raised else Look.panel).clickable(role = Role.Button, onClickLabel = "Control this computer") { if (!here) remote.use(c); onChosen() }.padding(16.dp, 12.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            Draw(Glyphs.computer, if (here) Look.text else Look.dim)
            Column(Modifier.weight(1f)) {
                Text(c.title, size = 18.sp, weight = FontWeight.SemiBold, lines = 1)
                Text(if (here && remote.link == Link.On) "Connected" else c.host, color = Look.dim, size = 14.sp, lines = 1)
            }
            // Asked again in place: pairing anew needs the computer.
            if (sure == c) Btn("Remove?", name = "Really remove ${c.title}", go = true, small = true) { sure = null; remote.forget(c) } else Btn("", glyph = Glyphs.close, name = "Remove ${c.title}", small = true) { sure = c }
        }
    }
    Btn("Add another computer", Modifier.fillMaxWidth(), onClick = onPair)
    Text("The volume keys of this phone move the master, up to 0 dB. There is also a tile “Mute computer” for the quick settings of Android.", color = Look.dim)
    val context = LocalContext.current; val version = remember { context.packageManager.getPackageInfo(context.packageName, 0).versionName }
    Row(Modifier.padding(top = 10.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Text("VSC Remote $version", Modifier.weight(1f), Look.dim)
        Btn("Licences", small = true, onClick = onLicences)
        Btn("Source code", small = true) { runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, "https://github.com/fxk3ng/VSC".toUri())) } }          // no browser: nothing to do
    }
    }
}

@Composable fun LicencesPage(onBack: () -> Unit) = Column(Modifier.fillMaxSize()) {
    Top("Licences", onBack)
    val context = LocalContext.current; val parts = remember { context.assets.open("licenses.txt").use { it.readBytes().decodeToString() }.split(Regex("\n\n+")).map { p -> p.lines().filterNot { "====" in it }.joinToString(" ") { it.trim() } }.filter { it.isNotBlank() } }
    LazyColumn(Modifier.weight(1f).padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { items(parts) { Text(it, color = Look.dim, size = 14.sp) }; item { Box(Modifier.navigationBarsPadding()) } }
}
