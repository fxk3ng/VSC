package com.felix.vsc.remote

import java.util.Locale
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

// The way of a fader, the same as in VSC (RoutingView.tsx, MidiLogic.h): 0 dB at three quarters,
// +6 dB at the end, and below that evenly down to -70 dB. The very end is silence.
const val UNITY = 0.75f
const val MOST_DB = 6f
const val LEAST_DB = -70f
val MOST = 10f.pow(MOST_DB / 20)

fun gainToDb(gain: Float) = if (gain > 0f) 20 * log10(gain) else Float.NEGATIVE_INFINITY
fun dbToGain(db: Float) = if (db <= LEAST_DB) 0f else 10f.pow(min(db, MOST_DB) / 20)

fun toPlace(gain: Float): Float {
    if (!(gain > 0.0002f)) return 0f
    val db = gainToDb(gain)
    return if (db >= 0) min(1f, UNITY + db / MOST_DB * (1 - UNITY)) else max(0f, UNITY * (1 - db / LEAST_DB))
}

fun toGain(place: Float): Float = when {
    place <= 0.001f -> 0f
    place >= UNITY -> 10f.pow(min(MOST_DB, MOST_DB * (place - UNITY) / (1 - UNITY)) / 20)
    else -> 10f.pow(LEAST_DB * (UNITY - place) / UNITY / 20)
}

// 0 dB holds on a little, so that a finger finds it.
fun snapped(place: Float) = if (abs(place - UNITY) < 0.012f) UNITY else place

// "−8.0", with a real minus. The end of the way is silence and not a number.
fun dbText(gain: Float): String {
    if (gain <= 0.0001f) return "−∞"
    val tenths = String.format(Locale.ROOT, "%.1f", gainToDb(gain))
    return if (tenths == "-0.0") "0.0" else tenths.replace('-', '−')
}

// One step of the volume keys. Louder ends at 0 dB: more than that is for a finger on the fader.
fun stepped(gain: Float, up: Boolean): Float {
    val db = max(LEAST_DB, gainToDb(gain))
    if (up && db >= 0) return gain
    val from = if (db < -40) 5f else if (db < -20) 2f else 1f
    return if (up) dbToGain(min(0f, Math.round(db) + from)) else dbToGain(Math.round(db) - from)
}
