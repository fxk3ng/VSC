// Logic tests for both browser extensions.  Run:  node browser-extension-test.mjs
//
// These exist because the extensions cannot be exercised by the Playwright suite
// (they need a real browser profile), and a bug in the sync loop is invisible
// until the tab list silently stops updating. That has already happened twice:
// once when tabs expired on a timer, and once when a synchronously-throwing
// executeScript escaped the loop and stopped every POST.
//
// The background scripts are evaluated with the WebExtension APIs mocked, so the
// real files are under test - not a copy.

import fs from 'fs'
import vm from 'vm'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.dirname(fileURLToPath(import.meta.url))

let pass = 0, fail = 0
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS', name) }
  else { fail++; console.log('  FAIL', name, extra) }
}

// Chrome wraps each frame's value in { result }; Firefox returns them flat.
function makeEnv (flavour, { tabs, throwSyncOn = [], rejectOn = [], hangOn = [] }) {
  const wrap = (v) => (flavour === 'chrome' ? { result: v } : v)
  const env = {
    errors: [], posts: [], tabs,
    console: { log () {}, error (...a) { env.errors.push(a.join(' ')) } },
    fetch: async (url, opt) => {
      if (!opt) {                                                          // a picture
        (env.icons ??= []).push(url)
        if (env.noIcons) throw new Error('offline')
        return { ok: true, headers: { get: () => 'image/png' }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
      }
      env.posts.push(JSON.parse(opt.body))
      if (env.down) throw new Error('VSC is not running')
      return { ok: true, json: async () => ({ commands: env.commands?.splice(0) ?? [], duck: env.duck ?? [], ...env.reply }) }
    },
  }
  const inject = async (id, file) => { (env.files ??= []).push([id, file]) }
  const doExec = (id, what) => {
    const vol = flavour === 'chrome' ? what?.args?.length === 2 && what.args
      : (/var v = (\S+), g = (\S+);/.exec(what?.code ?? '') ?? []).slice(1).map((x) => JSON.parse(x))
    if (vol?.length) { if (env.refuse) return Promise.reject(new Error('refused')); (env.volumes ??= []).push([id, ...vol]) }
    if (throwSyncOn.includes(id)) throw new Error('sync throw: discarded tab')
    if (rejectOn.includes(id)) return Promise.reject(new Error('rejected'))
    if (hangOn.includes(id)) return new Promise(() => {})   // never settles
    const t = env.tabs.find((x) => x.id === id)
    env.injected = (env.injected ?? 0) + 1
    return Promise.resolve([wrap({ count: t && t.hasMedia ? 1 : 0, playing: !!(t && t.playingNow) })])
  }
  const tabsApi = {
    query: async () => env.tabs,
    get: async (id) => env.tabs.find((t) => t.id === id),
    update: async () => {},
    sendMessage: async (id, m) => { (env.told ??= []).push([id, m.vscMeter]); if (env.noMeter?.includes(id)) throw new Error('no receiver') },
  }
  const runtime = { onConnect: { addListener (f) { env.connect = f } }, onMessage: { addListener (f) { env.message = f } } }
  env.api = flavour === 'chrome'
    ? { tabs: tabsApi, windows: { update: async () => {} },
        scripting: { executeScript: (o) => (o.files ? inject(o.target.tabId, o.files[0]) : doExec(o.target.tabId, o)) }, runtime }
    : { tabs: { ...tabsApi, executeScript: (id, o) => (o.file ? inject(id, o.file) : doExec(id, o)) }, runtime,
        windows: { update: async () => {} } }
  return env
}

function instance (flavour, env) {
  const file = path.join(root, `${flavour}-extension`, 'background.js')
  // Drop the loop at the end so that ticks are driven explicitly.
  const src = fs.readFileSync(file, 'utf8').replace(/\n;\(async function loop[\s\S]*$/, '\n')
  const g = flavour === 'chrome' ? 'chrome' : 'browser'
  // The real code runs the heartbeat and discovery on separate timers; drive
  // both here so discovery stays covered.
  const clock = { now: () => Date.now() + (env.later ?? 0) }
  const fn = new Function(g, 'fetch', 'console', 'setInterval', 'Date',
    src + '\n;return async (again) => { if (again) return reapplyVolumes(); await sync(); await scanTick(); };')
  return fn(env.api, env.fetch, env.console, () => {}, clock)
}

async function tick (flavour, env, n = 1) {
  if (!env._sync) env._sync = instance(flavour, env)
  for (let i = 0; i < n; i++) await env._sync()
  return env
}

for (const flavour of ['firefox', 'chrome']) {
  console.log(`\n${flavour}-extension:`)

  let env = makeEnv(flavour, { tabs: [
    { id: 1, url: 'https://a', title: 'Audible', audible: true },
    { id: 2, url: 'https://b', title: 'Silent', audible: false },
  ] })
  await tick(flavour, env)
  check('posts a tab list', env.posts.length === 1)
  check('lists an audible tab', !!env.posts[0]?.tabs.some((t) => t.id === 1))
  check('reports its own browser name', env.posts[0]?.browser === flavour)

  // Regression: a synchronously-throwing executeScript used to escape the loop
  // and stop every POST, so the extension went permanently silent.
  env = makeEnv(flavour, { tabs: [
    { id: 1, url: 'https://a', title: 'Audible', audible: true },
    { id: 9, url: 'https://x', title: 'Discarded', audible: false },
  ], throwSyncOn: [9] })
  await tick(flavour, env, 3)
  check('keeps POSTing when executeScript throws synchronously', env.posts.length === 3,
        `posts=${env.posts.length}`)
  check('no error escaped the sync loop', env.errors.length === 0, JSON.stringify(env.errors))
  check('a good tab survives a bad neighbour', !!env.posts.at(-1).tabs.some((t) => t.id === 1))

  env = makeEnv(flavour, { tabs: [
    { id: 1, url: 'https://a', title: 'A', audible: true },
    { id: 5, url: 'https://y', title: 'R', audible: false },
  ], rejectOn: [5] })
  await tick(flavour, env, 3)
  check('survives a rejected executeScript', env.posts.length === 3 && env.errors.length === 0)

  // Regression: injection into an unresponsive page never settles. That used to
  // leave the busy flag set and freeze the extension permanently -- no requests,
  // no logs. Firefox never recovered because its background page never restarts.
  env = makeEnv(flavour, { tabs: [
    { id: 1, url: 'https://a', title: 'Audible', audible: true },
    { id: 8, url: 'https://hang', title: 'Unresponsive', audible: false },
  ], hangOn: [8] })
  const t0 = Date.now()
  await tick(flavour, env, 4)
  const elapsed = Date.now() - t0
  check('a page that never responds does not freeze the loop', env.posts.length === 4,
        `posts=${env.posts.length} (expected 4)`)
  // The heartbeat must not wait on injection at all. A hung page may cost the
  // scanner one bounded tick, but four heartbeats must never take seconds --
  // the mixer drops a browser after 4s of silence.
  check('a hung page never delays the heartbeat', elapsed < 4000, `took ${elapsed}ms`)
  check('the good tab keeps being reported', !!env.posts.at(-1).tabs.some((t) => t.id === 1))

  // A tab holding a paused <video> is controllable without playing it first.
  env = makeEnv(flavour, { tabs: [{ id: 3, url: 'https://yt', title: 'Paused', audible: false, hasMedia: true }] })
  await tick(flavour, env, 3)
  check('discovers a tab with paused media', !!env.posts.at(-1).tabs.some((t) => t.id === 3))

  // Regression: tabs used to be dropped after a few minutes of silence.
  env = makeEnv(flavour, { tabs: [{ id: 1, url: 'https://a', title: 'A', audible: true }] })
  await tick(flavour, env)
  env.tabs = [{ id: 1, url: 'https://a', title: 'A', audible: false }]
  await tick(flavour, env, 12)
  check('a tab that goes quiet stays listed', !!env.posts.at(-1).tabs.some((t) => t.id === 1))

  env.tabs = []
  await tick(flavour, env)
  check('a closed tab is removed', env.posts.at(-1).tabs.length === 0)

  // The next song in a tab that keeps playing: its title has to be read again.
  env = makeEnv(flavour, { tabs: [{ id: 6, url: 'https://radio', title: 'Radio', audible: true, hasMedia: true, playingNow: true }] })
  await tick(flavour, env, 2)
  const first = env.injected ?? 0
  env.later = 5000
  await tick(flavour, env)
  check('re-reads the track of a tab that keeps playing', first > 0 && env.injected > first, `${first} -> ${env.injected}`)

  // Ducking: the factor goes to the page, the volume the user set stays what it is.
  env = makeEnv(flavour, { tabs: [{ id: 1, url: 'https://a', title: 'Call', audible: true }, { id: 2, url: 'https://b', title: 'Music', audible: true }] })
  env.commands = [{ tabId: 2, cmd: 'volume', value: 0.8 }]
  await tick(flavour, env, 2)
  env.duck = [{ tabId: 2, gain: 0.1 }]
  await tick(flavour, env, 3)
  check('turns a slave tab down once', JSON.stringify(env.volumes) === '[[2,0.8,1],[2,0.8,0.1]]', JSON.stringify(env.volumes))
  check('and still reports the volume the user set', env.posts.at(-1).tabs.find((t) => t.id === 2)?.volume === 0.8)
  check('reports all open tabs', env.posts.at(-1).protocol === 3 && env.posts.at(-1).open.length === 2)
  env.volumes = []; env.duck = [{ tabId: 2, gain: 1 }]
  await tick(flavour, env, 2)
  check('and up again', JSON.stringify(env.volumes) === '[[2,0.8,1]]', JSON.stringify(env.volumes))
  env.duck = [{ tabId: 1, gain: 0.1 }]
  await tick(flavour, env)
  env.volumes = []; env.down = true
  await tick(flavour, env, 3)
  check('nothing stays turned down when VSC goes away', JSON.stringify(env.volumes) === '[[1,null,1]]', JSON.stringify(env.volumes))
  env.down = false; env.refuse = true; env.duck = [{ tabId: 1, gain: 0.1 }]
  await tick(flavour, env)
  env.duck = []; await tick(flavour, env)
  env.refuse = false; env.volumes = []
  await env._sync(true)
  check('a tab that refused is tried again', env.volumes.some(([id, , g]) => id === 1 && g === 1), JSON.stringify(env.volumes))

  // The tab list with its icons is large, so it only goes out when it changed.
  const two = (more = {}) => [{ id: 1, url: 'https://a', title: 'A', audible: true }, { id: 2, url: 'https://b', title: 'B', audible: false, ...more }]
  env = makeEnv(flavour, { tabs: two() })
  env.reply = { resend: false, watched: false, next: 500 }
  await tick(flavour, env, 3)
  check('an unchanged tab list is sent once', env.posts[0].tabs && !env.posts[1].tabs && !env.posts[2].tabs && env.posts[2].rev === env.posts[0].rev, JSON.stringify(env.posts))
  env.tabs = two({ audible: true })
  await tick(flavour, env)
  check('and again when it changed', env.posts.at(-1).tabs?.length === 2 && env.posts.at(-1).rev !== env.posts[0].rev)
  env.reply.resend = true; await tick(flavour, env); env.reply.resend = false; await tick(flavour, env)
  check('or when VSC asks for it', !!env.posts.at(-1).tabs)
  check('nobody looks: no page is touched', !env.injected, env.injected)

  // Who measures: only pages of tabs that play together, and only while somebody looks.
  // Firefox has to be ready before a tab starts to play (see meter.js).
  env = makeEnv(flavour, { tabs: two() })
  env.reply = { resend: false, watched: true, next: 100 }; env.noMeter = [2]
  await tick(flavour, env, 3)
  check('a silent page is left alone', !env.files, JSON.stringify(env.files))
  check('the only tab that plays is not measured', !(env.told ?? []).some(([id, m]) => id === 1 && m), JSON.stringify(env.told))
  env.tabs = two({ audible: true })
  await tick(flavour, env); await tick(flavour, env)
  check('two tabs that play are', env.told.some(([id, m]) => id === 1 && m === 2) && env.told.some(([id, m]) => id === 2 && m === 2), JSON.stringify(env.told))
  check('a page from before the plugin gets the meter', JSON.stringify(env.files) === '[[2,"meter.js"]]', JSON.stringify(env.files))
  let answer; env.message({ vscMeter: 'hello' }, { tab: { id: 7 } }, (m) => { answer = m })
  check('a new page is told as well', answer === 2, answer)
  const port = (frameId) => { const p = { name: 'vsc-meter', sender: { tab: { id: 2 }, frameId }, onMessage: { addListener (f) { p.say = f } }, onDisconnect: { addListener (f) { p.end = f } } }; env.connect(p); return p }
  const main = port(0), frame = port(5)
  main.say([0.5, 0.01]); main.say([0.2, 0.02]); frame.say([0.1, 0.005])
  await tick(flavour, env)
  check('levels: the peak since the last sync, and the energy of all frames', JSON.stringify(env.posts.at(-1).levels) === '{"2":[0.5,0.025]}', JSON.stringify(env.posts.at(-1).levels))
  main.say([0.2, 0.02]); frame.say(null); await tick(flavour, env)
  check('a frame that cannot tell makes the tab unknown', !env.posts.at(-1).levels, JSON.stringify(env.posts.at(-1).levels))
  frame.end(); main.say([0.2, 0.02]); await tick(flavour, env)
  check('until it is gone', !!env.posts.at(-1).levels)
  env.reply.watched = false; await tick(flavour, env, 2)
  check('nobody looks: pages stop to measure', env.told.at(-1)[1] === (flavour === 'firefox' ? 1 : 0), JSON.stringify(env.told))

  // Non-http pages must never be injected into.
  env = makeEnv(flavour, { tabs: [{ id: 4, url: 'about:config', title: 'internal', audible: false, hasMedia: true }] })
  await tick(flavour, env, 3)
  check('never probes internal pages', env.posts.at(-1).tabs.length === 0)
}

// --- injected-code tests -----------------------------------------------------
//
// The media lookups run inside the page, where the Playwright suite cannot reach
// them and the mocked-API tests above never execute them. They are checked here
// against a fake DOM, because a lookup that misses the page's media is invisible
// from outside: the tab still lists (it was audible) but nothing can be paused,
// metered or turned down. That is exactly what happened with players that keep
// their <video> in a shadow root.

function fakeRoot (nodes) {
  return { querySelectorAll: (sel) =>
    sel === '*' ? nodes : nodes.filter((n) => n.tagName === 'VIDEO' || n.tagName === 'AUDIO') }
}
// `autoResume` models a player with its own state machine (the NYTimes one, and
// most embedded players): pausing the raw element makes it put playback straight
// back, which is why a naive pause produced a dropout and nothing more.
function fakeMedia (playing, opts = {}) {
  const listeners = {}
  let resumes = 0
  return {
    tagName: 'VIDEO', paused: !playing, volume: 1, readyState: 4, currentTime: 1, shadowRoot: null,
    addEventListener (t, f) { (listeners[t] = listeners[t] || []).push(f) },
    removeEventListener () {},
    play () { this.paused = false; for (const f of listeners.play || []) f(); return { catch () {} } },
    pause () {
      this.paused = true
      if (opts.autoResume && resumes < 3) { resumes++; this.play() }
    },
  }
}

// <video> nested inside a shadow root, as embedded players do it.
function shadowDoc (vid) {
  const doc = fakeRoot([{ tagName: 'DIV', shadowRoot: fakeRoot([vid]) }])
  doc.querySelector = () => null
  return doc
}

function pageCtx (doc) {
  const win = {}
  const sb = { window: win, document: doc, location: { origin: 'https://x', href: 'https://x/' },
               Date, setInterval: () => 1, URL, console: { log () {}, error () {} } }
  win.document = doc
  return vm.createContext(sb)
}

for (const flavour of ['firefox', 'chrome']) {
  console.log(`\n${flavour} injected code (shadow DOM):`)
  const file = path.join(root, `${flavour}-extension`, 'background.js')
  const src = fs.readFileSync(file, 'utf8').replace(/\n;\(async function loop[\s\S]*$/, '\n')
  const g = flavour === 'chrome' ? 'chrome' : 'browser'
  const stub = { tabs: { query: async () => [], executeScript: () => Promise.resolve(null),
                         update: async () => {}, get: async () => ({}) },
                 windows: { update: async () => {} },
                 scripting: { executeScript: () => Promise.resolve(null) },
                 runtime: { onConnect: { addListener () {} }, onMessage: { addListener () {} } } }
  const api = new Function(g, 'fetch', 'console', 'setInterval', 'btoa',
    src + '\n;return { JS_TOGGLE: typeof JS_TOGGLE !== "undefined" ? JS_TOGGLE : null,' +
          '           jsVolume: typeof jsVolume !== "undefined" ? jsVolume : null,' +
          '           JS_INSPECT: typeof JS_INSPECT !== "undefined" ? JS_INSPECT : null,' +
          '           fnToggle: typeof fnToggle !== "undefined" ? fnToggle : null,' +
          '           fnVolume: typeof fnVolume !== "undefined" ? fnVolume : null,' +
          '           fnInspect: typeof fnInspect !== "undefined" ? fnInspect : null }'
  )(stub, async () => ({ ok: false }), { log () {}, warn () {}, error () {} }, () => {}, (x) => x)

  const run = (which, arg, doc, duck = 1) => {
    if (flavour === 'firefox') {
      const code = which === 'toggle' ? api.JS_TOGGLE
                 : which === 'volume' ? api.jsVolume(arg, duck)
                 : api.JS_INSPECT
      return vm.runInContext('(' + code + ')', pageCtx(doc))
    }
    const fn = which === 'toggle' ? api.fnToggle : which === 'volume' ? api.fnVolume : api.fnInspect
    return vm.runInContext('(' + fn.toString() + ')', pageCtx(doc))(arg, duck)
  }

  let vid = fakeMedia(true)
  run('toggle', undefined, shadowDoc(vid))
  check('pauses media inside a shadow root', vid.paused === true)

  vid = fakeMedia(false)
  run('toggle', undefined, shadowDoc(vid))
  check('resumes media inside a shadow root', vid.paused === false)

  // Regression: pause has to survive a player that immediately resumes.
  vid = fakeMedia(true, { autoResume: true })
  run('toggle', undefined, shadowDoc(vid))
  check('pause sticks against a self-resuming player', vid.paused === true,
        `paused=${vid.paused}`)

  vid = fakeMedia(true)
  run('volume', 0.5, shadowDoc(vid))
  check('sets volume inside a shadow root', vid.volume === 0.5, `volume=${vid.volume}`)

  const near = (a, b) => Math.abs(a - b) < 1e-9
  vid = fakeMedia(true); vid.volume = 0.6
  run('volume', null, shadowDoc(vid), 0.1); run('volume', null, shadowDoc(vid), 0.1)
  check('ducking repeated does not add up', near(vid.volume, 0.06), `volume=${vid.volume}`)
  run('volume', null, shadowDoc(vid), 1)
  check('and the page gets its own volume back', near(vid.volume, 0.6), `volume=${vid.volume}`)
  run('volume', null, shadowDoc(vid), 0.1); vid.volume = 0.3
  run('volume', null, shadowDoc(vid), 1)
  check('a volume changed in the page meanwhile wins', near(vid.volume, 0.3), `volume=${vid.volume}`)

  vid = fakeMedia(true)
  const r = run('inspect', undefined, shadowDoc(vid))
  check('counts media inside a shadow root', r.count === 1, JSON.stringify(r))
  check('sees shadow-root media playing', r.playing === true)
  check('always reports an icon to fall back on', !!r.icon)
}

for (const flavour of ['chrome', 'firefox']) {
  console.log(`\n${flavour}: the pictures of the tabs`)
  const wait = () => new Promise((r) => setTimeout(r, 5))
  const env = makeEnv(flavour, { tabs: [{ id: 1, audible: true, title: 'A', favIconUrl: 'https://a.example/i.png' }, { id: 2, audible: true, title: 'B', favIconUrl: 'data:image/png;base64,AAAA' }] })
  const icon = (id) => env.posts.filter((p) => p.tabs).at(-1)?.tabs.find((t) => t.id === id)?.icon
  await tick(flavour, env, 2); await wait(); await tick(flavour, env, 2)
  check('fetched once and sent along', icon(1) === 'data:image/png;base64,AQID' && env.icons.length === 1, `${icon(1)} ${env.icons}`)
  check('one that is there already is not fetched', icon(2) === 'data:image/png;base64,AAAA')

  env.noIcons = true; env.tabs[0].favIconUrl = 'https://a.example/new.png'
  await tick(flavour, env, 2); await wait(); await tick(flavour, env, 3)
  check('one that cannot be had is not asked for all the time', env.icons.length === 2 && icon(1) === '', `${env.icons} ${icon(1)}`)
  env.noIcons = false; env.later = 6 * 60 * 1000
  await tick(flavour, env, 2); await wait(); await tick(flavour, env, 2)
  check('but again after a while', env.icons.length === 3 && icon(1) === 'data:image/png;base64,AQID', `${env.icons} ${icon(1)}`)

  for (let i = 0; i < 260; i++) { env.tabs[0].favIconUrl = `https://a.example/${i}.png`; await tick(flavour, env); await wait() }
  env.tabs[0].favIconUrl = 'https://a.example/new.png'; const n = env.icons.length
  await tick(flavour, env); await wait()
  check('and old ones are not kept for ever', env.icons.length === n + 1, `${env.icons.length - n}`)
}

const both = ['chrome', 'firefox'].map((f) => fs.readFileSync(path.join(root, `${f}-extension`, 'meter.js'), 'utf8'))
check('both plugins have the same meter', both[0] === both[1])

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
