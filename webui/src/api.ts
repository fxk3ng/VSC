// Talking to the engine.

export const NO_ANSWER = 'The VSC engine did not answer.', FAILED = 'That did not work.'

// A page that is being closed only gets out what is marked to outlive it.
let leaving = false
globalThis.addEventListener?.('pagehide', () => { leaving = true })     // the tests read files that use this without a page
globalThis.addEventListener?.('pageshow', () => { leaving = false })

export async function get<T = any>(url: string): Promise<T> {
  const r = await fetch(url).catch(() => null)
  if (!r) throw new Error(NO_ANSWER)
  if (!r.ok) throw new Error(FAILED)
  return r.json()
}

// The answer can carry an `error`, and beside it what is true now.
export async function post<T extends object = any>(url: string, body: unknown = {}): Promise<T & { error?: string }> {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: leaving }).catch(() => null)
  if (!r) throw new Error(NO_ANSWER)
  const d = await r.json().catch(() => ({}))
  return r.ok || d.error ? d : { ...d, error: FAILED }
}

// The lists of headphones and loudspeakers. A file that is not there is up to the caller.
export async function github(url: string): Promise<Response> {
  const r = await fetch(url).catch(() => null)
  if (!r) throw new Error('GitHub cannot be reached')
  if (r.status === 403 || r.status === 429) throw new Error('GitHub allows no more requests for now, try again in an hour')
  if (!r.ok && r.status !== 404) throw new Error(`GitHub answered ${r.status}`)
  return r
}

// Of many quick jobs with the same name only the last one runs, `ms` after it came.
// Jobs with different names do not touch each other. Leaving the page runs what waits.
export class Later {
  private waiting = new Map<string, { timer: number; job: () => void }>()
  constructor(private ms: number) { window.addEventListener('pagehide', () => this.flush()) }
  put(name: string, job: () => void) {
    window.clearTimeout(this.waiting.get(name)?.timer)
    this.waiting.set(name, { timer: window.setTimeout(() => { this.waiting.delete(name); job() }, this.ms), job })
  }
  flush() {
    for (const { timer, job } of [...this.waiting.values()]) { window.clearTimeout(timer); job() }
    this.waiting.clear()
  }
}
