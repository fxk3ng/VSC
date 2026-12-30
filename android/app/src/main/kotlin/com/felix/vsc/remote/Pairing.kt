package com.felix.vsc.remote

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

// A computer with VSC on it. host: where it was last. The address can change, the token stays until
// all devices are unpaired there.
data class Computer(val host: String, val port: Int, val token: String, val name: String = "", val platform: String = "") {
    val title get() = name.ifEmpty { host }
    // A computer answers to its name in the local network, too. Good when it has got another address.
    val hosts get() = listOfNotNull(host, local(name).takeIf { it.isNotEmpty() && it != host })
    val base get() = "http://$host:$port"
    override fun toString() = "Computer($host:$port)"           // the token is for nobody's log
}

private fun local(name: String) = name.lowercase().removeSuffix(".local").takeIf { Regex("[a-z0-9-]+").matches(it) }?.let { "$it.local" } ?: ""

// The link that VSC shows, http://192.0.2.10:8777/?pair=…, also in the middle of a message.
private val LINK = Regex("""http://([A-Za-z0-9.-]+):(\d{2,5})/?\?pair=([0-9A-Za-z]{32})(?![0-9A-Za-z])""")
fun computerIn(text: String): Computer? {
    val (host, port, token) = LINK.find(text)?.destructured ?: return null
    return port.toInt().takeIf { it in 1..65535 }?.let { Computer(host.lowercase(), it, token, name = if (host.endsWith(".local", true)) host.lowercase().removeSuffix(".local") else "") }
}

// How they are kept. The first one is in use.
fun List<Computer>.toText() = JsonArray(map { c -> buildJsonObject { put("host", c.host); put("port", c.port); put("token", c.token); put("name", c.name); put("platform", c.platform) } }).toString()
fun computersFrom(text: String): List<Computer> = runCatching {
    Json.parseToJsonElement(text).jsonArray.map { it.jsonObject }.mapNotNull { o ->
        val host = o.text("host"); val token = o.text("token"); val port = o.number("port").toInt()
        if (host.isEmpty() || token.length != 32 || port !in 1..65535) null else Computer(host, port, token, o.text("name"), o.text("platform"))
    }
}.getOrDefault(emptyList())

// Paired again, or found at another address: the same computer, not one more.
fun List<Computer>.with(c: Computer) = listOf(c) + filter { it.token != c.token && !(it.host == c.host && it.port == c.port) }
