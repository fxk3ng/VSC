package com.felix.vsc.remote

import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

// The computer has got another address: look at all neighbours of this phone for VSC. Only when the
// user asks for it, and only those get the token that answer like VSC does to somebody it does not know.
suspend fun search(computer: Computer, own: Inet4Address): Computer? = withContext(Dispatchers.IO) {
    val net = own.hostAddress!!.substringBeforeLast('.'); val some = Semaphore(48)
    val open = coroutineScope { (1..254).map { n -> async { some.withPermit { "$net.$n".takeIf { answers(it, computer.port) } } } }.awaitAll() }.filterNotNull()
    open.map { computer.copy(host = it) }.firstOrNull { c -> isVsc(c) && runCatching { Vsc(c).get("/api/settings") }.isSuccess }
}

private fun answers(host: String, port: Int) = runCatching { Socket().use { it.connect(InetSocketAddress(host, port), 500) } }.isSuccess

private fun isVsc(c: Computer) = runCatching {
    val h = URL("${c.base}/api/settings").openConnection(Proxy.NO_PROXY) as HttpURLConnection
    h.connectTimeout = 800; h.readTimeout = 1500; h.instanceFollowRedirects = false
    h.responseCode == 401 && h.errorStream.use { it.readBytes() }.decodeToString().startsWith("This device is not paired.")
}.getOrDefault(false)
