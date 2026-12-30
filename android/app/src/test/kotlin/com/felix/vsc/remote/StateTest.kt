package com.felix.vsc.remote

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StateTest {
    private fun o(s: String) = Json.parseToJsonElement(s) as JsonObject

    @Test fun `apps and tabs`() {
        val apps = appsFrom(o("""{"available":true,"apps":[{"id":4,"pid":1,"name":"Google Chrome","icon":"/api/app-mixer/icon?id=4","gain":0.5,"inUse":false,"transport":"none"},{"id":9,"name":"Music","gain":1,"inUse":true,"transport":"full"}]}"""))
        val tabs = tabsFrom(o("""{"browsers":[{"browser":"chrome","current":true,"tabs":[{"id":77,"title":"","url":"https://www.example.org/a","volume":0.4,"muted":true,"inUse":true,"meta":{"title":"Song","artist":"Somebody"}},{"id":78,"title":"Old","inUse":false}]},{"browser":"firefox","tabs":[{"id":77,"title":"Other"}]}]}"""))
        assertEquals(listOf("app:4", "app:9"), apps.map { it.key }); assertEquals(0.5f, apps[0].gain, 0f)
        assertEquals("example.org", tabs[0].title); assertEquals(Track("Song", "Somebody"), tabs[0].track); assertNull(tabs[1].track)
        assertEquals("tab:chrome:77", tabs[0].key)
        val rows = rowsOf(apps, tabs, false)
        assertEquals("a browser is there as long as one of its tabs plays", listOf("Google Chrome", "Music"), rows.map { it.app.name })
        assertEquals(listOf(77L), rows[0].tabs.map { it.id }); assertEquals(2, rowsOf(apps, tabs, true)[0].tabs.size)
    }
    @Test fun `levels, also unknown ones`() = assertEquals(mapOf("app:9" to 0.25f, "tab:chrome:77" to 0f), levelsFrom(o("""{"levels":{"9":0.25,"chrome:77":null}}""")))
    @Test fun `the rest`() {
        assertEquals(Monitor(mono = false, dim = true, mute = false), monitorFrom(o("""{"mono":false,"dim":true,"mute":false}""")))
        assertEquals(Scenes(listOf("Night", "Work"), "Work"), scenesFrom(o("""{"scenes":["Night","Work"],"active":"Work"}""")))
        assertEquals(Mode.Loudspeakers, modeFrom(o("""{"listening":{"now":"loudspeakers"}}""")))
        assertEquals("Interface", outputFrom(o("""{"current":"b","devices":[{"uid":"a","name":"Mac"},{"uid":"b","name":"Interface"}]}""")))
        assertEquals(0.5f, masterLevelFrom(o("""{"outputs":[0.1,0.5]}""")), 0f)
    }
    @Test fun `masters, slaves and the rest`() {
        val d = duckingFrom(o("""{"ducking":{"enabled":false,"db":12.4,"attackMs":80,"releaseMs":400,"triggers":["a"],"exempt":["b"]}}"""))!!
        fun app(bundle: String) = App(1, "X", "", 1f, true, "", bundle)
        assertEquals(listOf(Rank.Master, Rank.None, Rank.Slave, null), listOf("a", "b", "c", "").map { d.rankOf(app(it)) })
        val named = d.with(app("b"), Rank.Master); assertEquals("a master switches it on", Ducking(true, 12.4, listOf("a", "b"), emptyList(), d.all), named)
        assertEquals("a slave does not", Ducking(false, 12.4, emptyList(), listOf("b"), d.all), d.with(app("a"), Rank.Slave)); assertEquals(listOf("b", "a"), d.with(app("a"), Rank.None).exempt)
        assertEquals("what is not shown stays as it is", o("""{"enabled":true,"db":12.4,"attackMs":80,"releaseMs":400,"triggers":["a","b"],"exempt":[]}""").toString(), named.toJson().toString())
        assertEquals(listOf(13.0, 11.0, 60.0, 3.0), listOf(1, -1, 90, -90).map { d.by(it).db }); assertNull(duckingFrom(o("{}")))
        val tabs = tabsFrom(o("""{"browsers":[{"browser":"firefox","current":true,"roles":true,"tabs":[{"id":1,"role":"none"},{"id":2}]},{"browser":"chrome","tabs":[{"id":1}]}]}"""))
        assertEquals(listOf(Rank.None, null, null), tabs.map { it.rank }); assertEquals("an old plugin cannot", listOf(true, true, false), tabs.map { it.ranks })
    }
    @Test fun `what is missing does no harm`() {
        val none = o("{}"); assertEquals(0, appsFrom(none).size + tabsFrom(none).size + tracksFrom(none).size + levelsFrom(none).size)
        assertEquals(Monitor(), monitorFrom(none)); assertEquals(Scenes(), scenesFrom(none)); assertNull(modeFrom(none)); assertEquals("", outputFrom(none)); assertEquals(0f, masterLevelFrom(none), 0f)
        assertEquals(1, appsFrom(o("""{"apps":[{"id":"x","name":5,"gain":"loud"},7,null]}""")).size)
    }
}

class OwnTest {
    private var now = 0L
    private val own = Own { now }

    @Test fun `a fader does not jump back under the finger`() {
        own.hold("app:1"); own.put("app:1", 0.3f); now = 5000
        assertEquals(0.3f, own.value("app:1", 0.9f), 0f)
        own.put("app:1", 0.31f); own.release("app:1"); now += 200
        assertEquals("not reported yet", 0.31f, own.value("app:1", 0.9f), 0f)
        assertEquals("reported", 0.312f, own.value("app:1", 0.312f), 0f)
        assertEquals("moved elsewhere", 0.7f, own.value("app:1", 0.7f), 0f)
    }
    @Test fun `after a while VSC is right`() { own.put("app:1", 0.3f); now = 1100; assertEquals(0.9f, own.value("app:1", 0.9f), 0f) }
    @Test fun `tabs take longer`() { own.put("tab:chrome:1", 0.3f); now = 1100; assertEquals(0.3f, own.value("tab:chrome:1", 0.9f), 0f) }
    @Test fun aThumbThatScrollsIsNotSideways() {
        for ((x, y) in listOf(0f to -20f, 9f to -18f, -14f to 14f, 15f to 13f)) assertEquals("$x, $y", false, isSideways(x, y))
        for ((x, y) in listOf(20f to 0f, -20f to 5f, 18f to -12f)) assertEquals("$x, $y", true, isSideways(x, y))
    }
    @Test fun whatIsBehindANameStaysOut() {
        assertEquals("HD 650", nameOf("HD 650 · measured (3 positions) · changed")); assertEquals("Desk", nameOf("Desk · measured (1 position)")); assertEquals("Genelec 8030A · Spinorama", nameOf("Genelec 8030A · Spinorama"))
    }
    @Test fun theLoudspeakersAsPeopleWriteThem() {
        assertEquals("7.1", Upmix(true, "7", true).speakers); assertEquals("5.0.2", Upmix(true, "5+2", false).speakers); assertEquals("5.1.2", Upmix(true, "5+2", true).speakers)
    }
    @Test fun theWayBack() {
        val w = Way(); w.go(Page.More); w.go(Page.Eq); w.back(); assertEquals(Page.More, w.now); w.go(Page.Sound); w.back(); assertEquals(Page.Mixer, w.now); w.back(); assertEquals(Page.Mixer, w.now)
    }
}
