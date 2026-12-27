// Measures how loud this page plays, when VSC needs to know. That is rare: as long as one
// tab plays, VSC takes the level of the whole browser. Only when several play, and
// somebody looks at the meters, does a page measure. The same file for both browsers.
//
// The media element is only listened to (captureStream) and keeps playing on its own way.
// Two things about Firefox, both measured with version 162:
//   - Starting a capture while an element plays costs a dropout of about 0.1 s. Within
//     15 ms after "play" it costs none, so that is the only moment it is done.
//   - mozCaptureStream, all there was before version 149, silences the element. Never use it.
;(() => {
  const runtime = (globalThis.browser ?? chrome).runtime
  // After an update of the extension the old script is still here, but cut off.
  const alive = () => { try { return !!runtime.id } catch { return false } }
  try { if (globalThis.__vscMeter?.()) return } catch {}
  globalThis.__vscMeter = alive

  const ANY_TIME = !navigator.userAgent.includes('Firefox/')
  const EVERY_MS = 50, SIZE = 8192
  const held = new Map()        // element -> { stream, track, source, sides, heard }
  const buf = new Float32Array(SIZE)
  let mode = 0                  // 0: off. 1: capture what starts to play. 2: and measure it
  let ctx = null, timer = 0, port = null, last = 0, quiet = 0, energy = 0, since = 0
  let found = [], foundAt = -1e9

  const plays = (el) => !el.paused && !el.muted && el.volume > 0
  const dropVideo = (s) => { for (const t of s.getVideoTracks()) { t.stop(); s.removeTrack(t) } }

  // All media, also in open shadow roots. Their "play" does not reach the document.
  function find () {
    if (performance.now() - foundAt < 1000) return found
    const out = []
    ;(function walk (root) {
      out.push(...root.querySelectorAll('video,audio'))
      for (const el of root.querySelectorAll('*'))
        if (el.shadowRoot) { el.shadowRoot.addEventListener('play', onPlay, true); walk(el.shadowRoot) }
    })(document)
    foundAt = performance.now()
    return (found = out)
  }

  function take (el) {
    if (held.has(el) || typeof el.captureStream !== 'function') return
    let stream
    try { stream = el.captureStream() } catch { return }        // protected, or from another site
    dropVideo(stream)
    stream.addEventListener('addtrack', () => dropVideo(stream))
    held.set(el, { stream, heard: false })
  }

  function onPlay (e) {
    if (!mode || !(e.target instanceof HTMLMediaElement)) return
    take(e.target)
    if (mode === 2) start(2)
  }

  // Connects the track that plays now; a player may swap it.
  function wire (h) {
    const track = h.stream.getAudioTracks()[0]
    if (track === h.track) return
    h.source?.disconnect()
    h.track = track
    if (!track) return
    h.source = ctx.createMediaStreamSource(new MediaStream([track]))
    const stereo = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit' }), split = ctx.createChannelSplitter(2)
    h.source.connect(stereo).connect(split)
    h.sides = [0, 1].map((i) => { const a = new AnalyserNode(ctx, { fftSize: SIZE }); split.connect(a, i); return a })
  }

  function sample () {
    const now = performance.now(), dt = Math.min(0.17, (now - last) / 1000)
    last = now
    const n = Math.min(SIZE, Math.max(1, Math.round(dt * ctx.sampleRate)))
    let level = 0, square = 0, busy = false, complete = true
    for (const el of find()) if (plays(el) && !held.has(el)) { if (ANY_TIME) take(el); if (!held.has(el)) complete = false }
    for (const [el, h] of held) {
      wire(h)
      if (!plays(el) || !h.sides) continue
      busy = true
      let top = 0, sum = 0
      for (const side of h.sides) {
        side.getFloatTimeDomainData(buf)
        for (let i = SIZE - n; i < SIZE; i++) { const v = buf[i]; sum += v * v; if (v > top) top = v; else if (-v > top) top = -v }
      }
      if (top > 0) h.heard = true
      else if (!h.heard) complete = false                       // Firefox hands out silence for other sites
      level = Math.max(level, top * el.volume)
      square += sum / (2 * n) * el.volume * el.volume
    }
    // Averaged over 2 s, as VSC does it (TabLevels.h). What played before is taken as the
    // average of what was heard so far, what just started rises from nothing, as it does there.
    since += dt
    energy += (square - energy) * Math.max(1 - Math.exp(-dt / 2), since < 2 ? dt / since : 0)
    quiet = busy ? 0 : quiet + dt
    if (quiet > 3) return stop()
    try { port.postMessage(complete ? [level, energy] : null) } catch { set(0) }
  }

  function start (age = 0) {
    if (timer || !held.size) return
    try {
      port = runtime.connect({ name: 'vsc-meter' })
      port.onDisconnect.addListener(() => { port = null; set(0) })
      ctx = new AudioContext({ sinkId: { type: 'none' } })      // only measures, needs no output
      ctx.resume().catch(() => {})
    } catch { return set(0) }
    last = performance.now(); quiet = 0; energy = 0; since = age
    timer = setInterval(sample, EVERY_MS)
  }

  function stop () {
    clearInterval(timer); timer = 0
    const p = port, c = ctx
    port = ctx = null
    p?.disconnect()
    c?.close().catch(() => {})
    for (const h of held.values()) h.track = h.source = h.sides = undefined
  }

  function set (m) {
    if (m === mode) return
    mode = m
    if (m < 2) stop()
    if (m === 0) { for (const h of held.values()) for (const t of h.stream.getTracks()) t.stop(); held.clear(); return }
    foundAt = -1e9
    if (m === 1) return void requestIdleCallback(find)          // only for the shadow roots
    if (ANY_TIME) for (const el of find()) if (plays(el)) take(el)
    start()
  }

  document.addEventListener('play', onPlay, true)
  runtime.onMessage.addListener((m) => { if (typeof m?.vscMeter === 'number') set(m.vscMeter) })
  runtime.sendMessage({ vscMeter: 'hello' }).then((m) => { if (typeof m === 'number') set(m) }, () => {})
})()
