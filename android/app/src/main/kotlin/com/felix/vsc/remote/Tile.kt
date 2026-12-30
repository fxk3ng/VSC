package com.felix.vsc.remote

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.FloatState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.sign

// Is this movement of a finger meant for a volume, or does it scroll the page? A thumb never goes
// straight up: only what is clearly more sideways than upwards moves a volume.
fun isSideways(x: Float, y: Float) = abs(x) > abs(y) * 1.2f

// A volume that is a whole tile. Sideways anywhere on it moves the volume, from where it is: touching
// it does not make it jump, which could be loud. Up and down belongs to the page around it. The
// level is at the bottom, on the same scale; the line marks 0 dB.
@Composable fun VolumeTile(name: String, gain: Float, level: FloatState, modifier: Modifier = Modifier, most: Float = MOST, enabled: Boolean = true, tall: Dp = 76.dp, back: Color = Look.panel, fill: Color = Look.fill,
                           onHold: (Boolean) -> Unit = {}, onGain: (Float) -> Unit, content: @Composable RowScope.(held: Boolean) -> Unit) {
    val now by rememberUpdatedState(gain); val set by rememberUpdatedState(onGain); val hold by rememberUpdatedState(onHold); val feel = LocalHapticFeedback.current
    val end = toPlace(most); var held by remember { mutableStateOf(false) }
    Row(modifier.fillMaxWidth().heightIn(min = tall).alpha(if (enabled) 1f else 0.45f)
        .semantics {
            contentDescription = "$name volume"; stateDescription = if (gain <= 0.0001f) "muted" else "${dbText(gain)} dB"
            progressBarRangeInfo = ProgressBarRangeInfo(toPlace(gain), 0f..end)
            if (enabled) setProgress { p -> set(minOf(most, toGain(snapped(p.coerceIn(0f, end))))); true } else disabled()
        }
        .pointerInput(enabled, most) {
            if (!enabled) return@pointerInput
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                var way = Offset.Zero
                while (way.getDistance() <= viewConfiguration.touchSlop) {
                    val c = awaitPointerEvent().changes.find { it.id == down.id } ?: return@awaitEachGesture
                    if (!c.pressed) return@awaitEachGesture
                    way += c.positionChange()
                    if (way.getDistance() > viewConfiguration.touchSlop) { if (isSideways(way.x, way.y)) c.consume() else return@awaitEachGesture }
                }
                var place = toPlace(now) + (way.x - sign(way.x) * viewConfiguration.touchSlop) / size.width; var middle = toPlace(now) == UNITY
                fun go() {
                    val p = snapped(place.coerceIn(0f, end))
                    if (p == UNITY && !middle) feel.performHapticFeedback(HapticFeedbackType.SegmentTick)
                    middle = p == UNITY
                    set(minOf(most, toGain(p)))
                }
                held = true; hold(true)
                try { go(); horizontalDrag(down.id) { place += it.positionChange().x / size.width; it.consume(); go() } } finally { held = false; hold(false) }
            }
        }
        .drawBehind { volume(toPlace(gain), level.floatValue, back, fill) }
        .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 18.dp),
        Arrangement.spacedBy(12.dp), Alignment.CenterVertically) { content(held) }
}

// The colours of the level stay where they are, and it uncovers them: amber and red always mean the same.
private fun DrawScope.volume(place: Float, level: Float, back: Color, fill: Color) {
    val x = size.width * place; val bar = 5.dp.toPx(); val y = size.height - 7.dp.toPx() - bar; val zero = size.width * UNITY
    drawRect(back); drawRect(fill, size = Size(x, size.height))
    drawRect(Look.well, Offset(0f, y), Size(size.width, bar))
    if (level > 0) drawRect(Brush.horizontalGradient(0f to Look.ok, 0.66f to Look.ok, 0.68f to Look.warn, 0.749f to Look.warn, 0.75f to Look.clip, 1f to Look.clip, endX = size.width), Offset(0f, y), Size(size.width * level, bar))
    drawRect(Look.dim, Offset(zero - 0.5.dp.toPx(), y - 5.dp.toPx()), Size(1.dp.toPx(), bar + 9.dp.toPx()))
    // The knob stays clear of the round corners.
    val w = 6.dp.toPx(); val h = 17.dp.toPx(); val at = Offset((x - w / 2).coerceIn(12.dp.toPx(), size.width - w - 12.dp.toPx()), y + bar / 2 - h / 2); val r = CornerRadius(w / 2)
    drawRoundRect(Look.back, at - Offset(2.dp.toPx(), 0f), Size(w + 4.dp.toPx(), h), CornerRadius(w)); drawRoundRect(Look.text, at, Size(w, h), r)
}
