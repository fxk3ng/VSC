package com.felix.vsc.remote

import java.net.URI
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlin.math.roundToInt

// What is shown, and how it is read from the answers of VSC. What is missing or of another kind
// counts as not there: the app may be older or newer than VSC.

data class App(val id: Long, val name: String, val icon: String, val gain: Float, val inUse: Boolean, val transport: String, val bundle: String = "")
data class Tab(val browser: String, val id: Long, val title: String, val icon: String, val volume: Float, val muted: Boolean, val inUse: Boolean, val track: Track?, val rank: Rank? = null, val ranks: Boolean = false)     // rank: null as its browser; ranks: its plugin can duck
data class Track(val title: String, val artist: String)
data class Monitor(val mono: Boolean = false, val dim: Boolean = false, val mute: Boolean = false)
data class Scenes(val all: List<String> = emptyList(), val now: String = "")
// Ducking: while a master plays, the slaves get quieter. None is left alone.
enum class Rank { Master, Slave, None }
data class Ducking(val on: Boolean, val db: Double, val masters: List<String>, val exempt: List<String>, val all: JsonObject)
// What each mode plays on, one of the two corrections, and the upmix.
data class Output(val device: String = "", val channel: Int = 0) { val text get() = if (device.isEmpty()) "Nothing chosen yet" else if (channel > 0) "$device $channel/${channel + 1}" else device }
data class Stage(val name: String = "", val on: Boolean = false, val filled: Boolean = false)
data class Sound(val own: Stage = Stage(), val room: Stage = Stage(), val place: String = "")
data class Upmix(val on: Boolean = false, val layout: String = "", val sub: Boolean = false)
enum class Mode(val key: String, val title: String) { Headphones("headphones", "Headphones"), Loudspeakers("loudspeakers", "2.0 / 2.1"), Multichannel("multichannel", "Multichannel") }

val App.key get() = "app:$id"
val Tab.key get() = "tab:$browser:$id"
const val MASTER = "master"

fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: ""
fun JsonObject.number(key: String, or: Double = 0.0) = (this[key] as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() } ?: or
fun JsonObject.flag(key: String, or: Boolean = false) = (this[key] as? JsonPrimitive)?.booleanOrNull ?: or
fun JsonObject.all(key: String) = (this[key] as? JsonArray)?.filterIsInstance<JsonObject>() ?: emptyList()
fun JsonObject.part(key: String) = this[key] as? JsonObject ?: JsonObject(emptyMap())

fun appsFrom(o: JsonObject) = o.all("apps").map { App(it.number("id").toLong(), it.text("name"), it.text("icon"), it.number("gain", 1.0).toFloat(), it.flag("inUse", true), it.text("transport"), it.text("bundleId")) }
fun tabsFrom(o: JsonObject) = o.all("browsers").flatMap { b ->
    b.all("tabs").map { t ->
        Tab(b.text("browser"), t.number("id").toLong(), t.text("title").ifEmpty { siteOf(t.text("url")) }, t.text("icon"), t.number("volume", 1.0).toFloat(), t.flag("muted"), t.flag("inUse", true), trackFrom(t.part("meta")),
            Rank.entries.find { it.name.lowercase() == t.text("role") }, b.flag("roles", b.flag("current")))
    }
}
fun tracksFrom(o: JsonObject) = o.all("apps").mapNotNull { a -> trackFrom(a)?.let { a.number("id").toLong() to it } }.toMap()
private fun trackFrom(o: JsonObject) = o.text("title").takeIf { it.isNotEmpty() }?.let { Track(it, o.text("artist")) }
fun siteOf(url: String) = runCatching { URI(url).host }.getOrNull()?.removePrefix("www.") ?: ""
fun monitorFrom(o: JsonObject) = Monitor(o.flag("mono"), o.flag("dim"), o.flag("mute"))
fun scenesFrom(o: JsonObject) = Scenes(o.texts("scenes"), o.text("active"))
private fun JsonObject.texts(key: String) = (this[key] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull } ?: emptyList()
fun duckingFrom(o: JsonObject) = (o["ducking"] as? JsonObject)?.let { Ducking(it.flag("enabled"), it.number("db", 20.0), it.texts("triggers"), it.texts("exempt"), it) }
fun Ducking.toJson() = JsonObject(all + mapOf("enabled" to JsonPrimitive(on), "db" to JsonPrimitive(db), "triggers" to listOfTexts(masters), "exempt" to listOfTexts(exempt)))
private fun listOfTexts(all: List<String>) = buildJsonArray { all.forEach { add(JsonPrimitive(it)) } }
// As in useApps.ts: an app is a slave until something else is chosen, and to name a master is reason enough to switch ducking on.
fun Ducking.rankOf(app: App) = when (app.bundle) { "" -> null; in masters -> Rank.Master; in exempt -> Rank.None; else -> Rank.Slave }
fun Ducking.with(app: App, rank: Rank) = copy(on = on || rank == Rank.Master, masters = masters - app.bundle + listOfNotNull(app.bundle.takeIf { rank == Rank.Master }), exempt = exempt - app.bundle + listOfNotNull(app.bundle.takeIf { rank == Rank.None }))
fun Ducking.by(change: Int) = copy(db = (db.roundToInt() + change).coerceIn(3, 60).toDouble())
fun modeFrom(o: JsonObject) = o.part("listening").text("now").let { now -> Mode.entries.find { it.key == now } }
fun outputsFrom(o: JsonObject) = o.part("listening").let { l -> Mode.entries.associateWith { m -> l.part(m.key).let { Output(it.text("deviceName"), it.number("channel").toInt()) } } }
// "HD 650 · measured (3 positions) · changed": what is behind the name is for the page of the EQ.
fun nameOf(label: String) = label.removeSuffix(" · changed").replace(Regex(" · measured \\(\\d+ positions?\\)$"), "")
private fun stageFrom(o: JsonObject, label: String, on: Boolean): Stage {
    val filled = o.all("global").isNotEmpty() || (o["channels"] as? JsonArray)?.any { (it as? JsonArray)?.isNotEmpty() == true } == true
    return Stage(if (filled) nameOf(label).ifEmpty { "Filters set by hand" } else "No correction", on && filled, filled)
}
fun soundFrom(o: JsonObject) = o.part("room").let { r -> Sound(stageFrom(o, o.text("preset"), !o.flag("bypass")), stageFrom(r, r.text("label"), r.flag("on", true)), o.text("place")) }
fun presetsFrom(o: JsonObject) = o.texts("presets")
fun upmixFrom(o: JsonObject) = Upmix(o.flag("upmix"), o.text("layout"), o.flag("sub"))
// "5+2" with a subwoofer is 5.1.2.
val Upmix.speakers get() = layout.split("+").let { (listOf(it[0], if (sub) "1" else "0") + it.drop(1)).joinToString(".") }
fun outputFrom(o: JsonObject) = o.text("current").let { uid -> o.all("devices").find { it.text("uid") == uid }?.text("name") ?: "" }
// "<app id>" or "<browser>:<tab id>", the peak. No number: it plays, but nobody knows how loud.
fun levelsFrom(o: JsonObject) = o.part("levels").entries.associate { (k, v) -> (if (':' in k) "tab:$k" else "app:$k") to ((v as? JsonPrimitive)?.takeIf { it !is JsonNull }?.doubleOrNull?.toFloat() ?: 0f) }
fun masterLevelFrom(o: JsonObject) = (o["outputs"] as? JsonArray)?.maxOfOrNull { (it as? JsonPrimitive)?.doubleOrNull?.toFloat() ?: 0f } ?: 0f

// The app that a browser with the plugin belongs to, as in AppsView.tsx.
private val BROWSERS = mapOf("firefox" to "firefox", "chrome" to "google chrome", "chromium" to "chromium", "brave" to "brave", "edge" to "microsoft edge", "vivaldi" to "vivaldi", "opera" to "opera")
fun tabsOf(app: App, tabs: List<Tab>) = tabs.filter { t -> BROWSERS[t.browser]?.let { it in app.name.lowercase() } == true }

// One row: an app with its tabs. Only what plays or did in the last minutes, unless all are wanted.
data class Row(val app: App, val tabs: List<Tab>)
fun rowsOf(apps: List<App>, tabs: List<Tab>, all: Boolean) = apps.mapNotNull { a ->
    val own = tabsOf(a, tabs).filter { all || it.inUse }
    if (all || a.inUse || own.isNotEmpty()) Row(a, own) else null
}
