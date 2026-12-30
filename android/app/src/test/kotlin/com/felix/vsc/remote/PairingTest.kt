package com.felix.vsc.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

private const val T1 = "0123456789abcdefABCDEF0123456789"
private const val T2 = "ffffffffffffffffffffffffffffffff"

class PairingTest {
    @Test fun `the link of VSC, also within a message`() {
        val c = Computer("192.0.2.10", 8777, T1)
        assertEquals(c, computerIn("http://192.0.2.10:8777/?pair=$T1"))
        assertEquals(c, computerIn("Here it is: http://192.0.2.10:8777/?pair=$T1\nSee you"))
        assertEquals(Computer("studio-mac.local", 8778, T1, "studio-mac"), computerIn("http://Studio-Mac.local:8778/?pair=$T1"))
    }
    @Test fun `nothing else is a link`() {
        for (s in listOf("", "http://192.0.2.10:8777/", "http://192.0.2.10:8777/?pair=short", "http://192.0.2.10:8777/?pair=${T1}00", "https://192.0.2.10:8777/?pair=$T1", "http://192.0.2.10:99999/?pair=$T1", "http://a@b:8777/?pair=$T1", "http://192.0.2.10/?pair=$T1"))
            assertNull(s, computerIn(s))
    }
    @Test fun `kept and read again`() {
        val all = listOf(Computer("192.0.2.10", 8777, T1, "Studio \"A\"", "mac"), Computer("192.0.2.11", 8778, T2))
        assertEquals(all, computersFrom(all.toText()))
        assertEquals(emptyList<Computer>(), computersFrom("")); assertEquals(emptyList<Computer>(), computersFrom("[{\"host\":\"x\"}]")); assertEquals(emptyList<Computer>(), computersFrom("{}"))
    }
    @Test fun `the same computer is there once`() {
        val a = Computer("192.0.2.10", 8777, T1, "A"); val b = Computer("192.0.2.11", 8777, T2, "B")
        assertEquals(listOf(a.copy(host = "192.0.2.20"), b), listOf(b, a).with(a.copy(host = "192.0.2.20")))
        assertEquals("paired anew", listOf(a.copy(token = "e".repeat(32)), b), listOf(a, b).with(a.copy(token = "e".repeat(32))))
    }
    @Test fun `the token is not in logs`() = assertFalse(T1 in "${Computer("192.0.2.10", 8777, T1)}")
    @Test fun `also by its name`() {
        assertEquals(listOf("192.0.2.10", "studio-mac.local"), Computer("192.0.2.10", 8777, T1, "Studio-Mac").hosts)
        assertEquals(listOf("192.0.2.10"), Computer("192.0.2.10", 8777, T1, "My Mac").hosts)
        assertEquals(listOf("studio-mac.local"), Computer("studio-mac.local", 8777, T1, "studio-mac").hosts)
    }
}
