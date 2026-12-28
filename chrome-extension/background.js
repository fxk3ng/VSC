// VSC Tab Control - the Chrome half of per-tab audio control.
//
// Chrome CAN be driven from outside via AppleScript, and VSC uses that for plain
// play/pause. This extension exists because that route needs the user to switch
// on "Allow JavaScript from Apple Events", which lets ANY app that can send Apple
// events run JavaScript in their tabs. The extension is both more precise (real
// per-tab volume, not just play/pause) and narrower in what it exposes.
//
// Per-tab volume is impossible from VSC's side regardless: browsers mix every tab
// into ONE output stream before the OS sees it, so a CoreAudio process tap cannot
// separate them. It has to be applied to the media elements in the page.
//
// Mirrors firefox-extension/background.js. The logic is deliberately identical;
// the differences are forced by MV3 (service worker, and no string-code
// injection - executeScript takes a function plus args instead).
//
// Ordering matters: the tab list is built from cheap, always-available data and
// POSTed FIRST, and only then do we spend time probing pages. Scanning must
// never be able to delay or prevent the mixer being updated.

const ENDPOINT = 'http://127.0.0.1:8777/api/browser/sync'

// Several Chromium browsers can run at once, and tab ids are only unique in one.
const BROWSER = (() => {
  const names = ((globalThis.navigator && navigator.userAgentData && navigator.userAgentData.brands) || []).map((b) => b.brand)
  for (const [brand, name] of [['Brave', 'brave'], ['Microsoft Edge', 'edge'], ['Opera', 'opera'], ['Vivaldi', 'vivaldi'], ['Google Chrome', 'chrome'], ['Chromium', 'chromium']])
    if (names.includes(brand)) return name
  return 'chrome'
})()
// How long before a tab we found no media in is worth re-checking.
const REPROBE_MS = 30000
// How stale a "still playing?" answer may get for a tab we cannot hear.
const PLAYING_TTL_MS = 1500

const seen = new Map()   // tabId -> { title, url }        — tabs known to have media
const probed = new Map() // tabId -> { url, at }           — last probe, incl. negatives
const media = new Map()  // tabId -> { count, playing, at }— last probe result
const badTabs = new Map() // tabId -> when injection last failed/timed out
const metas = new Map()   // tabId -> Media Session metadata, when the page publishes it
const icons = new Map()   // tabId -> icon found in the page, when the browser has none
const ducked = new Map()  // tabId -> factor while VSC turns this tab down for another one
const retry = new Set()   // tabs that did not take their last volume
const volumes = new Map()// tabId -> 0..1, re-applied because navigation resets it

// Nothing awaited in the loop may hang forever. Injection into an unresponsive
// page can never settle, which would leave `busy` set and freeze the extension
// permanently — fatal in Firefox, whose background page never restarts (Chrome's
// service worker gets recycled, which is why it silently recovered).
const EXEC_TIMEOUT_MS = 1200
const FETCH_TIMEOUT_MS = 5000
const QUERY_TIMEOUT_MS = 2000
const SCAN_MS = 1000            // discovery cadence, independent of the heartbeat
const VOLUME_REAPPLY_MS = 3000
// A tab that will not answer injection is parked this long. Retrying such
// tabs every pass is what made scanning overrun the heartbeat.
const BAD_BACKOFF_MS = 300000

function withTimeout (p, ms, fallback = null) {
  let t
  return Promise.race([
    Promise.resolve(p).then((v) => { clearTimeout(t); return v },
                            () => { clearTimeout(t); return fallback }),
    new Promise((res) => { t = setTimeout(() => res(fallback), ms) }),
  ])
}

let busy = false         // guards the heartbeat
let scanning = false     // guards discovery, independently
let lastTabs = []        // last tab snapshot, for the scanner
let watched = false      // somebody looks at the tabs in VSC
let wait = 100           // ms until the next sync, as VSC wants it
// The tab list is only sent when it changed. `rev` names it, also after a restart of this script.
const START = Date.now().toString(36)
let revs = 0, sent = null, brief = false
let lastReachWarn = 0
let scanCursor = 0       // round-robin, so no tab is starved

// --- injected functions (MV3 forbids injecting code strings) -----------------

function fnToggle () {
  var S = window.__vsc || (window.__vsc = { els: null, elsAt: 0 });
  function vscMedia() {
    var now = Date.now();
    // Cached: the deep walk touches every node. Media do not come and go that fast.
    if (S.els && now - S.elsAt < 1000) return S.els;
    var out = [];
    (function walk(root) {
      try {
        var m = root.querySelectorAll('video,audio');
        for (var i = 0; i < m.length; i++) out.push(m[i]);
        // Pierce open shadow roots: modern embedded players (NYTimes, ARD
        // Mediathek and friends) put their <video> inside one, where a plain
        // document.querySelectorAll cannot see it. Closed roots stay invisible
        // and nothing can be done about those.
        var all = root.querySelectorAll('*');
        for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) walk(all[j].shadowRoot);
      } catch (e) {}
    })(document);
    S.els = out; S.elsAt = now;
    return out;
  }

  var m = vscMedia(), playing = [];
  for (var i = 0; i < m.length; i++) if (!m[i].paused) playing.push(m[i]);

  if (playing.length) {
    // Pausing the raw element is not enough: players like the NYTimes one have
    // their own state machine and immediately resume it, which is why pausing
    // produced a brief dropout and nothing else. Hold it down briefly so their
    // auto-resume loses, then let go so the site's own controls still work.
    for (var j = 0; j < playing.length; j++) {
      var el = playing[j];
      el.__vscHold = Date.now();
      if (!el.__vscOn) {
        el.__vscOn = (function (e) {
          return function () { if (e.__vscHold && Date.now() - e.__vscHold < 1500) e.pause() }
        })(el);
        el.addEventListener('play', el.__vscOn);
      }
      try { el.pause() } catch (err) {}
    }
    return { action: 'pause', n: playing.length };
  }

  // Resuming: drop any hold first, or we would immediately undo ourselves.
  for (var k = 0; k < m.length; k++) m[k].__vscHold = 0;
  // Prefer an element that actually has content loaded over a stray empty one.
  var target = null;
  for (var t = 0; t < m.length; t++) {
    if (m[t].readyState > 0 || m[t].currentTime > 0) { target = m[t]; break }
  }
  if (!target) target = m[0];
  if (!target) return { action: 'none', n: 0 };
  try {
    var p = target.play();
    // play() is refused unless it can be tied to a user gesture, and an injected
    // script is not one. Record it so the extension can say so rather than
    // appearing to do nothing.
    if (p && p.catch) p.catch(function (err) { window.__vsc.playErr = (err && err.name) || 'refused' });
  } catch (err) { window.__vsc.playErr = (err && err.name) || 'refused' }
  return { action: 'play', n: 1 };
}

function fnVolume (v, g) {
  var S = window.__vsc || (window.__vsc = { els: null, elsAt: 0 });
  function vscMedia() {
    var now = Date.now();
    // Cached: the deep walk touches every node. Media do not come and go that fast.
    if (S.els && now - S.elsAt < 1000) return S.els;
    var out = [];
    (function walk(root) {
      try {
        var m = root.querySelectorAll('video,audio');
        for (var i = 0; i < m.length; i++) out.push(m[i]);
        // Pierce open shadow roots: modern embedded players (NYTimes, ARD
        // Mediathek and friends) put their <video> inside one, where a plain
        // document.querySelectorAll cannot see it. Closed roots stay invisible
        // and nothing can be done about those.
        var all = root.querySelectorAll('*');
        for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) walk(all[j].shadowRoot);
      } catch (e) {}
    })(document);
    S.els = out; S.elsAt = now;
    return out;
  }

  var m = vscMedia();
  // g is the ducking factor. While it is below 1, remember the volume it is applied
  // to. If the page changes the volume meanwhile, that is the new one to go back to.
  // v is the volume set in VSC, null if none was: then the page's own counts.
  for (var i = 0; i < m.length; i++) {
    var el = m[i];
    var own = el.__vscBase !== undefined && Math.abs(el.volume - el.__vscSet) < 0.005 ? el.__vscBase : el.volume;
    var base = v === null ? own : v;
    el.volume = base * g;
    if (g < 1) { el.__vscBase = base; el.__vscSet = el.volume } else { el.__vscBase = el.__vscSet = undefined }
  }
  return m.length
}

// Never allowed to throw. executeScript rejects for tabs we cannot touch, and
// can throw SYNCHRONOUSLY for others (discarded tabs) - which would escape the
// caller and kill that whole sync before it ever POSTed.
function exec (tabId, func, args = []) {
  try {
    const p = chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func, args })
    if (!p || typeof p.catch !== 'function') return Promise.resolve(null)
    return withTimeout(p.catch(() => null), EXEC_TIMEOUT_MS)
  } catch {
    return Promise.resolve(null)
  }
}

// Inspecting a page: does it hold media, is it playing, and what is its icon.
function fnInspect () {

  var S = window.__vsc || (window.__vsc = { els: null, elsAt: 0 });
  function vscMedia() {
    var now = Date.now();
    // Cached: the deep walk touches every node. Media do not come and go that fast.
    if (S.els && now - S.elsAt < 1000) return S.els;
    var out = [];
    (function walk(root) {
      try {
        var m = root.querySelectorAll('video,audio');
        for (var i = 0; i < m.length; i++) out.push(m[i]);
        // Pierce open shadow roots: modern embedded players (NYTimes, ARD
        // Mediathek and friends) put their <video> inside one, where a plain
        // document.querySelectorAll cannot see it. Closed roots stay invisible
        // and nothing can be done about those.
        var all = root.querySelectorAll('*');
        for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) walk(all[j].shadowRoot);
      } catch (e) {}
    })(document);
    S.els = out; S.elsAt = now;
    return out;
  }

  var link = document.querySelector("link[rel~='icon']");
  var icon = link ? link.href : (location.origin + '/favicon.ico');
  var m = vscMedia(), playing = false;
  for (var i = 0; i < m.length; i++) if (!m[i].paused) playing = true;
  // Whatever the page publishes for the OS media controls. Web players
  // (Deezer, Spotify web, YouTube, SoundCloud) all set this.
  var meta = null;
  try {
    var ms = navigator.mediaSession && navigator.mediaSession.metadata;
    if (ms) {
      var art = '';
      if (ms.artwork && ms.artwork.length) {
        // Largest listed image: these are ordered small-to-large by convention.
        art = (ms.artwork[ms.artwork.length - 1] || {}).src || (ms.artwork[0] || {}).src || '';
      }
      if (ms.title || ms.artist) meta = { title: ms.title || '', artist: ms.artist || '',
                                          album: ms.album || '', art: art };
    }
  } catch (e) {}
  return { count: m.length, playing: playing, icon: icon, meta: meta };
}

// Collapse per-frame results: any playing, first icon, total media count.
function foldInspect (r) {
  if (!Array.isArray(r)) return { count: 0, playing: false, icon: '', meta: null, missing: true }
  const out = { count: 0, playing: false, icon: '', meta: null, missing: false }
  for (const fr of r) {
    const v = fr && fr.result
    if (!v) continue
    out.count += v.count || 0
    if (v.playing) out.playing = true
    if (!out.icon && v.icon) out.icon = v.icon
    if (!out.meta && v.meta) out.meta = v.meta
  }
  return out
}

// Favicons are fetched by the extension and inlined as data: URIs. Handing the
// UI a bare URL meant it had to load it itself, which fails for sites that block
// hotlinking or need the page's own cookies - the icon then silently vanished.
// The extension already holds host permissions, so it can always fetch it.
const iconCache = new Map()    // url -> data: URI, or when it failed
const iconPending = new Set()
const ICONS_KEPT = 200, ICON_AGAIN = 5 * 60 * 1000, ICON_BYTES = 100000      // larger: not a favicon

const iconUrl = (t) => t.favIconUrl || icons.get(t.id) || ''
function iconOf (t) {
  const url = iconUrl(t)
  if (url.startsWith('data:')) return url.length < ICON_BYTES * 1.4 ? url : ''
  const known = iconCache.get(url)
  return typeof known === 'string' ? known : ''
}

function ensureIcon (url) {
  if (!url || url.startsWith('data:') || iconPending.has(url)) return
  const known = iconCache.get(url)
  if (typeof known === 'string' || Date.now() - known < ICON_AGAIN) return
  iconPending.add(url)
  ;(async () => {
    let got = Date.now()
    try {
      const r = await withTimeout(fetch(url), 3000, null)
      const buf = r && r.ok ? await r.arrayBuffer() : null
      if (buf && buf.byteLength <= ICON_BYTES) {
        let bin = ''
        for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b)
        got = 'data:' + (r.headers.get('content-type') || 'image/png').split(';')[0] + ';base64,' + btoa(bin)
      }
    } catch { /* tried again later */ }
    // The browser can run for weeks: the oldest goes first.
    if (!iconCache.has(url) && iconCache.size >= ICONS_KEPT) iconCache.delete(iconCache.keys().next().value)
    iconCache.set(url, got)
    iconPending.delete(url)
  })()
}

// --- meters -------------------------------------------------------------------

// As long as one tab plays, VSC takes its level from the browser as a whole. Pages only
// measure (meter.js) while several play and somebody looks.
const levels = new Map()  // tabId -> Map(frameId -> { level, energy, at }), energy null: cannot tell
const told = new Map()    // tabId -> what its page was told last
const deaf = new Set()    // tabs without a meter: opened before this extension. They get it once they play
let playing = []          // tabs that can be heard

const meterMode = (id) => (watched && playing.some((x) => x !== id) ? 2 : 0)

function tellPages (tabs) {
  playing = tabs.filter((t) => t.audible && !(t.mutedInfo && t.mutedInfo.muted)).map((t) => t.id)
  for (const t of tabs) {
    if (t.audible && deaf.delete(t.id)) chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['meter.js'] }).catch(() => {})
    const mode = meterMode(t.id)
    if ((told.get(t.id) ?? 0) === mode || !/^https?:/.test(t.url || '')) continue
    told.set(t.id, mode)
    try { chrome.tabs.sendMessage(t.id, { vscMeter: mode }).catch(() => deaf.add(t.id)) } catch {}
  }
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m?.vscMeter !== 'hello' || !sender.tab) return
  const mode = meterMode(sender.tab.id)
  told.set(sender.tab.id, mode)
  reply(mode)
})

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'vsc-keepalive') return port.onMessage.addListener(() => {})
  const id = port.sender?.tab?.id
  if (port.name !== 'vsc-meter' || id == null) return
  const frames = levels.get(id) ?? new Map()
  levels.set(id, frames)
  const mine = { level: 0, energy: null, at: 0 }
  frames.set(port.sender.frameId, mine)
  port.onMessage.addListener((m) => {
    mine.at = Date.now()
    if (m) { mine.level = Math.max(mine.level, m[0]); mine.energy = m[1] } else mine.energy = null
  })
  port.onDisconnect.addListener(() => { if (frames.get(port.sender.frameId) === mine) frames.delete(port.sender.frameId) })
})

// The peaks since the last sync, for tabs in which everything that plays is measured.
function takeLevels () {
  const out = {}
  for (const [id, frames] of levels) {
    const now = [...frames.values()].filter((f) => Date.now() - f.at < 500)
    if (!now.length || now.some((f) => f.energy === null)) continue
    out[id] = [+Math.max(...now.map((f) => f.level)).toFixed(5), +now.reduce((e, f) => e + f.energy, 0).toPrecision(4)]
    for (const f of now) f.level = 0
  }
  return out
}

// --- the cheap path: no injection, always succeeds ---------------------------

function buildTabList (tabs) {
  const byId = new Map(tabs.map((t) => [t.id, t]))
  for (const [id] of seen) {
    const t = byId.get(id)
    if (t) ensureIcon(iconUrl(t))
  }
  const out = []
  for (const [id, info] of seen) {
    const t = byId.get(id)
    if (!t) continue
    const m = media.get(id)
    out.push({
      id,
      title: t.title || info.title || '',
      url: t.url || info.url || '',
      // Chrome's favIconUrl is often empty (ARD Mediathek among others), so fall
      // back to the <link rel="icon"> the page itself declares. Either way the
      // UI gets an inlined data: URI, never a URL it has to fetch itself.
      icon: iconOf(t),
      meta: metas.get(id) || null,
      audible: !!t.audible,
      muted: !!(t.mutedInfo && t.mutedInfo.muted),
      // Audible proves it is playing. Otherwise fall back to the last probe,
      // which covers tabs that are muted or turned down to silence.
      playing: !!t.audible || !!(m && m.playing),
      volume: volumes.has(id) ? volumes.get(id) : 1,
    })
  }
  return out
}

// --- the expensive path: bounded, and only after the POST --------------------

function probeDue (t, now) {
  const bad = badTabs.get(t.id)
  if (bad && now - bad < BAD_BACKOFF_MS) return false
  if (!/^https?:/.test(t.url || '')) return false        // chrome://, file:, devtools:
  const known = seen.has(t.id)
  if (!known) {
    const p = probed.get(t.id)
    return !p || p.url !== t.url || now - p.at > REPROBE_MS
  }
  // Known tabs are re-checked periodically: the track can change, and with it
  // the Media Session metadata and the playing state.
  const p2 = probed.get(t.id)
  return !p2 || now - p2.at > (t.audible ? 3000 : PLAYING_TTL_MS)
}

async function setVolume (id) {
  const v = volumes.has(id) ? volumes.get(id) : null
  if (await exec(id, fnVolume, [v, ducked.get(id) ?? 1])) retry.delete(id); else retry.add(id)
}

// VSC lists every tab it turns down, with its factor. A tab that is no longer
// listed goes back to its own volume.
function applyDucking (list) {
  const now = new Map(list.map((d) => [d.tabId, d.gain]))
  for (const id of ducked.keys()) if (!now.has(id)) now.set(id, 1)
  for (const [id, g] of now) if (ducked.get(id) !== g) { ducked.set(id, g); setVolume(id) }
}

async function runCommand (c) {
  if (c.tabId == null) return
  if (c.cmd === 'playpause') return void (await exec(c.tabId, fnToggle))
  if (c.cmd === 'volume') {
    volumes.set(c.tabId, Math.max(0, Math.min(1, Number(c.value))))
    return void (await setVolume(c.tabId))
  }
  if (c.cmd === 'mute') {
    try { await chrome.tabs.update(c.tabId, { muted: !!c.value }) } catch {}
    return
  }
  if (c.cmd === 'activate') {
    // Raise the tab AND its window, otherwise the tab is selected in a window
    // that stays behind whatever the user is looking at.
    try {
      const t = await chrome.tabs.get(c.tabId)
      await chrome.tabs.update(c.tabId, { active: true })
      await chrome.windows.update(t.windowId, { focused: true })
    } catch {}
  }
}

async function sync () {
  // HEARTBEAT ONLY. Nothing here may touch a web page: injecting into an
  // unresponsive tab is the one operation that can take seconds or never return,
  // and letting that share this loop is what kept killing the extension. The
  // mixer marks a browser gone after 4s of silence, so this must stay fast
  // regardless of how badly any page is behaving.
  if (busy) return
  busy = true
  try {
    const tabs = await withTimeout(chrome.tabs.query({}), QUERY_TIMEOUT_MS, null)
    if (!tabs) return
    lastTabs = tabs

    // Anything that has ever made a sound definitely has media - free, no injection.
    for (const t of tabs)
      if ((t.audible || (t.mutedInfo && t.mutedInfo.muted)) && !seen.has(t.id))
        seen.set(t.id, { title: t.title, url: t.url })

    // Forget a tab ONLY when it actually closes, never on a timer: controls used
    // to vanish from the mixer while the tab was still sitting there open.
    const live = new Set(tabs.map((t) => t.id))
    for (const id of [...seen.keys()])
      if (!live.has(id)) { seen.delete(id); volumes.delete(id); ducked.delete(id); retry.delete(id); media.delete(id); badTabs.delete(id); icons.delete(id); metas.delete(id) }
    for (const m of [levels, told, deaf]) for (const id of [...m.keys()]) if (!live.has(id)) m.delete(id)
    tellPages(tabs)

    const list = { open: tabs.map((t) => t.id), tabs: buildTabList(tabs) }, text = JSON.stringify(list)
    if (text !== sent) revs++
    const measured = takeLevels()
    for (const id of [...probed.keys()]) if (!live.has(id)) probed.delete(id)

    let res
    try {
      res = await fetch(ENDPOINT, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        method: 'POST',
        // X-VSC-Extension identifies this as an extension request; Firefox does
        // not reliably send an Origin for background-page requests made under a
        // host permission, so the server cannot depend on Origin alone.
        headers: { 'Content-Type': 'application/json', 'X-VSC-Extension': '1' },
        body: JSON.stringify({ browser: BROWSER, protocol: 3, rev: `${START}-${revs}`, ...(brief && text === sent ? {} : list),
                               ...(Object.keys(measured).length ? { levels: measured } : {}) }),
      })
    } catch (e) {
      const now = Date.now()
      if (now - lastReachWarn > 30000) {
        lastReachWarn = now
        console.warn('[VSC] cannot reach', ENDPOINT, '-', e && e.message,
                     '(is VSC running? is the host permission granted?)')
      }
      applyDucking([])          // VSC is gone: nothing may stay turned down
      sent = null; watched = false; wait = 1000
      return
    }
    if (!res.ok) return

    let body
    try { body = await res.json() } catch { return }
    sent = body.resend ? null : text
    brief = 'resend' in body                // an older VSC wants the whole list every time
    watched = body.watched ?? true
    wait = Math.max(50, Math.min(1000, Number(body.next) || 100))
    // Deliberately NOT awaited: a command targets a page, and a wedged page must
    // not delay the next heartbeat.
    applyDucking(body.duck || [])
    for (const c of body.commands || []) { try { runCommand(c) } catch {} }
  } catch (e) {
    console.error('[VSC] sync failed:', e)
  } finally {
    busy = false
  }
}

// DISCOVERY, on its own timer. Probes ONE tab per tick so a slow page costs one
// tick, never the heartbeat. Tabs that time out are parked for a long while:
// with many tabs open, retrying them forever is what made every sync overrun.
async function scanTick () {
  if (scanning || !watched) return      // nobody looks: leave the pages alone
  scanning = true
  try {
    const now = Date.now()
    const due = (lastTabs || []).filter((t) => probeDue(t, now))
    if (due.length === 0) return
    const t = due.find((x) => x.audible) ?? due[scanCursor++ % due.length]
    probed.set(t.id, { url: t.url, at: now })
    const r = foldInspect(await exec(t.id, fnInspect))
    if (r.missing) { badTabs.set(t.id, now); return }   // timed out or refused
    badTabs.delete(t.id)
    media.set(t.id, { count: r.count, playing: r.playing, at: Date.now() })
    if (r.icon) icons.set(t.id, r.icon)
    if (r.meta) metas.set(t.id, r.meta); else metas.delete(t.id)
    // A tab containing media is controllable even if it has never made a sound,
    // so a paused YouTube tab still gets a play button.
    if (r.count > 0 && !seen.has(t.id)) seen.set(t.id, { title: t.title, url: t.url })
  } catch (e) {
    console.error('[VSC] scan failed:', e)
  } finally {
    scanning = false
  }
}

// Navigation and new media elements reset volume, so re-assert non-unity
// settings periodically. Fire-and-forget for the same reason as commands.
function reapplyVolumes () {
  for (const id of new Set([...volumes.keys(), ...ducked.keys(), ...retry]))
    if ((volumes.get(id) ?? 1) < 0.999 || (ducked.get(id) ?? 1) < 1 || retry.has(id)) setVolume(id)
}

console.log('[VSC] tab control loaded')
setInterval(scanTick, SCAN_MS)
setInterval(reapplyVolumes, VOLUME_REAPPLY_MS)

;(async function loop () { await sync(); setTimeout(loop, wait) })()
