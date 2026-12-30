package com.felix.vsc.remote

import android.Manifest
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import kotlinx.coroutines.launch

@Composable fun PairPage(remote: Remote, onBack: (() -> Unit)?, onPaired: () -> Unit) {
    val context = LocalContext.current; val scope = rememberCoroutineScope()
    var scanning by remember { mutableStateOf(false) }; var refused by remember { mutableStateOf(false) }
    val hasCamera = remember { context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok -> scanning = ok; refused = !ok }
    fun pair(text: String) { if (!remote.pairing) scope.launch { if (remote.pair(text)) onPaired() } }
    DisposableEffect(Unit) { onDispose { remote.message = "" } }

    Column(Modifier.verticalScroll(rememberScrollState()).widthIn(max = 520.dp).fillMaxWidth().navigationBarsPadding()) {
        if (onBack != null) Top("Add a computer", onBack)
    Column(Modifier.padding(20.dp, if (onBack != null) 4.dp else 20.dp, 20.dp, 20.dp), Arrangement.spacedBy(18.dp)) {
        if (onBack == null) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) { Draw(Glyphs.curve, Look.brand); Title("Connect to your computer", Modifier.semantics { heading() }) }
        Step(1, "On the computer, open VSC, then Settings, then Other devices.")
        Step(2, "Switch on “Allow control from paired devices”.")
        Step(3, "Scan the code that appears there.")
        if (scanning) Box(Modifier.widthIn(max = 420.dp).fillMaxWidth().aspectRatio(1f).clip(Look.round).background(Look.well).semantics { contentDescription = "Camera" }) { Scanner(Modifier.fillMaxSize()) { found -> if (computerIn(found) != null) { scanning = false; pair(found) } else remote.message = "This is no code of VSC." } }
        else if (hasCamera) Btn(if (remote.pairing) "Connecting…" else "Scan the code", Modifier.fillMaxWidth(), go = true, enabled = !remote.pairing) {
            remote.message = ""
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) scanning = true else ask.launch(Manifest.permission.CAMERA)
        }
        if (refused && !scanning) Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("Without the camera, copy the link instead. Or allow the camera in the settings of this phone.", color = Look.dim)
            Btn("Open settings", small = true) { context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))) }
        }
        if (remote.message.isNotEmpty()) Text(remote.message, Modifier.fillMaxWidth().background(Look.raised, Look.round).semantics { liveRegion = LiveRegionMode.Polite }.padding(14.dp), Look.warn)
        Text("Or send yourself the link from VSC, copy it here, and:", color = Look.dim)
        Btn("Paste the link", Modifier.fillMaxWidth(), enabled = !remote.pairing) {
            val clip = context.getSystemService(ClipboardManager::class.java).primaryClip
            scanning = false; pair(clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString() ?: "")
        }
        Text("The connection is not encrypted. Use it only in a network you trust.", color = Look.dim, size = 14.sp)
    }
    }
}

@Composable private fun Step(n: Int, text: String) = Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    Box(Modifier.size(26.dp).background(Look.raised, CircleShape), Alignment.Center) { Text("$n", size = 15.sp, weight = FontWeight.SemiBold) }
    Text(text, Modifier.weight(1f).padding(top = 1.dp), size = 17.sp)
}
