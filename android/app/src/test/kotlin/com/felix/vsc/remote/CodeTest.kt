package com.felix.vsc.remote

import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File

class CodeTest {
    private val link = "http://192.0.2.10:8777/?pair=0123456789abcdefABCDEF0123456789"

    // As a camera sees it: grey, with padding at the end of each row.
    private fun picture(dark: Int, light: Int, row: Int = 704, w: Int = 640, h: Int = 480) = ByteArray(row * h) { light.toByte() }.also { p ->
        val m = QRCodeWriter().encode(link, BarcodeFormat.QR_CODE, 300, 300, mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 4))
        for (y in 0 until 300) for (x in 0 until 300) if (m[x, y]) p[(y + 90) * row + x + 170] = dark.toByte()
        check(w <= row)
    }
    @Test fun `a code in a picture`() { assertEquals(link, codeIn(picture(30, 200), 704, 640, 480)); assertEquals("light on dark", link, codeIn(picture(220, 25), 704, 640, 480)) }
    // The same file is what VSC has to draw, see webui/e2e/setup.spec.ts.
    @Test fun `the code that VSC shows`() {
        val rows = File("../../webui/e2e/pairing-code.txt").readLines(); val text = rows.first(); val code = rows.drop(1).filter { it.isNotEmpty() }
        val size = (code.size + 8) * 6; val light = ByteArray(size * size) { i -> val x = i % size / 6 - 4; val y = i / size / 6 - 4; (if (code.getOrNull(y)?.getOrNull(x) == '1') 20 else 235).toByte() }
        assertEquals(text, codeIn(light, size, size, size)); assertEquals("192.0.2.10", computerIn(text)?.host)
    }
    @Test fun `no code`() = assertNull(codeIn(ByteArray(704 * 480) { (it * 31 % 251).toByte() }, 704, 640, 480))
}
