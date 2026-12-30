package com.felix.vsc.remote

import java.net.Inet4Address
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

private const val TOKEN = "0123456789abcdefABCDEF0123456789"

// The neighbours here are 127.0.0.1 to 254, of which one answers.
class SearchTest {
    private val asked = CopyOnWriteArrayList<String>(); private var server: ServerSocket? = null
    private val phone = InetAddress.getByName("127.0.0.77") as Inet4Address

    private fun serve(answer: (String) -> Pair<Int, String>): Computer {
        val s = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1")).also { server = it }
        thread(isDaemon = true) { runCatching { while (true) s.accept().use { c ->
            val lines = c.getInputStream().bufferedReader().run { generateSequence { readLine() }.takeWhile { it.isNotEmpty() }.joinToString("\n") }
            if (lines.isNotEmpty()) { asked += lines; val (code, text) = answer(lines); c.getOutputStream().write("HTTP/1.1 $code X\r\nContent-Length: ${text.length}\r\nConnection: close\r\n\r\n$text".toByteArray()) }
        } } }
        return Computer("192.0.2.10", s.localPort, TOKEN, "Studio-Mac")
    }
    @After fun stop() { server?.close() }

    @Test fun `it is found at its new address`() = runBlocking {
        val c = serve { if ("vsc_pair=$TOKEN" in it) 200 to """{"version":"1.5.0"}""" else 401 to "This device is not paired. On the Mac, open VSC" }
        assertEquals(c.copy(host = "127.0.0.1"), search(c, phone))
    }
    @Test fun `nobody else gets to see the pairing`() = runBlocking {
        for (other in listOf(200 to """{"version":"1.5.0"}""", 401 to "Password?", 302 to "")) { val c = serve { other }; assertNull(search(c, phone)); stop() }
        assertTrue(asked.isNotEmpty()); assertTrue(asked.none { TOKEN in it })
    }
    @Test fun `another VSC that does not know this phone`() = runBlocking { assertNull(search(serve { 401 to "This device is not paired. On the Mac" }, phone)) }
    @Test fun `what VSC refuses is said in its words`() {
        fun vsc(code: Int, text: String) = Vsc(serve { code to text }.copy(host = "127.0.0.1"))
        assertEquals("No such output", assertThrows(Refused::class.java) { vsc(409, """{"error":"No such output"}""").get("/api/x") }.message); stop()
        assertThrows(NotPaired::class.java) { vsc(401, "This device is not paired.").get("/api/x") }; stop()
        assertThrows(java.io.IOException::class.java) { vsc(200, "<html>").get("/api/x") }
    }
}
