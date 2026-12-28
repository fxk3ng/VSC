// Talking to the engine.

export const NO_ANSWER = 'The VSC engine did not answer.', FAILED = 'That did not work.', NOT_PAIRED = 'This device is not paired any more.'

// A page that is being closed only gets out what is marked to outlive it.
let leaving = false
globalThis.addEventListener?.('pagehide', () => { leaving = true })     // the tests read files that use this without a page
globalThis.addEventListener?.('pageshow', () => { leaving = false })

// An answer that never comes, such as after leaving the Wi-Fi, must not hold up the ones after it.
// Opening an output or a plugin can take long, a fader cannot.
export const QUICKLY = 6000
const SLOWLY = 40000
export const inTime = (ms = QUICKLY) => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal }

export async function get<T = any>(url: string): Promise<T> {
  const r = await fetch(url, { signal: inTime() }).catch(() => null)
  if (!r) throw new Error(NO_ANSWER)
  if (!r.ok) throw new Error(r.status === 401 ? NOT_PAIRED : FAILED)
  return r.json()
}

// The answer can carry an `error`, and beside it what is true now.
export async function post<T extends object = any>(url: string, body: unknown = {}, patience = SLOWLY): Promise<T & { error?: string }> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: leaving, signal: inTime(patience) }).catch(() => null)
  if (!r) throw new Error(NO_ANSWER)
  const d = await r.json().catch(() => ({}))
  return r.ok || d.error ? d : { ...d, error: r.status === 401 ? NOT_PAIRED : FAILED }
}

// The lists of headphones and loudspeakers. A file that is not there is up to the caller.
export async function github(url: string): Promise<Response> {
  const r = await fetch(url).catch(() => null)
  if (!r) throw new Error('GitHub cannot be reached')
  if (r.status === 403 || r.status === 429) throw new Error('GitHub allows no more requests for now, try again in an hour')
  if (!r.ok && r.status !== 404) throw new Error(`GitHub answered ${r.status}`)
  return r
}

// Of many quick jobs with the same name one runs every `ms`, always the newest, so that what is
// dragged is heard on the way. The next one waits for the answer of the last: over a network they
// could otherwise arrive in another order. Leaving the page runs what waits.
export class Later {
  private waiting = new Map<string, () => unknown>()
  private running = new Set<string>()
  constructor(private ms: number) { window.addEventListener('pagehide', () => this.flush()) }
  put(name: string, job: () => unknown) {
    this.waiting.set(name, job)
    if (!this.running.has(name)) { this.running.add(name); this.next(name) }
  }
  private next(name: string) {
    window.setTimeout(async () => {
      const job = this.waiting.get(name)
      if (!job) { this.running.delete(name); return }
      this.waiting.delete(name)
      try { await job() } catch { /* reported by the job */ }
      if (this.waiting.has(name)) this.next(name)
      else this.running.delete(name)
    }, this.ms)
  }
  flush() { for (const [name, job] of [...this.waiting]) { this.waiting.delete(name); job() } }
}
