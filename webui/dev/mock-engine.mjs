// A stand-in for the VSC engine, for working on the UI and taking screenshots
// without audio: node dev/mock-engine.mjs [folder to serve] [port]
// It serves the built UI and answers the API with moving sample data.
// PAIR=<32 letters and digits>: every client is another device, as for the app in android/. It needs
// that pairing, and there are marks for what has changed. ICONS=<file>: pictures of the apps, {name: data URL}.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const root = path.resolve(process.argv[2] ?? 'dist')
const port = Number(process.argv[3] ?? 8799)
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }

const band = (type, frequency, gainDb, q, extra = {}) =>
  ({ enabled: true, type, frequency, gainDb, q, lfoOn: false, lfoRateHz: 1, lfoDepth: 0.5, lfoShape: 0, ...extra })
let eq = { global: [band(1, 105, 4.5, 0.7), band(0, 9140, -5, 0.97), band(0, 3481, 6.1, 3.13), band(0, 221, 3.8, 1.92), band(0, 122, -3, 2.26),
  band(2, 10000, 0.6, 0.7), band(0, 44, -2.3, 2.41), band(0, 67, 3.3, 3.23), band(0, 91, -1.1, 3.27), band(0, 2394, -1.5, 5.52)],
  channels: [[], []], numChannels: 2, bypass: false, preset: 'DT 770 Pro, 9 kHz fix', trimDb: -6.3 }
let eqIn = { global: [band(4, 80, 0, 0.7), band(0, 250, -3, 1.2), band(0, 4200, 2.5, 1)], channels: [[]], numChannels: 1, bypass: false }
const SPK = process.env.SPEAKERS ?? 'spk'   // 'BuiltInSpeakerDevice': those of the Mac
const strips = (n) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
const matrix = (n, m, on) => Array.from({ length: n }, (_, i) => Array.from({ length: m }, (_, o) => on(i, o)))
const merged = (c, p) => ({ ...c, master: p.master ?? c.master, ...Object.fromEntries(['inputs', 'outputs', 'matrix'].map((k) => [k, c[k].map((x, i) => p[k]?.[i] ?? x)])) })      // only what was moved is sent
let routing = { master: 1, inputs: strips(16), outputs: strips(2), matrix: matrix(16, 2, (i, o) => i === o), numInputs: 16, numOutputs: 2 }
routing.inputs[2].gain = 0.5
let routingIn = { master: 1, inputs: strips(1), outputs: strips(16), matrix: matrix(1, 16, (i, o) => o < 2), numInputs: 1, numOutputs: 16 }
let mic = { on: false }, asked = {}          // what the page wanted of the window around it
let monitor = { mono: false, dim: false, mute: false }
let settings = { remote: false, ip: '192.0.2.10', port, urls: [], local: true, notice: '', version: '1.3.0', autoProfiles: true,
  ducking: { enabled: true, db: 12, attackMs: 80, releaseMs: 400, triggers: ['us.zoom.xos'], exempt: ['org.whispersystems.signal-desktop'] } }
let audio = { sampleRate: 96000, bufferSize: 256, sampleRates: [44100, 48000, 88200, 96000], bufferSizes: [64, 128, 256, 512, 1024] }
let feedback = { enabled: true, active: false, frequency: 0, reductionDb: 0 }
let presets = ['AirPods', 'Bass and height', 'DT 770 Pro, 9 kHz fix', 'DT 990 Pro'], scenes = ['Working', 'Movie night', 'Calls'], scene = 'Working'

// Icons padded to the size of the engine's real ones, so load figures are comparable.
const icon = (c, l) => 'data:image/svg+xml;base64,' + Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${c}"/><text x="32" y="43" font-family="sans-serif" font-size="32" font-weight="700" fill="#fff" text-anchor="middle">${l}</text><!--${'x'.repeat(9000)}--></svg>`).toString('base64')
const app = (id, name, bundleId, c, transport, peak, gain = 1) => ({ id, pid: 100 + id, name, bundleId, icon: icon(c, name[0]), level: 0, gain, transport, peak })
let apps = [app(1, 'Spotify', 'com.spotify.client', '#1f9d55', 'full', 0.45), app(2, 'Firefox', 'org.mozilla.firefox', '#d9622b', 'extension', 0.16, 0.63),
  app(3, 'Zoom', 'us.zoom.xos', '#2f6fed', 'none', 0.08, 1.33), app(4, 'Telegram', 'ru.keepcoder.Telegram', '#2b93c9', 'none', 0, 0),
  app(5, 'Signal', 'org.whispersystems.signal-desktop', '#4a5bd4', 'none', 0), app(6, 'Games', 'com.example.games', '#8a5a2b', 'none', 0.3, 0.32)]
const tab = (id, title, playing, volume, meta = null) => ({ id, title, url: 'https://example.com/' + id, icon: '', audible: playing, muted: false, playing, volume, meta, inUse: playing })
let tabs = [tab(11, 'Concert recording', true, 0.8, { title: 'Evening concert', artist: 'City Orchestra', album: 'Live', art: '' }), tab(12, 'Standup call', false, 1), tab(13, 'Radio stream', true, 0.25), tab(14, 'Film with copy protection', true, 1)]

let listening = { now: 'headphones', headphones: { device: 'ifc', deviceName: 'Studio interface', channel: 3, label: eq.preset }, loudspeakers: { device: SPK, deviceName: 'MacBook speakers', label: '' } }
const keptEq = { headphones: eq, loudspeakers: { ...eq, global: [], preset: '', trimDb: 0, room: { global: [], channels: [[band(0, 44, -11, 5.4), band(0, 118, -4, 3)], [band(0, 69, -9, 3.8), band(0, 171, -7, 9)]], trimDb: 0, on: true, label: 'MacBook speakers, room · measured (3 positions)' } } }

// Plugins: PLUGINS=none shows a Mac without any.
const vst = [['Air Widener', 'Example Audio', 'Spatial'], ['Bus Compressor', 'Example Audio', 'Dynamics'], ['Crossfeed Studio with a rather long name', 'Headphone Works', 'Tools'], ['De-Esser', 'Voice Tools', 'Dynamics'], ['Linear EQ', 'Example Audio', 'EQ'],
  ['Limiter 2', 'Loud & Clear', 'Dynamics'], ['Noise Remover', 'Voice Tools', 'Restoration'], ['Plate', 'Rooms', 'Reverb'], ['Tape', 'Old Machines', 'Distortion'],
  ...['AUBandpass', 'AUDelay', 'AUDistortion', 'AUDynamicsProcessor', 'AUGraphicEQ', 'AUMatrixReverb', 'AUMultibandCompressor', 'AUNBandEQ', 'AUPeakLimiter'].map((n) => [n, 'Apple', '', 'Audio Unit']), ['C1 comp (s)', 'Waves', '', 'Audio Unit'], ['C1 comp (m)', 'Waves', '', 'Audio Unit']]
  .map(([name, maker, kind, format = 'VST3']) => ({ id: name + '-1', name, maker, kind, format })).sort((a, b) => a.maker.localeCompare(b.maker) || a.name.localeCompare(b.name))
const slot = () => ({ id: '', name: '', maker: '', problem: '', loaded: false, on: true, first: 1, count: 2, window: false, delay: 0, delayMs: 0, load: 0 })
let plugins = { playback: slot(), recording: slot(), searching: false, searched: true, position: 9, total: 9, version: 1 }
const putPlugin = (chain, id, undo) => {
  const was = plugins[chain], p = vst.find((v) => v.id === id), delay = id.startsWith('Linear') ? 4096 : 0
  const next = p ? { ...slot(), ...p, loaded: true, delay, delayMs: delay / 96, load: 0.031 } : slot()
  plugins = { ...plugins, [chain]: undo ? next : { ...next, undo: { id: was.id, name: was.name } } }
  return plugins
}
const wobble = (i) => 0.7 + 0.3 * Math.sin(Date.now() / 180 + i * 1.7) * Math.sin(Date.now() / 530 + i)
const levelOf = (a, i) => +(a.peak * wobble(i) * Math.min(1, a.gain * 2)).toFixed(4)
const spec = (off) => Array.from({ length: 256 }, (_, i) => -28 - i * 0.17 + 7 * Math.sin(i * 0.21 + Date.now() / 300) + 4 * Math.sin(i * 0.9 + Date.now() / 170) + off)
const GET = {
  '/api/eq': () => eq, '/api/eq/in': () => eqIn, '/api/routing': () => routing, '/api/routing/in': () => routingIn,
  '/api/output-devices': () => ({ devices: [{ name: 'MacBook speakers', uid: SPK, channels: 2, isAggregate: false }, { name: 'Studio interface', uid: 'ifc', channels: 8, isAggregate: false, channelNames: ['AN 1', 'AN 2', 'PH 3', 'PH 4', '', '', '', ''] }], current: listening[listening.now].device }),
  '/api/input-devices': () => ({ devices: [{ name: 'MacBook microphone', uid: 'mic', inputChannels: 1 }], current: 'mic', active: true }),
  '/api/output-profile': () => ({ device: listening[listening.now].device, preset: eq.preset, autoProfiles: true, listening }),
  '/api/presets': () => ({ presets }), '/api/scenes': () => ({ scenes, active: scene }), '/api/audio-settings': () => audio,
  '/api/setup': () => (process.env.FRESH ? { device: 'VSC 16ch', microphone: 'denied', selected: false, status: '' } : { device: 'VSC 16ch', microphone: 'granted', selected: true, status: '' }),
  '/api/mic-monitor': () => ({ on: mic.on, blocked: Array.from({ length: 16 }, (_, c) => !mic.on && !!routing.matrix[c]?.some(Boolean)) }),
  '/api/window': () => asked, '/api/monitor': () => monitor, '/api/feedback': () => feedback, '/api/settings': () => settings,
  '/api/spectrum': () => ({ in: spec(0), outMono: spec(-3), outL: spec(-5), outR: spec(-6) }), '/api/spectrum/in': () => ({ in: spec(-10), proc: spec(-14) }),
  '/api/meters': () => ({ inputs: Array.from({ length: 16 }, (_, i) => (i < 2 ? 0.4 * wobble(i) : 0)), outputs: [0.42 * wobble(1), 0.4 * wobble(2)] }),
  '/api/meters/in': () => ({ inputs: [0.2 * wobble(3)], outputs: Array.from({ length: 16 }, (_, i) => (i < 2 ? 0.2 * wobble(3) : 0)) }),
  '/api/app-mixer': () => ({ available: true, accessibility: true, apps: apps.map(({ peak, ...a }, i) => ({ ...a, level: levelOf(apps[i], i), inUse: peak > 0 })) }),
  '/api/app-mixer/levels': () => ({ levels: { ...Object.fromEntries(apps.map((a, i) => [a.id, levelOf(a, i)])),
    'firefox:11': +(0.14 * wobble(1)).toFixed(4), 'firefox:13': +(0.05 * wobble(6)).toFixed(4), 'firefox:12': 0, 'firefox:14': null } }),
  '/api/browser/tabs': () => ({ browsers: [{ browser: 'firefox', tabs, current: true, roles: true }] }),
  '/api/browser/plugin': () => ({ browsers: [{ browser: 'chrome', name: 'Google Chrome', connected: false, current: false, stays: true }, { browser: 'brave', name: 'Brave', connected: true, current: true, stays: true }, { browser: 'firefox', name: 'Firefox', connected: true, current: true, stays: false }] }),
  '/api/plugins': () => plugins, '/api/plugins/found': () => (process.env.PLUGINS === 'none' ? { plugins: [], problems: [], instruments: 0, layouts: 0, twice: 0 } : { plugins: vst, problems: [{ name: 'Downloaded', problem: 'macOS blocks it, because it was downloaded and Apple does not know its maker. "Open Anyway" in System Settings does not help with plugins. If you trust it, enter this in Terminal, then search again: xattr -dr com.apple.quarantine "/Library/Audio/Plug-Ins/VST3/Downloaded.vst3"' }, { name: 'Old Synth', problem: 'It is made for Intel Macs only. Its maker may have a version for Apple silicon.' }], instruments: 3, layouts: 104, twice: 5 }),
  '/api/now-playing': () => ({ apps: [{ id: 1, title: 'Night drive', artist: 'The Examples', album: 'Second take', art: '', kind: '', playing: true, sampleRate: 0, bitRate: 0, duration: 205, position: 61 }] }),
}
const POST = {
  '/api/plugins/search': () => plugins, '/api/plugins/window': () => plugins, '/api/plugins/use': (b) => putPlugin(b.chain, b.id), '/api/plugins/undo': (b) => putPlugin(b.chain, plugins[b.chain].undo?.id ?? '', true),
  '/api/plugins/switch': (b) => (plugins = { ...plugins, [b.chain]: { ...plugins[b.chain], on: b.on } }), '/api/plugins/channels': (b) => (plugins = { ...plugins, [b.chain]: { ...plugins[b.chain], first: b.first, count: b.count } }),
  '/api/listening': (b) => {
    if (b.device) listening = { ...listening, [b.mode]: { ...listening[b.mode], device: b.device, channel: b.channel ?? (b.device === listening[b.mode].device ? listening[b.mode].channel : 0) } }
    else if (b.mode !== listening.now) { keptEq[listening.now] = eq; listening[listening.now].label = eq.preset; listening = { ...listening, now: b.mode }; listening[b.mode] ??= { ...listening.loudspeakers, label: '' }; eq = keptEq[b.mode] ?? { ...eq, global: [], preset: '' } }
    return { listening, eq, preset: eq.preset, device: listening[listening.now].device }
  },
  '/api/eq': (b) => (eq = { ...eq, ...b, preset: b.label ?? '', bypass: b.on === undefined ? eq.bypass : !b.on }), '/api/eq/room': (b) => (eq.room = b), '/api/eq/room/bypass': (b) => { eq.room = { ...eq.room, on: !b.on }; return { bypass: b.on } }, '/api/eq/in': (b) => (eqIn = { ...eqIn, ...b }),
  '/api/eq/bypass': (b) => { eq.bypass = b.on; return { bypass: b.on } }, '/api/eq/in/bypass': (b) => { eqIn.bypass = b.on; return { bypass: b.on } },
  '/api/routing': (b) => (routing = merged(routing, b)), '/api/routing/in': (b) => (routingIn = merged(routingIn, b)), '/api/monitor': (b) => (monitor = { ...monitor, ...b }),
  '/api/window': (b) => (asked = b),
  '/api/mic-monitor': (b) => { mic.on = b.on; return GET['/api/mic-monitor']() },
  '/api/audio-settings': (b) => (audio = { ...audio, ...b }), '/api/feedback': (b) => (feedback = { ...feedback, ...b }),
  '/api/settings/ducking': (b) => (settings = { ...settings, ducking: b }), '/api/settings/autoprofiles': (b) => (settings = { ...settings, autoProfiles: b.enabled }),
  '/api/settings/remote': (b) => (settings = { ...settings, remote: b.remote ?? settings.remote, urls: (b.remote ?? settings.remote) ? [`http://192.0.2.10:${port}/?pair=sample`] : [] }),
  '/api/presets/save': (b) => { presets = [...new Set([...presets, b.name])].sort(); return { presets } }, '/api/presets/delete': (b) => { presets = presets.filter((p) => p !== b.name); return { presets } },
  '/api/presets/load': (b) => { eq = { ...eq, preset: b.name, bypass: false }; const { room, ...own } = eq; return { eq: own } }, '/api/scenes/load': (b) => { scene = b.name; return {} },
  '/api/scenes/save': (b) => { scenes = [...new Set([...scenes, b.name])]; scene = b.name; return { scenes, active: scene } }, '/api/scenes/delete': (b) => { scenes = scenes.filter((s) => s !== b.name); return { scenes, active: scene } },
  '/api/app-mixer/gain': (b) => { apps = apps.map((a) => (a.id === b.id ? { ...a, gain: b.gain } : a)); scene = ''; return {} },
  '/api/browser/tab-role': (b) => { tabs = tabs.map((t) => (t.id === b.tabId ? { ...t, role: b.role || undefined } : t)); return {} },
  '/api/browser/tab-command': (b) => { tabs = tabs.map((t) => (t.id !== b.tabId ? t : b.cmd === 'volume' ? { ...t, volume: b.value } : b.cmd === 'mute' ? { ...t, muted: !!b.value } : b.cmd === 'playpause' ? { ...t, playing: !t.playing } : t)); return {} },
}
// Measurements: put .vscm files into the folder given as MEASUREMENTS.
const files = new Map(), folder = process.env.MEASUREMENTS
if (folder) for (const f of fs.readdirSync(folder)) if (f.endsWith('.vscm')) files.set(f.slice(0, -5), fs.readFileSync(path.join(folder, f)))
let curves = [], rooms = {}
const headOf = (b) => { const end = b.indexOf(10, 6); return [JSON.parse(b.subarray(6, end)), b.subarray(end)] }
function measurements(what, query, raw) {
  const b = what && what !== '/file' ? JSON.parse(raw) : {}, name = b.name ?? query.get('name') ?? ''
  if (what === '') return { items: [...files].map(([n, f]) => ({ name: n, info: headOf(f)[0].info })), curves, rooms }
  if (what === '/file') { files.set(name, raw); return { name } }
  if (what === '/curves') return (curves = b.curves)
  if (what === '/room') return (rooms = { ...rooms, [b.output]: b.room })
  const f = files.get(name)
  if (what === '/info') { const [head, data] = headOf(f); files.set(name, Buffer.concat([Buffer.from(`VSCM1\n${JSON.stringify({ ...head, info: b.info })}`), data])) }
  if (what === '/rename') { files.delete(name); files.set(b.to, f); return { name: b.to } }
  if (what === '/delete') files.delete(name)
  return { name }
}
const token = process.env.PAIR ?? '', icons = process.env.ICONS ? JSON.parse(fs.readFileSync(process.env.ICONS)) : {}
if (token) {
  apps = apps.map((a) => ({ ...a, inUse: a.peak > 0, icon: icons[a.name] ?? a.icon }))
  settings = { ...settings, remote: true, local: false, name: 'Studio-Mac', platform: 'mac' }
  // As much of the loudspeakers as the app shows by itself.
  let speakers = { upmix: true, layout: '7', sub: true }
  GET['/api/speakers'] = () => ({ mode: listening.now, ...speakers }); POST['/api/speakers'] = (b) => { speakers = { ...speakers, ...b }; return GET['/api/speakers']() }
  const parts = { sound: () => eq, speakers: () => speakers, presets: () => presets, monitor: () => monitor, routing: () => routing, scenes: () => [scenes, scene], output: () => listening, apps: () => apps, tabs: () => tabs, settings: () => settings }
  GET['/api/changes'] = () => Object.fromEntries(Object.entries(parts).map(([k, f]) => [k, createHash('sha1').update(JSON.stringify(f())).digest('hex').slice(0, 12)]))
}
http.createServer((req, res) => {
  const { pathname: url, searchParams } = new URL(req.url, 'http://localhost')
  if (token && !(req.headers.cookie ?? '').split('; ').includes('vsc_pair=' + token)) {
    if (url === '/' && searchParams.get('pair') === token) { res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': `vsc_pair=${token}; Path=/; HttpOnly; SameSite=Strict` }); return res.end("<script>location.replace('/')</script>") }
    res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('This device is not paired. On the Mac, open VSC > Settings > Other devices and use the pairing link shown there.')
  }
  const json = (d) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d ?? {})) }
  if (url === '/api/measurements/file' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end(files.get(searchParams.get('name'))) }
  if (url.startsWith('/api/measurements')) {
    const all = []; req.on('data', (c) => all.push(c)).on('end', () => json(measurements(url.slice(17), searchParams, Buffer.concat(all))))
    return
  }
  if (url.startsWith('/api/')) {
    if (req.method !== 'POST') return json(GET[url]?.())
    let s = ''; req.on('data', (c) => { s += c }).on('end', () => json(POST[url]?.(JSON.parse(s || '{}'))))
    return
  }
  const file = path.join(root, url === '/' ? 'index.html' : url)
  if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); return res.end() }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' }); fs.createReadStream(file).pipe(res)
}).listen(port, '127.0.0.1', () => console.log(`Mock engine with ${root}: http://127.0.0.1:${port}`))
