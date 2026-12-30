package com.felix.vsc.remote

import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class VscApp : Application() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val remote by lazy { Remote(this, scope) }
}

class MainActivity : ComponentActivity() {
    private val remote get() = (application as VscApp).remote
    private val way = Way()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val dark = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT); enableEdgeToEdge(dark, dark)
        savedInstanceState?.getStringArrayList("way")?.let { was -> way.all = was.mapNotNull { n -> Page.entries.find { it.name == n } }.ifEmpty { listOf(Page.Mixer) } }
        if (savedInstanceState == null) shared(intent)
        setContent { Screen(remote, way) }
    }
    override fun onSaveInstanceState(outState: Bundle) { super.onSaveInstanceState(outState); outState.putStringArrayList("way", ArrayList(way.all.map { it.name })) }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); shared(intent) }
    override fun onStart() { super.onStart(); remote.start() }
    override fun onStop() { super.onStop(); remote.stop() }

    // A pairing link from a mail or a chat, by its Share.
    private fun shared(intent: Intent) {
        if (intent.action != Intent.ACTION_SEND) return
        val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return
        (application as VscApp).scope.launch { if (remote.pair(text)) way.go(Page.Mixer) }
    }

    // While VSC is there, the volume keys are for the computer.
    private fun isOurs(key: Int) = (key == KeyEvent.KEYCODE_VOLUME_UP || key == KeyEvent.KEYCODE_VOLUME_DOWN) && remote.link == Link.On && way.now != Page.Pair
    override fun onKeyDown(keyCode: Int, event: KeyEvent?) = if (isOurs(keyCode)) { remote.nudge(keyCode == KeyEvent.KEYCODE_VOLUME_UP, seen = way.now.main); true } else super.onKeyDown(keyCode, event)
    override fun onKeyUp(keyCode: Int, event: KeyEvent?) = isOurs(keyCode) || super.onKeyUp(keyCode, event)
}
