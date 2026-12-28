import type { Route } from '@playwright/test'
import { infoFrom, pack } from '../src/library'
import type { Shot } from '../src/measure'

// The library of measurements as the engine keeps it, in memory: name -> file.
export type Files = Map<string, Buffer>
const split = (b: Buffer) => { const end = b.indexOf(10, 6); return { head: JSON.parse(b.subarray(6, end).toString()), data: b.subarray(end) } }
export const infoOf = (b: Buffer) => split(b).head.info
export function library(files: Files, state: { curves: any[]; rooms?: Record<string, any> } = { curves: [] }) {
  return async (route: Route, body: any): Promise<boolean> => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/measurements', ''), post = route.request().method() === 'POST'
    if (!url.pathname.startsWith('/api/measurements')) return false
    const json = (d: any, status = 200) => route.fulfill({ status, json: d }).then(() => true), gone = () => json({ error: 'This measurement is not there any more.' }, 404)
    const name = body?.name ?? url.searchParams.get('name') ?? '', file = files.get(name)
    if (path === '') return json({ items: [...files].map(([n, b]) => ({ name: n, info: infoOf(b) })), curves: state.curves, rooms: state.rooms ?? {} })
    if (path === '/file' && !post) return file ? route.fulfill({ body: file, contentType: 'application/octet-stream' }).then(() => true) : gone()
    if (path === '/file') {
      const clean = name.replace(/["#@,;:<>*^|?\\/]/g, '')
      if (files.has(clean) && !url.searchParams.has('replace')) return json({ error: 'There is a measurement with this name already.' }, 409)
      files.set(clean, route.request().postDataBuffer()!); return json({ name: clean })
    }
    if (path === '/curves') { state.curves = body.curves; return json(state.curves) }
    if (path === '/room') { state.rooms = { ...state.rooms, [body.output]: body.room }; return json(state.rooms) }
    if (!file) return gone()
    if (path === '/info') { const { head, data } = split(file); files.set(name, Buffer.concat([Buffer.from(`VSCM1\n${JSON.stringify({ ...head, info: body.info })}`), data])) }
    if (path === '/rename') { if (files.has(body.to)) return json({ error: 'There is a measurement with this name already.' }, 409); files.delete(name); files.set(body.to, file); return json({ name: body.to }) }
    if (path === '/delete') files.delete(name)
    return json({ name })
  }
}
// A file with these shots, all of them at the centre: left, right.
export const measurement = (shots: Shot[], info: object = {}) => Buffer.from(pack(infoFrom({ date: '2026-12-20T19:30:00.000Z', loudspeaker: 'Desk speakers', output: 'mon', places: ['0,0'], ...info }), Object.fromEntries(shots.map((s, i) => [`0,0:${i}`, s]))))
