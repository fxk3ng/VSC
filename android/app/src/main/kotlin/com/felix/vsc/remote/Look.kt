package com.felix.vsc.remote

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

// The look of VSC (ui.css): blue is only what is on and changes the sound. Where you are is white,
// and the next step to take is a white button.
object Look {
    val back = Color(0xFF17181A); val panel = Color(0xFF212326); val raised = Color(0xFF2D3034); val line = Color(0xFF3A3E43); val well = Color(0xFF0C0D0E)
    val fill = Color(0xFF363B41); val higher = Color(0xFF464C53); val soft = Color(0xFFBEC2C7)      // as far as a volume goes, the same on raised, and quieter text on it
    val text = Color(0xFFECEDED); val dim = Color(0xFFA3A8AE); val accent = Color(0xFF7CC4FF); val onLamp = Color(0xFF07131D)
    val ok = Color(0xFF54D17A); val warn = Color(0xFFFFC53D); val clip = Color(0xFFFF6A5E); val brand = Color(0xFFFF8F1F)
    val round = RoundedCornerShape(10.dp); val card = RoundedCornerShape(16.dp)
    val font = FontFamily(Font(R.font.barlow_regular), Font(R.font.barlow_medium, FontWeight.Medium), Font(R.font.barlow_semibold, FontWeight.SemiBold), Font(R.font.barlow_bold, FontWeight.Bold))
}

@Composable fun Text(text: String, modifier: Modifier = Modifier, color: Color = Look.text, size: TextUnit = 16.sp, weight: FontWeight = FontWeight.Normal, align: TextAlign = TextAlign.Start, lines: Int = Int.MAX_VALUE) =
    BasicText(text, modifier, TextStyle(color = color, fontSize = size, lineHeight = size * 1.35f, fontWeight = weight, fontFamily = Look.font, textAlign = align, fontFeatureSettings = "tnum"), maxLines = lines, overflow = TextOverflow.Ellipsis)

@Composable fun Title(text: String, modifier: Modifier = Modifier) = Text(text, modifier, size = 22.sp, weight = FontWeight.SemiBold)

// go: the next step. on: null for a button that is none to switch. lamp: its colour when it is on, red for
// silence and yellow for less.
@Composable fun Btn(text: String, modifier: Modifier = Modifier, on: Boolean? = null, go: Boolean = false, enabled: Boolean = true, name: String = text, glyph: Glyph? = null, small: Boolean = false, lamp: Color = Look.accent, press: MutableInteractionSource? = null, onClick: () -> Unit) {
    val lit = on == true; val ink = if (lit) Look.onLamp else if (go) Look.back else Look.text
    Row(modifier.alpha(if (enabled) 1f else 0.4f).clip(Look.round).background(if (lit) lamp else if (go) Look.text else Look.raised)
        .border(1.dp, if (lit || go) Color.Transparent else Look.line, Look.round)
        .clickable(enabled, onClickLabel = null, role = Role.Button, interactionSource = press, onClick = onClick)
        .semantics(mergeDescendants = true) { if (name != text) contentDescription = name; if (on != null) toggleableState = ToggleableState(on) }
        .defaultMinSize(if (small) 44.dp else 48.dp, if (small) 44.dp else 48.dp).padding(horizontal = 12.dp),
        Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
        if (glyph != null) Draw(glyph, ink)
        if (text.isNotEmpty()) Text(text, if (name != text) Modifier.clearAndSetSemantics { } else Modifier, ink, weight = FontWeight.SemiBold, lines = 1)
    }
}

@Composable fun RowScope.Even(text: String, on: Boolean, enabled: Boolean = true, lamp: Color = Look.accent, onClick: () -> Unit) = Btn(text, Modifier.weight(1f), on, enabled = enabled, lamp = lamp, onClick = onClick)

// One step of a number. Held down, it goes on by itself.
@Composable fun Step(text: String, name: String, enabled: Boolean, onStep: () -> Unit) {
    val press = remember { MutableInteractionSource() }; val down by press.collectIsPressedAsState(); val step by rememberUpdatedState(onStep); var ran by remember { mutableStateOf(false) }
    LaunchedEffect(down) { if (down) { delay(450); ran = true; while (true) { step(); delay(80) } } else ran = false }
    Btn(text, enabled = enabled, name = name, small = true, press = press) { if (!ran) step() }
}

// Drawings in their own units: filled ones and lines.
class Glyph(val width: Float, val height: Float, val fill: String = "", val line: String = "", val stroke: Float = 1.8f, val size: Dp = 20.dp)
object Glyphs {
    val play = Glyph(16f, 12f, "M1 1 L8 6 L1 11 Z M10 1 H11.8 V11 H10 Z M13 1 H14.8 V11 H13 Z")
    val next = Glyph(16f, 12f, "M2 1 L10 6 L2 11 Z M11 1 H13 V11 H11 Z")
    val prev = Glyph(16f, 12f, "M14 1 L6 6 L14 11 Z M3 1 H5 V11 H3 Z")
    val close = Glyph(16f, 16f, "M3.4 2 L8 6.6 L12.6 2 L14 3.4 L9.4 8 L14 12.6 L12.6 14 L8 9.4 L3.4 14 L2 12.6 L6.6 8 L2 3.4 Z", size = 16.dp)
    val headphones = Glyph(20f, 20f, "M3.4 11.5h1.2a1.4 1.4 0 0 1 1.4 1.4v3.2a1.4 1.4 0 0 1-1.4 1.4h-1.2a1.4 1.4 0 0 1-1.4-1.4v-3.2a1.4 1.4 0 0 1 1.4-1.4z M15.4 11.5h1.2a1.4 1.4 0 0 1 1.4 1.4v3.2a1.4 1.4 0 0 1-1.4 1.4h-1.2a1.4 1.4 0 0 1-1.4-1.4v-3.2a1.4 1.4 0 0 1 1.4-1.4z", "M3 12v-1.5a7 7 0 0 1 14 0V12", size = 24.dp)
    val stereo = Glyph(20f, 20f, "M8.6 6a1.4 1.4 0 1 0 2.8 0a1.4 1.4 0 1 0-2.8 0z", "M6.1 1.9h7.8a1.6 1.6 0 0 1 1.6 1.6v13a1.6 1.6 0 0 1-1.6 1.6h-7.8a1.6 1.6 0 0 1-1.6-1.6v-13a1.6 1.6 0 0 1 1.6-1.6z M7.1 12.6a2.9 2.9 0 1 0 5.8 0a2.9 2.9 0 1 0-5.8 0z", size = 24.dp)
    val many = Glyph(20f, 20f, "M1.4 3h4v5.4h-4z M8 1.4h4v5.4h-4z M14.6 3h4v5.4h-4z M2.6 12.6h4v5.4h-4z M13.4 12.6h4v5.4h-4z", "M8.3 11.6a1.7 1.7 0 1 0 3.4 0a1.7 1.7 0 1 0-3.4 0z", size = 24.dp)
    val faders = Glyph(20f, 20f, "M2 5.6h5v3.4h-5z M7.5 11h5v3.4h-5z M13 4h5v3.4h-5z", "M4.5 2v16 M10 2v16 M15.5 2v16", 1.4f, 22.dp)
    val curve = Glyph(24f, 16f, "M9.7 3a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0-4.6 0z", "M1 14C6.5 14 7 3 12 3S17.5 14 23 14", 2f, 26.dp)
    val more = Glyph(20f, 20f, line = "M3 5h14 M3 10h14 M3 15h14", size = 22.dp)
    val back = Glyph(20f, 20f, line = "M12.6 3.4L6 10l6.6 6.6", stroke = 2f, size = 22.dp)
    val open = Glyph(20f, 20f, line = "M7.6 4.6L13 10l-5.4 5.4", stroke = 1.8f)
    val down = Glyph(20f, 20f, line = "M3.6 6.8L10 13.2l6.4-6.4", stroke = 2.4f, size = 14.dp)
    val right = Glyph(20f, 20f, line = "M6.8 3.6L13.2 10l-6.4 6.4", stroke = 2.4f, size = 14.dp)
    val wires = Glyph(20f, 20f, "M3 3a2 2 0 1 0 4 0a2 2 0 1 0-4 0z M13 3a2 2 0 1 0 4 0a2 2 0 1 0-4 0z M3 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0z M13 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0z", "M5 4v2c0 5 10 3 10 8v2 M15 4v2c0 2-1.6 3-3.4 3.7 M5 16v-2c0-2 1.6-3 3.4-3.7", 1.6f, 24.dp)
    val mic = Glyph(20f, 20f, "M10 1.6a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0v-5a3 3 0 0 1 3-3z", "M4.4 9.4a5.6 5.6 0 0 0 11.2 0 M10 15v3.4 M7 18.4h6", 1.6f, 24.dp)
    val pulse = Glyph(20f, 20f, line = "M1.4 10h3.2l2.4-6.4l4 12.8l2.8-8.4l1.2 2h3.6", stroke = 1.7f, size = 24.dp)
    val gear = Glyph(20f, 20f, line = "M8.4 3.9 L8.6 1.6 L11.4 1.6 L11.6 3.9 L13.2 4.5 L14.9 3.1 L16.9 5.1 L15.5 6.8 L16.1 8.4 L18.4 8.6 L18.4 11.4 L16.1 11.6 L15.5 13.2 L16.9 14.9 L14.9 16.9 L13.2 15.5 L11.6 16.1 L11.4 18.4 L8.6 18.4 L8.4 16.1 L6.8 15.5 L5.1 16.9 L3.1 14.9 L4.5 13.2 L3.9 11.6 L1.6 11.4 L1.6 8.6 L3.9 8.4 L4.5 6.8 L3.1 5.1 L5.1 3.1 L6.8 4.5 Z M7.3 10a2.7 2.7 0 1 0 5.4 0a2.7 2.7 0 1 0-5.4 0z", stroke = 1.6f, size = 24.dp)
    val computer = Glyph(20f, 20f, line = "M3.5 4h13v9h-13z M1 16.4h18", stroke = 1.7f, size = 22.dp)
    val sound = Glyph(20f, 20f, "M2 7.4h3.4l4.6-4v13.2l-4.6-4h-3.4z", "M12.8 7a4.2 4.2 0 0 1 0 6 M15.2 4.6a7.6 7.6 0 0 1 0 10.8", 1.6f, 22.dp)
    val silent = Glyph(20f, 20f, "M2 7.4h3.4l4.6-4v13.2l-4.6-4h-3.4z", "M13 7.6l4.8 4.8 M17.8 7.6l-4.8 4.8", 1.7f, 22.dp)
}

// Lines of a list that belong together: one block, with a gap as wide as a hair between them.
@Composable fun Block(content: @Composable ColumnScope.() -> Unit) = Column(Modifier.fillMaxWidth().clip(Look.card), Arrangement.spacedBy(2.dp), content = content)
@Composable fun Caption(text: String) = Text(text, Modifier.padding(start = 6.dp, top = 6.dp).semantics { heading() }, Look.dim, 15.sp, FontWeight.SemiBold)

// One line, all of it for the finger. on: it is switched, or (pick) one of several. Else it opens something.
@Composable fun Line(title: String, about: String = "", glyph: Glyph? = null, on: Boolean? = null, pick: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val lit = pick && on == true; val ink = if (lit) Look.onLamp else Look.text
    val touch = if (on == null) Modifier.clickable(enabled, role = Role.Button, onClick = onClick) else if (pick) Modifier.selectable(on, enabled, Role.RadioButton, onClick = onClick) else Modifier.toggleable(on, enabled, Role.Switch) { onClick() }
    Row(Modifier.fillMaxWidth().background(if (lit) Look.accent else Look.panel).then(touch).heightIn(min = 66.dp).padding(16.dp, 10.dp).alpha(if (enabled) 1f else 0.4f), Arrangement.spacedBy(16.dp), Alignment.CenterVertically) {
        if (glyph != null) Draw(glyph, ink)
        Column(Modifier.weight(1f)) { Text(title, color = ink, size = 18.sp, weight = FontWeight.SemiBold, lines = 1); if (about.isNotEmpty()) Text(about, color = if (lit) Look.onLamp else Look.dim, size = 15.sp, lines = 2) }
        if (on == null) Draw(Glyphs.open, Look.dim) else if (!pick) Knob(on)
    }
}
@Composable private fun Knob(on: Boolean) = Canvas(Modifier.size(50.dp, 30.dp)) {
    val r = size.height / 2
    drawRoundRect(if (on) Look.accent else Look.well, cornerRadius = CornerRadius(r)); if (!on) drawRoundRect(Look.dim, style = Stroke(2.dp.toPx()), cornerRadius = CornerRadius(r))
    drawCircle(if (on) Look.onLamp else Look.dim, if (on) r * 0.68f else r * 0.52f, Offset(if (on) size.width - r else r, r))
}

// The top of a page that was opened from another one.
@Composable fun Top(title: String, onBack: () -> Unit) = Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(end = 16.dp), Arrangement.spacedBy(4.dp), Alignment.CenterVertically) {
    Box(Modifier.size(56.dp).clip(CircleShape).clickable(role = Role.Button, onClick = onBack).semantics { contentDescription = "Back" }, Alignment.Center) { Draw(Glyphs.back, Look.text) }
    Title(title, Modifier.weight(1f).semantics { heading() })
}

// A drawing to press, without a frame.
@Composable fun Key(glyph: Glyph, name: String, enabled: Boolean = true, on: Boolean? = null, lamp: Color = Look.clip, onClick: () -> Unit) =
    Box(Modifier.size(48.dp).clip(Look.round).background(if (on == true) lamp else Color.Transparent).clickable(enabled, role = Role.Button, onClick = onClick)
        .semantics { contentDescription = name; if (on != null) toggleableState = ToggleableState(on) }.alpha(if (enabled) 1f else 0.4f), Alignment.Center) { Draw(glyph, if (on == true) Look.onLamp else Look.text) }

@Composable fun Draw(g: Glyph, color: Color, modifier: Modifier = Modifier) {
    val (fill, line) = remember(g) { listOf(g.fill, g.line).map { d -> if (d.isEmpty()) null else PathParser().parsePathString(d).toPath() } }
    Canvas(modifier.size(g.size, g.size * (g.height / g.width))) {
        scale(size.width / g.width, size.height / g.height, Offset.Zero) { fill?.let { drawPath(it, color) }; line?.let { drawPath(it, color, style = Stroke(g.stroke)) } }
    }
}
