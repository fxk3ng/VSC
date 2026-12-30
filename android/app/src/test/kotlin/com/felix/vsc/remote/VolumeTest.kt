package com.felix.vsc.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VolumeTest {
    @Test fun `the way is that of VSC`() {
        assertEquals(0.75f, toPlace(1f), 1e-6f)
        assertEquals(1f, toPlace(MOST), 1e-6f)
        assertEquals(0f, toPlace(0f), 0f)
        assertEquals(0.75f * (1 - 35f / 70), toPlace(dbToGain(-35f)), 1e-5f)          // evenly in dB below 0
        assertEquals(1f, toGain(0.75f), 1e-6f)
        assertEquals(1.9953f, toGain(1f), 1e-3f)
        assertEquals(0f, toGain(0f), 0f)
    }
    @Test fun `there and back is the same`() { for (i in 2..1000) assertEquals(i / 1000f, toPlace(toGain(i / 1000f)), 0.003f) }
    @Test fun `louder is always further`() { (0..1000).map { toGain(it / 1000f) }.zipWithNext { a, b -> assertTrue(b >= a) } }
    @Test fun `0 dB is easy to find`() { assertEquals(UNITY, snapped(0.742f), 0f); assertEquals(UNITY, snapped(0.76f), 0f); assertEquals(0.72f, snapped(0.72f), 0f) }
    @Test fun `numbers with a real minus`() {
        assertEquals("0.0", dbText(1f)); assertEquals("0.0", dbText(0.9999f)); assertEquals("−6.0", dbText(0.5012f)); assertEquals("6.0", dbText(MOST)); assertEquals("−∞", dbText(0f))
    }
    @Test fun `volume keys go in whole steps and end at 0 dB`() {
        assertEquals("−1.0", dbText(stepped(1f, false))); assertEquals("−7.0", dbText(stepped(dbToGain(-8.3f), true)))
        assertEquals("0.0", dbText(stepped(dbToGain(-0.4f), true)))
        assertEquals(1f, stepped(1f, true), 0f)
        assertEquals("what is louder is not turned down by louder", dbToGain(3f), stepped(dbToGain(3f), true), 0f)
        var g = 1f; repeat(80) { g = stepped(g, false) }; assertEquals(0f, g, 0f)
        var steps = 0; while (g < 1f && steps < 100) { val next = stepped(g, true); assertTrue(next > g); g = next; steps++ }
        assertEquals(1f, g, 1e-6f); assertTrue("$steps", steps < 50)
    }
}
