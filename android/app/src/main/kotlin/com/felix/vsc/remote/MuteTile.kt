package com.felix.vsc.remote

import android.content.Context
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

// "Mute computer" in the quick settings of Android, for when the phone rings. Works without the app.
class MuteTile : TileService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var job: Job? = null
    private val vsc get() = computersFrom(getSharedPreferences("computers", Context.MODE_PRIVATE).getString("all", "") ?: "").firstOrNull()?.let(::Vsc)

    override fun onStartListening() = ask(false)
    override fun onClick() = ask(true)
    override fun onDestroy() { scope.cancel(); super.onDestroy() }

    private fun ask(change: Boolean) {
        val vsc = vsc ?: return show(null)
        job?.cancel()
        job = scope.launch {
            show(try {
                withContext(Dispatchers.IO) { val now = monitorFrom(vsc.get("/api/monitor")).mute; if (change) monitorFrom(vsc.post("/api/monitor", buildJsonObject { put("mute", !now) })).mute else now }
            } catch (_: IOException) { null })
        }
    }

    private fun show(mute: Boolean?) = qsTile?.run {
        // Not greyed out if there is no answer: it may only be a moment, and pressing it asks again.
        state = if (mute == true) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        contentDescription = when (mute) { true -> "Computer muted"; false -> "Computer not muted"; null -> "Computer not connected" }
        updateTile()
    } ?: Unit
}
