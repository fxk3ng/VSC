package com.felix.vsc.remote

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.runtime.FloatState
import androidx.compose.runtime.MutableFloatState
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlin.math.abs
import kotlin.math.exp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

// Levels come fifteen times a second and are drawn with every picture: up at once, down gently.
class Meters {
    private val cells = HashMap<String, MutableFloatState>()
    private var heard = emptyMap<String, Float>()

    fun of(key: String): FloatState = cells.getOrPut(key) { mutableFloatStateOf(0f) }
    fun hear(levels: Map<String, Float>) { heard = levels }
    fun clear() { heard = emptyMap() }

    // False: nothing moves.
    fun draw(seconds: Float): Boolean {
        var moves = false
        for ((key, cell) in cells) {
            val to = toPlace(heard[key] ?: 0f); val now = cell.floatValue
            if (abs(to - now) < 0.002f) { if (to != now) cell.floatValue = to; continue }
            cell.floatValue = now + (to - now) * (1 - exp(-seconds / if (to > now) 0.03f else 0.22f)); moves = true
        }
        return moves
    }
}

// The icon of an app or a website. No image: there is none, or it is a drawing (SVG, on Linux) that Android cannot read.
class Picture(val image: ImageBitmap?)

suspend fun pictureFrom(vsc: Vsc, from: String): Picture = withContext(Dispatchers.IO) {
    val image = try {
        val bytes = if (from.startsWith("data:image/")) Base64.decode(from.substringAfter(";base64,", ""), Base64.DEFAULT) else if (from.startsWith("/api/")) vsc.bytes(from) else null
        bytes?.let { b ->
            val size = BitmapFactory.Options().apply { inJustDecodeBounds = true }.also { BitmapFactory.decodeByteArray(b, 0, b.size, it) }
            if (size.outWidth !in 1..4096 || size.outHeight !in 1..4096) null       // SVG: -1
            else BitmapFactory.decodeByteArray(b, 0, b.size, BitmapFactory.Options().apply { inSampleSize = maxOf(1, size.outWidth / 128) })?.asImageBitmap()
        }
    } catch (_: IllegalArgumentException) { null }
    Picture(image)
}
