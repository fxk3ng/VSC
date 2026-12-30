package com.felix.vsc.remote

import kotlin.math.abs

// Faders that are moved here. Until VSC reports the same, the own value is shown, or the fader would
// jump back under the finger. After a while it does not count any more: somebody else has moved it since.
class Own(private val clock: () -> Long) {
    private class Moved(val value: Float, val at: Long)
    private val all = HashMap<String, Moved>()
    private var held = ""

    fun hold(key: String) { held = key }
    fun release(key: String) { if (held == key) held = "" }
    fun put(key: String, value: Float) { all[key] = Moved(value, clock()) }
    // Another computer.
    fun clear() { all.clear(); held = "" }

    fun value(key: String, reported: Float): Float {
        val own = all[key] ?: return reported
        val patience = if (key.startsWith("tab:")) 2500 else 1000                // by way of its browser
        if (key != held && (abs(own.value - reported) < 0.01f || clock() - own.at > patience)) { all.remove(key); return reported }
        return own.value
    }
}
