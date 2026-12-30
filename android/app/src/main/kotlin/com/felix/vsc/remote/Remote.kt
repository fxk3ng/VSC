package com.felix.vsc.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities.TRANSPORT_ETHERNET
import android.net.NetworkCapabilities.TRANSPORT_VPN
import android.net.NetworkCapabilities.TRANSPORT_WIFI
import android.os.SystemClock
import android.webkit.CookieManager
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import java.io.IOException
import java.net.Inet4Address
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class Link { None, Looking, On, Lost, Unpaired, Old }

// The connection to VSC while the app is seen, and everything that is shown of it. All of this is
// on the main thread, only the waiting for answers is not.
class Remote(private val context: Context, private val scope: CoroutineScope) {
    private val kept = context.getSharedPreferences("computers", Context.MODE_PRIVATE)
    var computers by mutableStateOf(computersFrom(kept.getString("all", "") ?: "")); private set
    val computer get() = computers.firstOrNull()

    var link by mutableStateOf(if (computers.isEmpty()) Link.None else Link.Looking); private set
    var oldVersion by mutableStateOf(""); private set                   // of a VSC that is too old for this app
    var pairing by mutableStateOf(false); private set
    var searching by mutableStateOf(false); private set
    var message by mutableStateOf("")

    var apps by mutableStateOf<List<App>?>(null); private set           // null: not known yet
    var allowed by mutableStateOf(true); private set                    // the system lets VSC see the apps
    var tabs by mutableStateOf(emptyList<Tab>()); private set
    var tracks by mutableStateOf(emptyMap<Long, Track>()); private set
    var monitor by mutableStateOf(Monitor()); private set
    var scenes by mutableStateOf(Scenes()); private set
    var ducking by mutableStateOf<Ducking?>(null); private set          // null: not known yet, and so not to be changed
    var mode by mutableStateOf<Mode?>(null); private set
    var output by mutableStateOf<String?>(null); private set            // empty: none is open
    var switching by mutableStateOf<Mode?>(null); private set
    var outputs by mutableStateOf(emptyMap<Mode, Output>()); private set
    var sound by mutableStateOf(Sound()); private set
    var presets by mutableStateOf(emptyList<String>()); private set
    var upmix by mutableStateOf(Upmix()); private set
    val gains = mutableStateMapOf<String, Float>()                      // by the key of an app, a tab or the master
    val meters = Meters()
    val pictures = mutableStateMapOf<String, Picture>()

    private val own = Own { SystemClock.elapsedRealtime() }
    private var touched = 0                                             // an answer from before a change made here does not count
    private var job: Job? = null
    var watching = true                                                 // the faders are on the screen, and not the page of VSC

    // Apps of which only the volume is shown. By name: the number of an app is another one after each start of it.
    var folded by mutableStateOf(kept.getStringSet("folded", null)?.toSet() ?: emptySet()); private set
    fun fold(app: String) { folded = if (app in folded) folded - app else folded + app; kept.edit { putStringSet("folded", folded) } }

    fun start() { if (job?.isActive != true) job = scope.launch { live() } }
    fun stop() { job?.cancel(); job = null }

    // ---- Computers ----

    private fun keep(all: List<Computer>) { computers = all; kept.edit { putString("all", all.toText()) } }

    // The link that VSC shows, from the camera, pasted or shared. True: it is paired.
    suspend fun pair(text: String): Boolean {
        val asked = computerIn(text)
        if (asked == null) { message = "This is no pairing link of VSC."; return false }
        pairing = true
        try {
            val found = withContext(Dispatchers.IO) { named(asked, Vsc(asked).hello()) }
            message = ""; use(found)
            return true
        } catch (_: NotPaired) { message = "This link has expired. Use the one that VSC shows now."
        } catch (x: TooOld) { message = tooOld(asked.host, x.version)
        } catch (_: IOException) { message = "VSC does not answer at ${asked.host}. Are both in the same network?"
        } finally { pairing = false }
        return false
    }

    fun use(c: Computer) {
        stop(); keep(computers.with(c)); link = Link.Looking
        apps = null; tabs = emptyList(); tracks = emptyMap(); monitor = Monitor(); scenes = Scenes(); ducking = null; mode = null; output = null; switching = null
        outputs = emptyMap(); sound = Sound(); presets = emptyList(); upmix = Upmix()
        gains.clear(); own.clear(); meters.clear(); pictures.clear(); start()
    }

    fun forget(c: Computer) {
        val inUse = c == computer
        runCatching { CookieManager.getInstance().setCookie(c.base, "vsc_pair=; Max-Age=0; Path=/") }           // AllPage.kt; not every device has a WebView
        keep(computers - c)
        if (inUse) computer?.let(::use) ?: run { stop(); link = Link.None }
    }

    fun searchNetwork() {
        val c = computer ?: return
        if (searching) return
        searching = true
        scope.launch {
            try {
                val mine = ownAddress()
                val found = mine?.let { search(c, it) }
                if (found != null) use(found) else message = if (mine == null) "This phone is not in a Wi-Fi." else "${c.title} was not found in this network."
            } finally { searching = false }
        }
    }

    // In a home network only: never the one of a mobile carrier, nor a VPN.
    @Suppress("DEPRECATION") private fun ownAddress(): Inet4Address? {
        val net = context.getSystemService(ConnectivityManager::class.java)
        val home = net.allNetworks.filter { n -> net.getNetworkCapabilities(n)?.let { (it.hasTransport(TRANSPORT_WIFI) || it.hasTransport(TRANSPORT_ETHERNET)) && !it.hasTransport(TRANSPORT_VPN) } == true }
        return home.flatMap { net.getLinkProperties(it)?.linkAddresses ?: emptyList() }.map { it.address }.filterIsInstance<Inet4Address>().firstOrNull { it.isSiteLocalAddress }
    }

    private fun named(c: Computer, settings: JsonObject) = c.copy(name = settings.text("name").ifEmpty { c.name }, platform = settings.text("platform"))

    // ---- The connection ----

    private suspend fun live() {
        while (true) {
            val c = computer ?: return
            try {
                val found = find(c)
                if (found != c) keep(computers.with(found))
                talk(Vsc(found))
            } catch (x: IOException) {
                currentCoroutineContext().ensureActive()                  // an old connection may fail long after there is a new one
                if (x is NotPaired) { link = Link.Unpaired; return }
                if (x is TooOld) { oldVersion = x.version; link = Link.Old } else link = Link.Lost
            }
            meters.clear(); delay(1500)
        }
    }

    private suspend fun find(c: Computer): Computer {
        var why: IOException? = null
        for (host in c.hosts) try {
            val at = c.copy(host = host)
            return named(at, withContext(Dispatchers.IO) { Vsc(at).hello() })
        } catch (x: IOException) { why = x; if (x is TooOld || x is NotPaired && host == c.host) throw x }
        throw why!!
    }

    // Until there is no answer. VSC has a mark for each part of its settings: what has another one is fetched.
    private suspend fun talk(vsc: Vsc) = coroutineScope {
        val now: suspend (String) -> JsonObject = { path -> withContext(Dispatchers.IO) { vsc.get(path) } }
        // Something that changes by itself. If one answer is missing, the next one will do.
        fun every(ms: Long, job: suspend () -> Unit) = launch { while (isActive) { try { job() } catch (x: NotPaired) { throw x } catch (_: IOException) { }; delay(ms) } }

        suspend fun fetchApps() { val o = now("/api/app-mixer"); val all = appsFrom(o); allowed = o.flag("available", true); all.forEach { gains[it.key] = own.value(it.key, it.gain) }; apps = all; all.forEach { picture(vsc, it.icon) } }
        suspend fun fetchTabs() { val all = tabsFrom(now("/api/browser/tabs")); all.forEach { gains[it.key] = own.value(it.key, it.volume); picture(vsc, it.icon) }
            tabs = all.map { t -> t.copy(muted = own.value(t.key + ":mute", if (t.muted) 1f else 0f) > 0.5f, rank = Rank.entries.getOrNull(own.value(t.key + ":rank", t.rank.place).toInt())) } }
        suspend fun fetch(part: String) {
            while (true) {
                val before = touched
                val take: () -> Unit = when (part) {
                    "monitor" -> now("/api/monitor").let { { monitor = monitorFrom(it) } }
                    "routing" -> now("/api/routing").let { { gains[MASTER] = own.value(MASTER, it.number("master", 1.0).toFloat()) } }
                    "scenes" -> now("/api/scenes").let { { scenes = scenesFrom(it) } }
                    "settings" -> now("/api/settings").let { { ducking = duckingFrom(it) } }
                    "output" -> { val devices = now("/api/output-devices"); now("/api/output-profile").let { { output = outputFrom(devices); mode = modeFrom(it); outputs = outputsFrom(it) } } }
                    "sound" -> now("/api/eq").let { { sound = soundFrom(it) } }
                    "presets" -> now("/api/presets").let { { presets = presetsFrom(it) } }
                    "speakers" -> now("/api/speakers").let { { upmix = upmixFrom(it) } }
                    "apps" -> return fetchApps()
                    "tabs" -> return fetchTabs()
                    else -> return
                }
                if (touched == before) return take()
                delay(100)
            }
        }

        link = Link.On
        every(1000) { fetchApps() }
        every(1000) { fetchTabs() }
        every(2000) { tracks = tracksFrom(now("/api/now-playing")) }
        every(3000) { fetch("routing") }                                 // if a change made here did not arrive
        every(1500) { fetch("scenes") }                                  // the mark of the one in use goes away with the next fader
        every(5000) { fetch("output") }                                  // the name of a device, if the system changes it
        every(66) { if (watching) { meters.hear(levelsFrom(now("/api/app-mixer/levels")) + (MASTER to masterLevelFrom(now("/api/meters")))) } }

        val marks = HashMap<String, String>()
        var missed = 0; var moved = 0L
        while (true) {
            val all = try { now("/api/changes").also { missed = 0 } } catch (x: NotPaired) { throw x } catch (x: IOException) { if (++missed > 2) throw x; delay(300); continue }
            for ((part, mark) in all) {
                val text = (mark as? JsonPrimitive)?.content ?: continue
                if (marks.put(part, text) != text) { moved = SystemClock.elapsedRealtime(); launch { try { fetch(part) } catch (x: NotPaired) { throw x } catch (_: IOException) { marks.remove(part) } } }
            }
            delay(if (SystemClock.elapsedRealtime() - moved < 2000) 60 else 250)          // quick while something moves
        }
    }

    // ---- What is changed here ----

    private val waiting = HashMap<String, Pair<String, JsonObject>>(); private val busy = HashSet<String>()

    // While one is on its way, the next ones for the same thing become one, and of each value the last counts.
    private fun send(key: String, path: String, body: JsonObject, then: (JsonObject) -> Unit = {}) {
        val c = computer ?: return
        touched++; waiting[key] = path to JsonObject((waiting[key]?.second ?: emptyMap()) + body)
        if (!busy.add(key)) return
        scope.launch {
            try {
                while (true) {
                    val (p, b) = waiting.remove(key) ?: break
                    val answer = withContext(Dispatchers.IO) { Vsc(c).post(p, b) }
                    if (key !in waiting) then(answer)
                    delay(35)
                }
            } catch (x: Refused) { message = x.message ?: "" } catch (_: NotPaired) { link = Link.Unpaired; stop() } catch (_: IOException) { message = "${c.title} did not answer." } finally { waiting.remove(key); busy.remove(key); touched++ }
        }
    }

    fun hold(key: String) = own.hold(key)
    fun release(key: String) = own.release(key)
    private fun move(key: String, gain: Float) { own.put(key, gain); gains[key] = gain }

    fun setMaster(gain: Float) { move(MASTER, gain); send(MASTER, "/api/routing", buildJsonObject { put("master", gain) }) }
    fun setGain(app: App, gain: Float) { move(app.key, gain); send(app.key, "/api/app-mixer/gain", buildJsonObject { put("id", app.id); put("gain", gain) }) }
    fun setGain(tab: Tab, gain: Float) { val g = minOf(1f, gain); move(tab.key, g); command(tab, "volume", g) }

    // Mute keeps the volume in mind and brings it back.
    private val before = HashMap<String, Float>()
    fun mute(app: App) { val g = gains[app.key] ?: app.gain; if (g > 0.0001f) { before[app.key] = g; setGain(app, 0f) } else setGain(app, before.remove(app.key) ?: 1f) }
    fun mute(tab: Tab) {
        own.put(tab.key + ":mute", if (tab.muted) 0f else 1f)
        tabs = tabs.map { if (it.key == tab.key) it.copy(muted = !tab.muted) else it }
        command(tab, "mute", if (tab.muted) 0f else 1f)
    }

    // Pressed twice is meant twice.
    private var presses = 0
    fun transport(app: App, cmd: String) = send("press ${++presses}", "/api/app-mixer/transport", buildJsonObject { put("id", app.id); put("cmd", cmd) })
    fun playPause(tab: Tab) = command(tab, "playpause", 0f, "press ${++presses}")
    private fun command(tab: Tab, cmd: String, value: Float, key: String = "${tab.key} $cmd") =
        send(key, "/api/browser/tab-command", buildJsonObject { put("browser", tab.browser); put("tabId", tab.id); put("cmd", cmd); put("value", value) })

    fun set(next: Monitor) {
        val now = monitor; monitor = next
        send("monitor", "/api/monitor", buildJsonObject { if (next.mono != now.mono) put("mono", next.mono); if (next.dim != now.dim) put("dim", next.dim); if (next.mute != now.mute) put("mute", next.mute) }) { monitor = monitorFrom(it) }
    }
    fun load(scene: String) { scenes = scenes.copy(now = scene); send("scene", "/api/scenes/load", buildJsonObject { put("name", scene) }) }

    fun set(next: Ducking) { ducking = next; send("ducking", "/api/settings/ducking", next.toJson()) { a -> duckingFrom(a)?.let { ducking = it } } }
    fun rankOf(app: App) = ducking?.rankOf(app)
    fun rankOf(tab: Tab, browser: App) = if (tab.ranks) tab.rank ?: rankOf(browser) else null
    fun setRank(app: App, rank: Rank) { ducking?.let { set(it.with(app, rank)) } }
    // A tab does what its browser does: only what differs is kept for it.
    fun setRank(tab: Tab, browser: App, rank: Rank) {
        val differs = rank.takeIf { it != rankOf(browser) }
        own.put(tab.key + ":rank", differs.place)
        tabs = tabs.map { if (it.key == tab.key) it.copy(rank = differs) else it }
        send(tab.key + " rank", "/api/browser/tab-role", buildJsonObject { put("browser", tab.browser); put("tabId", tab.id); put("role", differs?.name?.lowercase() ?: "") })
        ducking?.let { if (rank == Rank.Master && !it.on) set(it.copy(on = true)) }
    }
    private val Rank?.place get() = this?.ordinal?.toFloat() ?: -1f

    // The corrections, to hear the difference, and another one from the user's own. They belong to the
    // output that is open: place says which, so that a tap that is late changes no other one.
    private fun here(body: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit) = buildJsonObject { body(); if (sound.place.isNotEmpty()) put("place", sound.place) }
    fun setOwn(on: Boolean) { sound = sound.copy(own = sound.own.copy(on = on)); send("eq", "/api/eq/bypass", here { put("on", !on) }) }
    fun setRoom(on: Boolean) { sound = sound.copy(room = sound.room.copy(on = on)); send("room", "/api/eq/room/bypass", here { put("on", !on) }) }
    fun loadPreset(name: String) { sound = sound.copy(own = Stage(name, on = true, filled = true)); send("preset", "/api/presets/load", buildJsonObject { put("name", name); put("only", "eq") }) }
    fun setUpmix(on: Boolean) { upmix = upmix.copy(on = on); send("upmix", "/api/speakers", here { put("upmix", on) }) { upmix = upmixFrom(it) } }

    fun listen(next: Mode) {
        val c = computer ?: return
        if (switching != null || next == mode) return
        switching = next; touched++
        scope.launch {
            try { withContext(Dispatchers.IO) { Vsc(c).post("/api/listening", buildJsonObject { put("mode", next.key) }) }; mode = next
            } catch (x: Refused) { message = x.message ?: "" } catch (_: IOException) { message = "${c.title} did not answer." } finally { switching = null; touched++ }
        }
    }

    // The volume keys of the phone. Where the master cannot be seen, it is said how loud it is now.
    fun nudge(up: Boolean, seen: Boolean) { val now = gains[MASTER] ?: return; stepped(now, up).let { if (it != now) setMaster(it); if (!seen) message = "Master ${dbText(it)} dB" } }

    private fun picture(vsc: Vsc, from: String) {
        if (from.isEmpty() || from in pictures || pictures.size > 200) return
        pictures[from] = Picture(null)
        scope.launch { try { pictures[from] = pictureFrom(vsc, from) } catch (_: IOException) { pictures.remove(from) } }
    }
}

// An older copy of VSC may be the one that runs, though the newest is installed.
fun tooOld(where: String, version: String) = "VSC ${version.ifEmpty { "there" }} on $where is too old for this app. Quit it there, and open the newest VSC."
