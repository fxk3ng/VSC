package com.felix.vsc.remote

import android.content.Context
import android.content.Intent
import android.view.KeyEvent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.core.content.edit
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test

private const val TOKEN = "0123456789abcdefABCDEF0123456789"

// Against the stand-in engine of webui/dev on the computer: see android/test.sh.
class RemoteTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val kept = context.getSharedPreferences("computers", Context.MODE_PRIVATE)
    private val here = Computer("localhost", 8798, TOKEN)
    private val vsc = Vsc(here)
    private lateinit var scene: ActivityScenario<MainActivity>

    private fun open(vararg all: Computer, share: String? = null) {
        kept.edit(commit = true) { putString("all", all.toList().toText()) }
        // The app keeps its connection: a new one for each test, as after a start.
        InstrumentationRegistry.getInstrumentation().runOnMainSync { (context.applicationContext as VscApp).remote.apply { stop(); computers.forEach(::forget); all.reversed().forEach(::use) } }
        scene = ActivityScenario.launch(Intent(context, MainActivity::class.java).apply { if (share != null) { action = Intent.ACTION_SEND; type = "text/plain"; putExtra(Intent.EXTRA_TEXT, share) } })
    }
    private fun until(what: String, ms: Long = 5000, ok: () -> Boolean) = ui.waitUntil(what, ms) { runCatching(ok).getOrDefault(false) }
    private fun there(m: SemanticsMatcher) = ui.onAllNodes(m).fetchSemanticsNodes().isNotEmpty()
    private fun connected() = until("connected") { there(hasText("Studio interface", substring = true)) && there(hasText("Spotify")) }
    private val mixer = SemanticsMatcher.keyIsDefined(SemanticsProperties.VerticalScrollAxisRange) and SemanticsMatcher.keyIsDefined(SemanticsActions.ScrollToIndex)
    private fun to(m: SemanticsMatcher) = ui.onNode(mixer).performScrollToNode(m)
    private fun page(name: String) = ui.onNode(hasText(name) and SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)).performClick()
    private fun master() = vsc.get("/api/routing").number("master")
    private fun gain(name: String) = vsc.get("/api/app-mixer").all("apps").first { it.text("name") == name }.number("gain")
    private fun tab(id: Int): JsonObject = vsc.get("/api/browser/tabs").all("browsers").flatMap { it.all("tabs") }.first { it.number("id").toInt() == id }
    private fun on(name: String) = ui.onNode((hasText(name) or hasContentDescription(name)) and isToggleable()).fetchSemanticsNode().config[SemanticsProperties.ToggleableState] == ToggleableState.On

    @Before fun fresh() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync { (context.applicationContext as VscApp).remote.apply { folded.toList().forEach(::fold) } }
        vsc.post("/api/routing", buildJsonObject { put("master", 0.5) }); vsc.post("/api/monitor", buildJsonObject { put("mute", false); put("dim", false); put("mono", false) })
        vsc.post("/api/app-mixer/gain", buildJsonObject { put("id", 1); put("gain", 0.5) }); vsc.post("/api/listening", buildJsonObject { put("mode", "headphones") })
        for ((cmd, v) in listOf("volume" to 0.5, "mute" to 0.0)) vsc.post("/api/browser/tab-command", buildJsonObject { put("browser", "firefox"); put("tabId", 11); put("cmd", cmd); put("value", v) })
    }
    @Before fun nobodyDucks() {
        duck(false); for (id in listOf(11, 12, 13)) vsc.post("/api/browser/tab-role", buildJsonObject { put("browser", "firefox"); put("tabId", id); put("role", "") })
    }
    private fun duck(on: Boolean, vararg masters: String) = vsc.post("/api/settings/ducking", buildJsonObject { put("enabled", on); put("db", 12); put("attackMs", 80); put("releaseMs", 400); put("triggers", buildJsonArray { masters.forEach { add(JsonPrimitive(it)) } }); put("exempt", buildJsonArray { }) })
    private fun ducking() = duckingFrom(vsc.get("/api/settings"))!!
    private fun bundle(name: String) = vsc.get("/api/app-mixer").all("apps").first { it.text("name") == name }.text("bundleId")
    @After fun close() { if (::scene.isInitialized) scene.close() }

    @Test fun theMasterFollowsTheFingerWithoutAJump() {
        open(here); connected()
        ui.onNodeWithContentDescription("Master volume").performTouchInput { down(Offset(width * 0.2f, centerY)); up() }
        Thread.sleep(400); assertEquals("a touch does not move it", 0.5, master(), 1e-6)
        ui.onNodeWithContentDescription("Master volume").performTouchInput { down(Offset(width * 0.2f, centerY)); repeat(12) { moveBy(Offset(-width * 0.01f, 0f)) }; up() }
        until("only a little quieter") { gainToDb(master().toFloat()) in -18f..-12f }
        Thread.sleep(300); assertTrue("${master()} stays", gainToDb(master().toFloat()) in -18f..-12f)
        until("the same on both") { there(hasText("${dbText(master().toFloat())} dB")) }
    }
    // Up and down over a volume is for the page, at the angles and speeds of a thumb.
    private fun first() = ui.onNode(mixer).fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()
    private fun swipe(on: String, x: Float, y: Float, ms: Long) = ui.onNodeWithContentDescription(on).performTouchInput { swipe(center, center + Offset(x * density, y * density), ms) }
    @Test fun swipingOverTheVolumesScrolls() {
        open(here); connected(); val all = vsc.get("/api/app-mixer").toString().replace(Regex("\"level\":[^,}]*"), ""); var moved = 0
        for ((x, y, ms) in listOf(Triple(0f, -260f, 300L), Triple(90f, -240f, 250L), Triple(-90f, -240f, 250L), Triple(30f, -300f, 90L), Triple(0f, -200f, 900L))) for (on in listOf("Spotify volume", "Firefox volume", "Mute Firefox")) {
            to(hasContentDescription("Spotify volume")); ui.waitForIdle(); val before = first()
            swipe(on, x, y, ms); ui.waitForIdle(); assertTrue("$on by $x, $y in $ms ms: ${first()} after $before", first() > before); moved++
        }
        Thread.sleep(300); assertEquals(15, moved); assertEquals("no volume has moved", all, vsc.get("/api/app-mixer").toString().replace(Regex("\"level\":[^,}]*"), "")); assertEquals(0.5, master(), 1e-6)
    }
    @Test fun sidewaysMovesTheVolumeAndNotThePage() {
        open(here); connected(); val before = first()
        ui.onNodeWithContentDescription("Spotify volume").performTouchInput { swipe(Offset(width * 0.2f, centerY), Offset(width * 0.32f, centerY + 12 * density), 400) }
        until("louder") { gain("Spotify") > 0.55 }; assertTrue("${gain("Spotify")} from where it was", gain("Spotify") < 1.6); assertEquals(before, first(), 0f)
    }
    @Test fun theVolumeKeysMoveTheMasterUpToZero() {
        open(here); connected()
        fun press(key: Int) = InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(key)
        press(KeyEvent.KEYCODE_VOLUME_DOWN); until("−7 dB") { dbText(master().toFloat()) == "−7.0" }
        repeat(12) { press(KeyEvent.KEYCODE_VOLUME_UP) }
        until("0 dB") { master() == 1.0 }
    }
    @Test fun whatMovesElsewhereMovesHere() {
        open(here); connected()
        vsc.post("/api/routing", buildJsonObject { put("master", 0.1) }); until("−20", 2000) { there(hasText("−20.0 dB")) }
        vsc.post("/api/monitor", buildJsonObject { put("dim", true) }); until("dim", 2000) { on("Dim") }
        vsc.post("/api/app-mixer/gain", buildJsonObject { put("id", 1); put("gain", 0.25) }); until("−12", 2000) { there(hasText("−12.0 dB")) }
    }
    @Test fun muteDimMono() {
        open(here); connected()
        ui.onNodeWithText("Mute").performClick(); until("mute") { monitorFrom(vsc.get("/api/monitor")) == Monitor(mute = true) }
        page("Sound"); ui.onNodeWithText("Mono").performScrollTo().performClick(); until("mono") { monitorFrom(vsc.get("/api/monitor")) == Monitor(mute = true, mono = true) }
        ui.onNodeWithText("Muted").performClick(); until("loud again") { monitorFrom(vsc.get("/api/monitor")) == Monitor(mono = true) }
    }
    @Test fun appsAndTabsHaveTheirOwnVolume() {
        open(here); connected()
        ui.onNodeWithContentDescription("Mute Spotify").performClick(); until("silent") { gain("Spotify") == 0.0 }
        ui.onNodeWithContentDescription("Mute Spotify").performClick(); until("as before") { gain("Spotify") == 0.5 }
        to(hasContentDescription("Concert recording volume"))
        ui.onNodeWithContentDescription("Concert recording volume").performSemanticsAction(SemanticsActions.SetProgress) { it(0.6f) }
        until("the tab") { dbText(tab(11).number("volume").toFloat()) == "−14.0" }
        ui.onNodeWithContentDescription("Mute Concert recording").performClick(); until("muted") { tab(11).flag("muted") }
        assertEquals("the app stays", 0.5, gain("Spotify"), 0.0)
    }
    @Test fun masterAndSlaveOfAnApp() {
        open(here); connected(); val m = "Master: Spotify"; val s = "Slave: Spotify"; val id = bundle("Spotify"); to(hasContentDescription(m)); until("a slave at first") { on(s) && !on(m) }
        ui.onNodeWithContentDescription(m).performClick(); until("the master, and ducking is on") { ducking().run { on && masters == listOf(id) && exempt.isEmpty() } }; until("shown") { on(m) && !on(s) && on("Ducking") }
        assertEquals("the rest stays", 80.0 to 400.0, ducking().all.run { number("attackMs") to number("releaseMs") })
        ui.onNodeWithContentDescription(m).performClick(); until("left out") { ducking().run { masters.isEmpty() && exempt == listOf(id) } }; until("none is lit") { !on(m) && !on(s) }
        ui.onNodeWithContentDescription(s).performClick(); until("a slave again") { ducking().run { masters.isEmpty() && exempt.isEmpty() } }; until("shown as one") { on(s) }
    }
    @Test fun aTabFollowsItsBrowserUntilItIsToldOtherwise() {
        open(here); connected(); val m = "Master: Concert recording"; val s = "Slave: Concert recording"; to(hasContentDescription(m)); until("as Firefox") { on(s) }
        ui.onNodeWithContentDescription(m).performClick(); until("only the tab") { tab(11).text("role") == "master" && ducking().on && ducking().masters.isEmpty() }
        Thread.sleep(1500); assertTrue("stays", on(m) && !on(s))
        ui.onNodeWithContentDescription(s).performClick(); until("as Firefox again") { tab(11).text("role") == "" }
        duck(true, bundle("Firefox")); until("and goes with it", 2500) { on(m) }
    }
    @Test fun howMuchDucking() {
        open(here); connected(); until("known") { there(hasText("12 dB")) }; ui.onNodeWithContentDescription("Less ducking").assertIsNotEnabled()
        ui.onNode(hasText("Ducking") and isToggleable()).performClick(); until("on") { ducking().on }
        ui.onNodeWithContentDescription("Less ducking").performClick(); until("a step") { ducking().db == 11.0 && there(hasText("11 dB")) }
        ui.onNodeWithContentDescription("More ducking").performTouchInput { down(center) }; until("goes on while it is held") { ducking().db >= 16 }; ui.onNodeWithContentDescription("More ducking").performTouchInput { up() }
        Thread.sleep(500); val end = ducking().db; Thread.sleep(500); assertEquals("and stops", end, ducking().db, 0.0); duck(false); until("switched off elsewhere", 2500) { !on("Ducking") && there(hasText("12 dB")) }
    }
    // A click label is how a screen reader names it, and the only thing that tells the two states apart.
    private fun fold(label: String) = ui.onNode(SemanticsMatcher("the click is '$label'") { it.config.getOrNull(SemanticsActions.OnClick)?.label == label })
    @Test fun appsFoldAway() {
        open(here); connected(); val tab = hasContentDescription("Concert recording volume"); to(tab)
        to(hasContentDescription("Firefox volume")); fold("Show only the volume of Firefox").performClick(); until("the tabs are gone") { !there(tab) }
        assertTrue(there(hasText("3 tabs"))); ui.onNodeWithContentDescription("Firefox volume").assertIsEnabled()
        to(hasContentDescription("Spotify volume")); assertTrue(there(hasContentDescription("Next track: Spotify")))
        fold("Show only the volume of Spotify").performClick(); until("one line is left") { !there(hasContentDescription("Next track: Spotify")) }; assertTrue(there(hasText("Night drive", substring = true)))
        // Kept, also with a new connection.
        scene.close(); open(here); connected(); assertTrue(!there(hasContentDescription("Next track: Spotify")))
        fold("Show all of Spotify").performClick(); until("back") { there(hasContentDescription("Next track: Spotify")) }
        to(hasContentDescription("Firefox volume")); fold("Show all of Firefox").performClick(); to(tab)
    }
    @Test fun aSwipeOnTheNameMovesTheVolumeAndDoesNotFold() {
        open(here); connected(); val was = gain("Spotify")
        fold("Show only the volume of Spotify").performTouchInput { down(center); repeat(8) { moveBy(androidx.compose.ui.geometry.Offset(width * 0.05f, 0f)) }; up() }
        until("louder") { gain("Spotify") > was + 0.05 }; assertTrue("not folded", there(hasContentDescription("Next track: Spotify")))
        val now = gain("Spotify"); fold("Show only the volume of Spotify").performTouchInput { down(center); repeat(8) { moveBy(androidx.compose.ui.geometry.Offset(0f, -20f)) }; up() }
        Thread.sleep(400); assertEquals(now, gain("Spotify"), 0.0001); assertTrue("not folded by scrolling", there(hasContentDescription("Next track: Spotify")))
    }
    @Test fun aTabIsNeverLouderThanItIs() {
        open(here); connected(); to(hasContentDescription("Concert recording volume"))
        ui.onNodeWithContentDescription("Concert recording volume").performTouchInput { down(Offset(width * 0.3f, centerY)); repeat(12) { moveBy(Offset(width * 0.05f, 0f)) }; up() }
        until("0 dB") { tab(11).number("volume") == 1.0 }
    }
    @Test fun headphonesOrLoudspeakers() {
        open(here); connected(); page("Sound"); until("its devices") { there(hasText("Studio interface 3/4")) }
        ui.onNode(hasText("2.0 / 2.1") and hasClickAction()).performClick()
        until("switched") { modeFrom(vsc.get("/api/output-profile")) == Mode.Loudspeakers && there(hasText("2.0 / 2.1") and isSelected()) }
    }
    @Test fun scenesAndSilentApps() {
        open(here); connected()
        ui.onNodeWithText("Calls").performClick(); until("the scene") { scenesFrom(vsc.get("/api/scenes")).now == "Calls" && on("Calls") }
        assertTrue(!there(hasText("Signal")))
        to(hasText("Show silent apps", substring = true)); ui.onNodeWithText("Show silent apps", substring = true).performClick(); to(hasText("Signal"))
    }
    @Test fun pairingByASharedLink() {
        open(share = "Pair with this: http://localhost:8798/?pair=$TOKEN thanks"); connected()
        assertEquals(listOf(Computer("localhost", 8798, TOKEN, "Studio-Mac", "mac")), computersFrom(kept.getString("all", "")!!))
    }
    @Test fun aWrongLinkSaysWhy() {
        open(share = "http://localhost:8798/?pair=${"f".repeat(32)}"); until("expired") { there(hasText("This link has expired. Use the one that VSC shows now.")) }
        assertEquals(0, computersFrom(kept.getString("all", "")!!).size)
    }
    @Test fun nobodyAnswers() {
        open(Computer("localhost", 8797, TOKEN, "Old-Mac")); until("says so", 9000) { there(hasText("Old-Mac does not answer", substring = true)) }
        ui.onNodeWithText("Mute").assertIsNotEnabled()
    }
    // Answers as VSC 1.0.0 does, until it is replaced by a new one: then everything goes to the stand-in engine.
    private fun oldVsc(replaced: () -> Boolean = { false }): java.net.ServerSocket {
        val server = java.net.ServerSocket(0, 20, java.net.InetAddress.getByName("127.0.0.1"))
        kotlin.concurrent.thread(isDaemon = true) { runCatching { while (true) { val s = server.accept(); kotlin.concurrent.thread(isDaemon = true) { runCatching { s.use {
            val input = s.getInputStream(); val head = StringBuilder(); while (!head.endsWith("\r\n\r\n")) { val b = input.read(); if (b < 0) return@use; head.append(b.toChar()) }
            if (replaced()) java.net.Socket("127.0.0.1", 8798).use { real ->
                real.getOutputStream().write(head.toString().replace("\r\n\r\n", "\r\nConnection: close\r\n\r\n").toByteArray())
                val back = kotlin.concurrent.thread(isDaemon = true) { runCatching { input.copyTo(real.getOutputStream()) } }
                real.getInputStream().copyTo(s.getOutputStream()); back.interrupt()
            } else {
                val (code, body) = if (head.startsWith("GET /api/settings ")) "200 OK" to """{"remote":true,"port":8777,"version":"1.0.0","urls":[]}""" else "404 Not Found" to ""
                s.getOutputStream().write("HTTP/1.1 $code\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray())
            }
        } } } } } }
        return server
    }
    @Test fun aVscThatIsTooOldSaysSoAndTheNewOneIsTaken() {
        var replaced = false
        oldVsc { replaced }.use { open(Computer("localhost", it.localPort, TOKEN, "Studio-Mac"))
            until("says so") { there(hasText("VSC 1.0.0 on Studio-Mac is too old", substring = true)) }
            Thread.sleep(2500); assertTrue("and keeps saying so", there(hasText("too old", substring = true))); ui.onNodeWithText("Mute").assertIsNotEnabled()
            replaced = true; until("connected to the new one", 9000) { there(hasText("Spotify")) }; assertTrue(!there(hasText("too old", substring = true)))
        }
    }
    @Test fun pairingWithAVscThatIsTooOldSaysWhy() {
        oldVsc().use { open(share = "http://localhost:${it.localPort}/?pair=$TOKEN"); until("says so") { there(hasText("VSC 1.0.0 on localhost is too old", substring = true)) } }
        assertEquals(0, computersFrom(kept.getString("all", "")!!).size)
    }
    @Test fun anOldConnectionDoesNotSpeakForTheNewOne() {
        val silent = java.net.ServerSocket(0, 5, java.net.InetAddress.getByName("127.0.0.1")); val held = java.util.concurrent.LinkedBlockingQueue<java.net.Socket>()
        kotlin.concurrent.thread(isDaemon = true) { runCatching { while (true) held += silent.accept() } }
        open(Computer("localhost", silent.localPort, "a".repeat(32))); val old = held.poll(5, java.util.concurrent.TimeUnit.SECONDS)!!
        InstrumentationRegistry.getInstrumentation().runOnMainSync { (context.applicationContext as VscApp).remote.use(here) }; connected()
        old.close(); silent.close()                                              // only now the old one fails
        Thread.sleep(700); assertTrue(there(hasText("Studio interface", substring = true))); ui.onNodeWithText("Mute").assertIsEnabled()
    }
    @Test fun notPairedAnyMore() {
        open(Computer("localhost", 8798, "e".repeat(32), "Studio-Mac")); until("says so") { there(hasText("Pair again")) }
        ui.onNodeWithText("Pair again").performClick(); until("the way to pair") { there(hasText("Add a computer")) }
    }
    @Test fun changingAndRemovingComputers() {
        val other = Computer("localhost", 8797, "a".repeat(32), "Living-Room"); open(here, other); connected()
        ui.onNodeWithContentDescription("Computers").performClick(); ui.onNodeWithContentDescription("Remove Living-Room").performClick()
        assertEquals("asks first", 2, computersFrom(kept.getString("all", "")!!).size)
        ui.onNodeWithContentDescription("Really remove Living-Room").performClick(); until("gone") { computersFrom(kept.getString("all", "")!!).size == 1 }
        ui.onNodeWithContentDescription("Back").performClick(); connected()
    }
    @Test fun theCorrectionCanBeSwitchedToHearIt() {
        open(here); connected(); val name = nameOf(vsc.get("/api/eq").text("preset")); page("Sound"); until("its name") { there(hasText(name)) }
        val line = ui.onNode(hasText(name) and isToggleable()); fun off() = vsc.get("/api/eq").flag("bypass")
        val was = off(); line.performClick(); until("the other way") { off() != was }; line.performClick(); until("back") { off() == was }
    }
    @Test fun aPresetOfYours() {
        open(here); connected(); page("Sound"); val name = presetsFrom(vsc.get("/api/presets")).first(); until("there are some") { there(hasText("Choose another one")) }
        ui.onNodeWithText("Your presets").performScrollTo().performClick(); ui.onNode(hasText(name) and hasClickAction()).performClick(); until("loaded") { nameOf(vsc.get("/api/eq").text("preset")) == name }
        ui.onNodeWithContentDescription("Back").performClick(); until("shown") { there(hasText("Listen with")) && there(hasText(name)) }
    }
    @Test fun backGoesTheWayItCame() {
        open(here); connected(); fun back() = scene.onActivity { it.onBackPressedDispatcher.onBackPressed() }
        page("More"); ui.onNodeWithText("Computers").performScrollTo().performClick(); until("computers") { there(hasText("Add another computer")) }
        back(); until("more") { there(hasText("Settings of VSC")) }; back(); connected()
    }
    // Each page of VSC: paired, without its own bar, its name above it, and a finger scrolls it.
    @Test fun thePagesOfVsc() {
        open(here); connected()
        for ((line, name) in listOf("Equalizer" to "Equalizer", "Routing" to "Routing", "Microphone" to "Microphone", "Scenes and ducking" to "Scenes and ducking", "Settings of VSC" to "Settings")) {
            page("More"); ui.onNodeWithText(line).performScrollTo().performClick(); var said = ""
            until("the page $name", 15000) {
                scene.onActivity { a -> web(a.window.decorView)?.evaluateJavascript("document.title + '|' + document.querySelectorAll('.note.bad, .bar').length + '|' + document.documentElement.hasAttribute('data-phone')") { said = it } }
                Thread.sleep(200); said == "\"$name · VSC|0|true\""
            }
            ui.onNodeWithText(name).assertExists(); ui.onNodeWithContentDescription("Back").performClick(); until("more") { there(hasText("Settings of VSC")) }
        }
    }
    private fun web(v: android.view.View): android.webkit.WebView? = v as? android.webkit.WebView ?: (v as? android.view.ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { web(g.getChildAt(it)) } }
}
