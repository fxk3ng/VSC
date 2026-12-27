// Keeps the MV3 service worker alive.
//
// Chrome terminates an idle service worker after ~30s, which would kill the
// background sync loop and leave the VSC mixer with a frozen tab list. An open
// runtime Port plus periodic traffic resets that idle timer, so as long as any
// page is open the worker stays up. If it does get torn down anyway, the next
// connect() wakes it and its top-level code restarts the loop.

let port = null

function connect () {
  try {
    port = chrome.runtime.connect({ name: 'vsc-keepalive' })
    // Reconnect if the worker was recycled, so we don't silently stop pinging.
    port.onDisconnect.addListener(() => { port = null; setTimeout(connect, 1000) })
  } catch {
    port = null
    setTimeout(connect, 5000)
  }
}

connect()
setInterval(() => { if (port) { try { port.postMessage('ping') } catch { port = null } } else connect() }, 20000)
