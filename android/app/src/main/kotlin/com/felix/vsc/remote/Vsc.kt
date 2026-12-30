package com.felix.vsc.remote

import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

class NotPaired : IOException("This phone is not paired any more.")
class TooOld(val version: String) : IOException("VSC $version is too old for this app.")
class Refused(message: String) : IOException(message)          // VSC says why

// VSC on one computer. Every call waits for the answer, so not on the main thread.
class Vsc(private val computer: Computer) {
    fun get(path: String): JsonObject = read(open(path))

    // The first question to a computer. Before 1.3 VSC did not say what has changed, and without that this app cannot follow it.
    fun hello(): JsonObject {
        val settings = get("/api/settings")
        val h = open("/api/changes")
        if (h.responseCode == 404) { h.errorStream?.use { it.readBytes() }; throw TooOld(settings.text("version")) }
        read(h)
        return settings
    }
    fun post(path: String, body: JsonObject): JsonObject = read(open(path).apply {
        requestMethod = "POST"; doOutput = true
        setRequestProperty("Content-Type", "application/json")
        outputStream.use { it.write(body.toString().toByteArray()) }
    })
    fun bytes(path: String): ByteArray? = open(path).let { h -> if (h.responseCode == 200) h.inputStream.use { it.readBytes() } else { h.errorStream?.use { it.readBytes() }; null } }

    private fun open(path: String) = (URL(computer.base + path).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
        connectTimeout = 2500; readTimeout = 6000; useCaches = false; instanceFollowRedirects = false
        setRequestProperty("Cookie", "vsc_pair=${computer.token}")
    }

    private fun read(h: HttpURLConnection): JsonObject {
        val code = h.responseCode
        val text = (if (code < 400) h.inputStream else h.errorStream)?.use { it.readBytes().decodeToString() } ?: ""
        if (code == 401) throw NotPaired()
        val answer = runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull()
        answer?.text("error")?.takeIf { it.isNotEmpty() }?.let { throw Refused(it) }
        if (code !in 200..299 || answer == null) throw IOException("VSC answered $code")
        return answer
    }
}
