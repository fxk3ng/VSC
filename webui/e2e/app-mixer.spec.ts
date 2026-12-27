import { test, expect, type Page } from '@playwright/test'

async function mockApi(page: Page, appMixer: unknown, posted: any[] = [], live: { levels?: Record<string, number | null>; browsers?: unknown[] } = {}) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') {
      if (path === '/api/app-mixer/gain' || path === '/api/app-mixer/transport')
        posted.push({ path, ...route.request().postDataJSON() })
      return route.fulfill({ json: {} })
    }
    if (path === '/api/app-mixer') return route.fulfill({ json: appMixer })
    if (path === '/api/app-mixer/levels') return route.fulfill({ json: { levels: live.levels ?? {} } })
    if (path === '/api/browser/tabs') return route.fulfill({ json: { browsers: live.browsers ?? [] } })
    if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
    if (path === '/api/eq/in') return route.fulfill({ json: { global: [], channels: [[]], numChannels: 1, bypass: false } })
    if (path === '/api/output-devices') return route.fulfill({ json: { devices: [], current: '' } })
    if (path === '/api/input-devices') return route.fulfill({ json: { devices: [], current: '', active: false } })
    if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
    if (path.startsWith('/api/routing')) return route.fulfill({ json: {} })
    return route.fulfill({ json: { in: [], outMono: [], outL: [], outR: [] } })
  })
}

test.describe('Application mixer', () => {
  test('lists audio apps with names + meters', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 1, pid: 101, name: 'Firefox', icon: '', level: 0.3, gain: 1, transport: 'mediakey' },
      { id: 2, pid: 102, name: 'Spotify', icon: '', level: 0.6, gain: 1, transport: 'full' },
    ] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    // exact: the footer note also mentions these apps by name.
    await expect(page.getByText('Firefox', { exact: true })).toBeVisible()
    await expect(page.getByText('Spotify', { exact: true })).toBeVisible()
    // dB readouts render (negative dBFS for the two active apps).
    await expect(page.getByText(/-?\d+ dB/).first()).toBeVisible()
  })

  test('the knob can be grabbed in its middle', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain: 1, transport: 'full' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const b = (await page.locator('.track .fader').first().boundingBox())!
    const x = b.x + 7 + (b.width - 14) * 0.75, y = b.y + b.height / 2   // the knob at 0 dB
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 120, y, { steps: 6 })
    await page.mouse.up()
    await expect.poll(() => posted.filter((p) => p.path === '/api/app-mixer/gain').at(-1)?.gain ?? 1).toBeLessThan(0.8)
  })

  test('a fader posts the app gain', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain: 1, transport: 'full' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const fader = page.locator('input[type="range"]').first()
    await expect(fader).toBeVisible()
    await fader.fill('0.4')   // below unity (0.75) → attenuation
    await expect.poll(() => posted.at(-1)?.id).toBe(7)
    await expect.poll(() => posted.at(-1)?.gain).toBeLessThan(1)
  })

  test('a transport button posts play/pause for that app', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain: 1, transport: 'full' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await page.getByRole('button', { name: /^Play or pause/ }).click()
    await expect.poll(() => posted.at(-1)?.path).toBe('/api/app-mixer/transport')
    await expect.poll(() => posted.at(-1)?.cmd).toBe('playpause')
    await expect.poll(() => posted.at(-1)?.id).toBe(7)
  })

  test('a scriptable browser gets one play/pause button, not next/prev', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 3, pid: 303, name: 'Google Chrome', icon: '', level: 0.2, gain: 1, transport: 'playpause' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByRole('button', { name: /^Next track/ })).toHaveCount(0)   // no "next track" on the web
    await page.getByRole('button', { name: /^Play or pause/ }).click()
    await expect.poll(() => posted.at(-1)?.cmd).toBe('playpause')
    await expect.poll(() => posted.at(-1)?.id).toBe(3)
  })

  test('a browser with its JS bridge off offers mute, never a misleading media key', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 4, pid: 404, name: 'Google Chrome', icon: '', level: 0.2, gain: 1, transport: 'setup' },
    ] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByRole('button', { name: /^Play or pause/ })).toHaveCount(0)
    const mute = page.locator('button[title*="Allow JavaScript from Apple Events"]')
    await expect(mute).toBeVisible()
    await expect(mute).toHaveText('Mute')
  })

  test('an app with no transport path offers mute instead of dead buttons', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 9, pid: 900, name: 'Photos', icon: '', level: 0.1, gain: 1, transport: 'none' },
    ] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByRole('button', { name: 'Mute Photos' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Play or pause/ })).toHaveCount(0)
  })

  test('offers the Accessibility grant only when it is missing', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: false, apps: [
      { id: 1, pid: 101, name: 'Firefox', icon: '', level: 0.3, gain: 1, transport: 'none' },
    ] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByRole('button', { name: 'grant access' })).toBeVisible()
  })

  test('each browser gets its own tabs, addressed by browser + tab id', async ({ page }) => {
    const posted: any[] = []
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') {
        if (path === '/api/browser/tab-command') posted.push(route.request().postDataJSON())
        return route.fulfill({ json: {} })
      }
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 1, pid: 1, name: 'Firefox', icon: '', level: 0.1, gain: 1, transport: 'mediakey' },
        { id: 2, pid: 2, name: 'Google Chrome', icon: '', level: 0.2, gain: 1, transport: 'setup' },
      ] } })
      if (path === '/api/browser/tabs') return route.fulfill({ json: { browsers: [
        { browser: 'firefox', tabs: [{ id: 7, title: 'FF Radio', url: 'https://a', audible: true, muted: false, playing: true, volume: 1, icon: '' }] },
        // Same tab id as Firefox on purpose: ids only mean anything per browser.
        { browser: 'chrome',  tabs: [{ id: 7, title: 'YT Music', url: 'https://b', audible: true, muted: false, playing: true, volume: 1, icon: '' }] },
      ] } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByText('FF Radio')).toBeVisible()
    await expect(page.getByText('YT Music')).toBeVisible()

    // Both tabs are id 7, so the command must be routed by browser as well.
    await page.locator('[data-browser="chrome"][data-tab="7"]').getByRole('button', { name: /^Play or pause/ }).click()
    await expect.poll(() => posted.at(-1)?.browser).toBe('chrome')
    await expect.poll(() => posted.at(-1)?.tabId).toBe(7)

    await page.locator('[data-browser="firefox"][data-tab="7"]').getByRole('button', { name: /^Play or pause/ }).click()
    await expect.poll(() => posted.at(-1)?.browser).toBe('firefox')
  })

  test('a tab offers jump-to-tab, and it addresses the right browser', async ({ page }) => {
    const posted: any[] = []
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') {
        if (path === '/api/browser/tab-command') posted.push(route.request().postDataJSON())
        return route.fulfill({ json: {} })
      }
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 1, pid: 1, name: 'Firefox', icon: '', level: 0.1, gain: 1, transport: 'extension' },
      ] } })
      if (path === '/api/browser/tabs') return route.fulfill({ json: { browsers: [
        { browser: 'firefox', tabs: [{ id: 5, title: 'Buried Tab', url: 'https://a', audible: false, muted: false, playing: false, volume: 1, icon: '' }] },
      ] } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    // The tab title itself is the jump-to-tab control.
    await page.locator('[data-browser="firefox"][data-tab="5"]').getByRole('link', { name: 'Buried Tab' }).click()
    await expect.poll(() => posted.at(-1)?.cmd).toBe('activate')
    await expect.poll(() => posted.at(-1)?.browser).toBe('firefox')
    await expect.poll(() => posted.at(-1)?.tabId).toBe(5)
  })

  test('an unscriptable browser never gets a media key, only mute', async ({ page }) => {
    // Regression: Firefox used to fall back to a media key, which macOS delivers
    // to whatever is "now playing" — pressing it on Firefox started Chrome.
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 1, pid: 1, name: 'Firefox', icon: '', level: 0.1, gain: 1, transport: 'extension' },
    ] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByRole('button', { name: /^Play or pause/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Previous track/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Mute Firefox' })).toBeVisible()
  })

  test('clicking the app folds its tab list away', async ({ page }) => {
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') return route.fulfill({ json: {} })
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 1, pid: 1, name: 'Firefox', icon: '', level: 0.1, gain: 1, transport: 'extension' },
      ] } })
      if (path === '/api/browser/tabs') return route.fulfill({ json: { browsers: [
        { browser: 'firefox', tabs: [{ id: 5, title: 'A Tab', url: 'https://a', audible: true, muted: false, playing: true, volume: 1, icon: '' }] },
      ] } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const row = page.locator('[data-browser="firefox"][data-tab="5"]')
    await expect(row).toBeVisible()
    await page.getByText('Firefox', { exact: false }).first().click()
    await expect(row).toHaveCount(0)          // folded away
    await page.getByText('Firefox', { exact: false }).first().click()
    await expect(row).toBeVisible()           // and back
  })

  test('tab rows line up with the app rows they sit under', async ({ page }) => {
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') return route.fulfill({ json: {} })
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 1, pid: 1, name: 'Firefox', icon: '', level: 0.3, gain: 1, transport: 'extension' },
      ] } })
      if (path === '/api/browser/tabs') return route.fulfill({ json: { browsers: [
        { browser: 'firefox', tabs: [{ id: 5, title: 'A Tab', url: 'https://a', audible: true, muted: false, playing: true, volume: 1, icon: '' }] },
      ] } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()

    const app = await page.locator('input[type="range"]').first().boundingBox()
    const tab = await page.locator('[data-browser="firefox"] input[type="range"]').first().boundingBox()
    expect(app).not.toBeNull()
    expect(tab).not.toBeNull()
    // Same left edge and same width: the fader column must start at the same x
    // on an app row and on the tab rows nested under it.
    expect(Math.abs(app!.x - tab!.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(app!.width - tab!.width)).toBeLessThanOrEqual(1)

    // Both faders share one taper, so 0 dB must sit at the same position.
    const appMax = await page.locator('input[type="range"]').first().getAttribute('max')
    const tabMax = await page.locator('[data-browser="firefox"] input[type="range"]').first().getAttribute('max')
    expect(tabMax).toBe(appMax)
  })

  test('a player app shows its track, and only the format it really exposes', async ({ page }) => {
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') return route.fulfill({ json: {} })
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 10, pid: 10, name: 'Music', icon: '', level: 0.2, gain: 1, transport: 'full' },
        { id: 11, pid: 11, name: 'Spotify', icon: '', level: 0.2, gain: 1, transport: 'full' },
      ] } })
      if (path === '/api/now-playing') return route.fulfill({ json: { apps: [
        { id: 10, title: 'Praise the Lord', artist: 'A$AP Rocky', album: 'TESTING',
          art: '/api/now-playing/art?id=10&v=1', kind: 'MPEG audio file', playing: true,
          sampleRate: 44100, bitRate: 320, duration: 205, position: 25 },
        // Spotify exposes no format data at all — those chips must not appear.
        { id: 11, title: 'Majesty', artist: 'Apashe', album: 'Requiem', art: '', kind: '',
          playing: false, sampleRate: 0, bitRate: 0, duration: 268, position: 34 },
      ] } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()

    await expect(page.getByText('Praise the Lord')).toBeVisible()
    await expect(page.getByText('A$AP Rocky')).toBeVisible()
    await expect(page.getByText('TESTING')).toBeVisible()
    await expect(page.getByText('44.1 kHz')).toBeVisible()
    await expect(page.getByText('320 kbps')).toBeVisible()
    await expect(page.getByText('3:25')).toBeVisible()          // 205s

    // Spotify's track shows, but no invented format information.
    await expect(page.getByText('Majesty')).toBeVisible()
    await expect(page.getByText(/kbps/)).toHaveCount(1)         // only Music's

    // Clicking the app folds its track away, same as a browser's tabs.
    await page.getByTitle('Hide track info').first().click()
    await expect(page.getByText('Praise the Lord')).toHaveCount(0)
    await expect(page.getByText('Majesty')).toBeVisible()       // the other app is unaffected
  })

  test('typing a dB value sets the app gain', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain: 1, transport: 'full' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()

    const field = page.getByTitle(/Volume of Spotify in dB/)
    await expect(field).toHaveValue('0.0')          // unity reads as 0 dB

    // Typing alone must change nothing: partial input on the way to a value
    // would otherwise be applied, and heard.
    await field.fill('-6')
    await page.waitForTimeout(400)
    expect(posted.filter((x) => x.path === '/api/app-mixer/gain')).toHaveLength(0)
    await expect(field).toHaveValue('-6')           // and the field keeps what was typed

    await field.press('Enter')
    await expect.poll(() => posted.at(-1)?.id).toBe(7)
    // -6 dB is a linear gain of ~0.501.
    await expect.poll(() => posted.at(-1)?.gain).toBeGreaterThan(0.48)
    await expect.poll(() => posted.at(-1)?.gain).toBeLessThan(0.52)

    // The fader must follow the typed value, not stay where it was.
    const fader = page.locator('input[type="range"]').first()
    await expect.poll(async () => Number(await fader.inputValue())).toBeLessThan(0.75)
  })

  test('a tab dB field cannot be pushed above 0 dB', async ({ page }) => {
    const posted: any[] = []
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') {
        if (path === '/api/browser/tab-command') posted.push(route.request().postDataJSON())
        return route.fulfill({ json: {} })
      }
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 1, pid: 1, name: 'Firefox', icon: '', level: 0.1, gain: 1, transport: 'extension' },
      ] } })
      if (path === '/api/browser/tabs') return route.fulfill({ json: { browsers: [
        { browser: 'firefox', tabs: [{ id: 5, title: 'T', url: 'https://a', audible: true, muted: false, playing: true, volume: 1, icon: '' }] },
      ] } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()

    const field = page.getByTitle(/Tab volume in dB/)
    await field.fill('-12')
    await field.press('Enter')
    await expect.poll(() => posted.at(-1)?.cmd).toBe('volume')
    await expect.poll(() => posted.at(-1)?.value).toBeLessThan(0.3)

    // Browsers cannot amplify a tab, so a boost must clamp rather than be faked.
    await field.fill('6')
    await field.press('Enter')
    await expect.poll(() => posted.at(-1)?.value).toBe(1)
  })

  test('clicking away commits a typed dB value, Escape abandons it', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain: 1, transport: 'full' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const field = page.getByTitle(/Volume of Spotify in dB/)

    // Losing focus commits, the same as pressing Enter.
    await field.fill('-20')
    await field.blur()
    await expect.poll(() => posted.at(-1)?.gain).toBeLessThan(0.2)

    const count = posted.length
    await field.fill('-40')
    await field.press('Escape')
    await page.waitForTimeout(300)
    expect(posted).toHaveLength(count)              // abandoned, nothing sent
  })

  test('ducking: apps and tabs are made master, slave or neither in their row', async ({ page }) => {
    const duck: any[] = [], roles: any[] = []
    let ducking: any = { enabled: false, db: 20, attackMs: 80, releaseMs: 400, triggers: [] }   // as saved by an older version
    const tab = (id: number, title: string) => ({ id, title, url: 'https://x/' + id, icon: '', audible: true, muted: false, playing: true, volume: 1, role: roles.filter((r) => r.tabId === id).at(-1)?.role || undefined })
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname, post = route.request().method() === 'POST'
      if (post && path === '/api/settings/ducking') { duck.push(ducking = route.request().postDataJSON()); return route.fulfill({ json: { ducking } }) }
      if (post && path === '/api/browser/tab-role') { roles.push(route.request().postDataJSON()); return route.fulfill({ json: {} }) }
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 1, pid: 1, name: 'Discord', bundleId: 'com.hnc.Discord', icon: '', level: 0.2, gain: 1, transport: 'none' },
        { id: 2, pid: 2, name: 'Google Chrome', bundleId: 'com.google.Chrome', icon: '', level: 0.2, gain: 1, transport: 'extension' },
        { id: 3, pid: 3, name: 'Firefox', bundleId: 'org.mozilla.firefox', icon: '', level: 0.2, gain: 1, transport: 'extension' },
      ] } })
      if (path === '/api/browser/tabs') return route.fulfill({ json: { browsers: [{ browser: 'chrome', current: true, tabs: [tab(5, 'Meeting'), tab(6, 'Music')] }, { browser: 'firefox', current: false, tabs: [tab(5, 'Old add-on')] }] } })
      if (path === '/api/settings') return route.fulfill({ json: { remote: false, ip: '', port: 8777, urls: [], ducking } })
      return route.fulfill({ json: path === '/api/eq' ? { global: [], channels: [[], []], numChannels: 2 } : {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const btn = (role: string, name: string) => page.getByRole('button', { name: `${role}: ${name}`, exact: true })

    // Everything starts as a slave, as before. Naming a master switches ducking on.
    await expect(btn('Slave', 'Discord')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByLabel('Ducking in dB')).toHaveCount(0)
    await btn('Master', 'Discord').click()
    await expect.poll(() => duck.at(-1)).toMatchObject({ enabled: true, triggers: ['com.hnc.Discord'], exempt: [] })
    await expect(btn('Slave', 'Discord')).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByLabel('Ducking in dB')).toHaveValue('20')

    // Pressing the lit button again: neither. Tabs follow their browser.
    await btn('Slave', 'Google Chrome').click()
    await expect.poll(() => duck.at(-1)?.exempt).toEqual(['com.google.Chrome'])
    await expect(btn('Slave', 'Meeting')).toHaveAttribute('aria-pressed', 'false')
    await btn('Slave', 'Google Chrome').click()
    await expect(btn('Slave', 'Meeting')).toHaveAttribute('aria-pressed', 'true')

    // A tab of its own, and back to following the browser.
    await btn('Master', 'Meeting').click()
    await expect.poll(() => roles.at(-1)).toEqual({ browser: 'chrome', tabId: 5, role: 'master' })
    await expect(btn('Master', 'Meeting')).toHaveAttribute('aria-pressed', 'true')
    await expect(btn('Slave', 'Music')).toHaveAttribute('aria-pressed', 'true')
    await btn('Slave', 'Meeting').click()
    await expect.poll(() => roles.at(-1)?.role).toBe('')

    await expect(btn('Master', 'Old add-on')).toBeDisabled()
  })

  test('browser plugin: the button installs, explains the rest, and turns green by itself', async ({ page }) => {
    const asked: string[] = []
    let chrome = { connected: true, current: false }   // an old plugin is running
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/api/browser/plugin/install') { asked.push(route.request().postDataJSON().browser); return route.fulfill({ json: {} }) }
      if (path === '/api/browser/plugin') return route.fulfill({ json: { browsers: [{ browser: 'chrome', name: 'Google Chrome', stays: true, ...chrome }, { browser: 'firefox', name: 'Firefox', connected: false, current: false, stays: false }] } })
      if (path === '/api/settings') return route.fulfill({ json: { local: true, urls: [] } })
      if (path === '/api/audio-settings') return route.fulfill({ json: { sampleRate: 48000, bufferSize: 256, sampleRates: [48000], bufferSizes: [256] } })
      return route.fulfill({ json: path === '/api/eq' ? { global: [], channels: [[], []], numChannels: 2 } : {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: /Settings/ }).click()
    await page.getByRole('button', { name: 'Update the plugin in Google Chrome' }).click()
    await expect.poll(() => asked).toEqual(['chrome'])
    await expect(page.getByText('remove the old')).toBeVisible()
    await expect(page.getByText('Drag the folder')).toBeVisible()
    chrome = { connected: true, current: true }
    await expect(page.getByText('Installed and connected')).toBeVisible()
    await expect(page.getByText('Drag the folder')).toHaveCount(0)
    await page.getByRole('button', { name: 'Install the plugin in Firefox' }).click()
    await expect(page.getByText('until you quit Firefox')).toBeVisible()
  })

  test('scenes: save posts the name, and a scene chip recalls it', async ({ page }) => {
    const posted: any[] = []
    let scenes: string[] = []
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') {
        if (path === '/api/scenes/save') { scenes = ['Gaming']; posted.push({ path, ...route.request().postDataJSON() }) }
        if (path === '/api/scenes/load') posted.push({ path, ...route.request().postDataJSON() })
        return route.fulfill({ json: { scenes, active: 'Gaming' } })
      }
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [
        { id: 1, pid: 1, name: 'Spotify', bundleId: 'com.spotify.client', icon: '', level: 0.2, gain: 1, transport: 'full' },
      ] } })
      if (path === '/api/scenes') return route.fulfill({ json: { scenes, active: scenes.length ? 'Gaming' : '' } })
      if (path === '/api/settings') return route.fulfill({ json: { remote: false, ip: '', port: 8777, urls: [], ducking: { enabled: false, db: 20, attackMs: 80, releaseMs: 400, triggers: [] } } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()

    await page.getByPlaceholder('Save volumes as…').fill('Gaming')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => posted.at(-1)?.name).toBe('Gaming')
    // The saved scene appears as a button and is marked as the active one.
    const chip = page.getByRole('button', { name: 'Gaming', exact: true })
    await expect(chip).toBeVisible()
    await expect(chip).toHaveAttribute('aria-pressed', 'true')
    await chip.click()
    await expect.poll(() => posted.at(-1)?.path).toBe('/api/scenes/load')
    await expect.poll(() => posted.at(-1)?.name).toBe('Gaming')
  })

  test('feedback: warning banner shows when active, toggle posts enable', async ({ page }) => {
    const posted: any[] = []
    let fb = { enabled: true, active: true, frequency: 3200, reductionDb: -6 }
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') {
        if (path === '/api/feedback') { const b = route.request().postDataJSON(); posted.push(b); fb = { ...fb, enabled: b.enabled } }
        return route.fulfill({ json: { enabled: fb.enabled, active: fb.active } })
      }
      if (path === '/api/feedback') return route.fulfill({ json: fb })
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [] } })
      if (path === '/api/settings') return route.fulfill({ json: { remote: false, ip: '', port: 8777, urls: [], ducking: { enabled: false, db: 20, attackMs: 80, releaseMs: 400, triggers: [] } } })
      if (path === '/api/audio-settings') return route.fulfill({ json: { sampleRate: 48000, bufferSize: 256, sampleRates: [48000], bufferSizes: [256] } })
      if (path === '/api/output-devices') return route.fulfill({ json: { devices: [], current: '' } })
      if (path === '/api/input-devices') return route.fulfill({ json: { devices: [], current: '', active: false } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    // The alert banner appears with the detected frequency.
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(page.getByRole('alert')).toContainText(/Feedback detected/)
    await expect(page.getByRole('alert')).toContainText(/3\.2 kHz/)

    // The Settings toggle turns protection off.
    await page.getByRole('button', { name: /Settings/ }).click()
    await page.locator('label[title^="Detects acoustic feedback"]').locator('input').uncheck()
    await expect.poll(() => posted.at(-1)?.enabled).toBe(false)
  })

  test('auto-profiles toggle posts the new state', async ({ page }) => {
    const posted: any[] = []
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') {
        if (path === '/api/settings/autoprofiles') posted.push(route.request().postDataJSON())
        return route.fulfill({ json: { remote: false, ip: '', port: 8777, urls: [], autoProfiles: route.request().postDataJSON().enabled } })
      }
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [] } })
      if (path === '/api/settings') return route.fulfill({ json: { remote: false, ip: '', port: 8777, urls: [], autoProfiles: true, ducking: { enabled: false, db: 20, attackMs: 80, releaseMs: 400, triggers: [] } } })
      if (path === '/api/feedback') return route.fulfill({ json: { enabled: true, active: false, frequency: 0, reductionDb: 0 } })
      if (path === '/api/audio-settings') return route.fulfill({ json: { sampleRate: 48000, bufferSize: 256, sampleRates: [48000], bufferSizes: [256] } })
      if (path === '/api/output-devices') return route.fulfill({ json: { devices: [], current: '' } })
      if (path === '/api/input-devices') return route.fulfill({ json: { devices: [], current: '', active: false } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.getByRole('button', { name: /Settings/ }).click()
    await page.locator('label[title^="Remember EQ and per-app levels"]').locator('input').uncheck()
    await expect.poll(() => posted.at(-1)?.enabled).toBe(false)
  })

  test('the active preset indicator reflects the loaded output profile', async ({ page }) => {
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') return route.fulfill({ json: {} })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false, preset: 'DT 770 (rtings)' } })
      if (path === '/api/output-profile') return route.fulfill({ json: { device: 'dev-A', preset: 'DT 770 (rtings)', autoProfiles: true } })
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [] } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    // EQ view is default; the signal chain shows what is in use on this output.
    await expect(page.getByRole('list', { name: 'Signal chain' })).toContainText('DT 770 (rtings)')
  })

  test('monitor Mono/Dim/Mute buttons post their state', async ({ page }) => {
    const posted: any[] = []
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (route.request().method() === 'POST') {
        if (path === '/api/monitor') posted.push(route.request().postDataJSON())
        return route.fulfill({ json: { mono: false, dim: false, mute: false, ...(posted.at(-1) ?? {}) } })
      }
      if (path === '/api/monitor') return route.fulfill({ json: { mono: false, dim: false, mute: false } })
      if (path === '/api/app-mixer') return route.fulfill({ json: { available: true, accessibility: true, apps: [] } })
      if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2, bypass: false } })
      if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
      return route.fulfill({ json: {} })
    })
    await page.goto('/')
    await page.locator('button[title="Mute the output"]').click()
    await expect.poll(() => posted.at(-1)?.mute).toBe(true)
    await page.locator('button[title^="Play both channels as one"]').click()
    await expect.poll(() => posted.at(-1)?.mono).toBe(true)
    await page.locator('button[title="Turn the output down by 20 dB"]').click()
    await expect.poll(() => posted.at(-1)?.dim).toBe(true)
  })

  test('the signal chain belongs to the EQ view, not to every view', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [] })
    await page.goto('/')
    const presetInput = page.getByRole('list', { name: 'Signal chain' })
    await expect(presetInput).toBeVisible()            // EQ is the default view
    // One view switch each way. Chaining EQ -> Apps -> Routing -> EQ in a single
    // test raced the click against a re-render and timed out intermittently;
    // Routing is covered separately below on a fresh page.
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(presetInput).toHaveCount(0)
    await expect(page.getByText(/No app is playing audio/)).toBeVisible()

    await page.getByRole('button', { name: 'EQ', exact: true }).click()
    await expect(presetInput).toBeVisible()
  })

  test('it is absent from the Routing view too', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Routing' }).click()
    await expect(page.getByRole('list', { name: 'Signal chain' })).toHaveCount(0)
  })

  test('shows a permission hint when the tap API is unavailable', async ({ page }) => {
    await mockApi(page, { available: false, accessibility: false, apps: [] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByText(/macOS 14\.4/)).toBeVisible()
    await expect(page.getByText(/audio-recording permission/)).toBeVisible()
  })

  test('mute remembers the volume and brings it back', async ({ page }) => {
    let gain = 0.5
    const app = () => ({ available: true, accessibility: true, apps: [{ id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain, transport: 'none' }] })
    await mockApi(page, {})
    await page.route('**/api/app-mixer', (r) => r.fulfill({ json: app() }))
    await page.route('**/api/app-mixer/gain', (r) => { gain = r.request().postDataJSON().gain; return r.fulfill({ json: {} }) })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const mute = page.getByRole('button', { name: 'Mute Spotify' })
    await mute.click()
    await expect.poll(() => gain).toBe(0)
    await expect(mute).toHaveAttribute('aria-pressed', 'true')
    await mute.click()
    await expect.poll(() => gain).toBe(0.5)
  })

  test('the volume moves in dB steps by keyboard', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain: 1, transport: 'none' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await page.getByRole('slider', { name: 'Spotify volume' }).focus()
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => posted.at(-1)?.gain).toBeCloseTo(0.891, 2)      // -1 dB
  })

  test('the level bar shows the level the engine reports', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', gain: 1, transport: 'none' },
      { id: 8, pid: 800, name: 'Photos', icon: '', gain: 1, transport: 'none' },
    ] }, [], { levels: { 7: 1, 8: 0 } })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    // A dark cover hides the part above the level: 0 dBFS leaves a quarter of it
    // (0 dB sits at 75 % of the fader's travel), silence leaves all of it.
    const covers = page.locator('[data-meter="app"] i')
    await expect.poll(() => covers.nth(0).evaluate((e: HTMLElement) => e.style.transform)).toBe('scaleX(0.25)')
    await expect.poll(() => covers.nth(1).evaluate((e: HTMLElement) => e.style.transform)).toBe('scaleX(1)')
    await expect(page.locator('.level').nth(0)).toHaveText('0.0 dB')
    await expect(page.locator('.level').nth(1)).toHaveText('silent')
  })

  const app = (id: number, name: string, inUse: boolean, transport = 'none') => ({ id, pid: id, name, bundleId: `x.${id}`, icon: '', gain: 1, inUse, transport })
  const tab = (id: number, title: string, inUse: boolean, more = {}) => ({ id, title, url: 'https://x', icon: '', audible: inUse, playing: inUse, muted: false, volume: 1, inUse, ...more })
  const names = (page: Page) => page.locator('.rows .app .name').allTextContents()

  test('every tab has its own meter, and says so if its level is not known', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [app(5, 'Google Chrome', true)] }, [],
      { levels: { 5: 0.5, 'chrome:11': 0.5, 'chrome:12': 0.1, 'chrome:13': null },
        browsers: [{ browser: 'chrome', current: true, roles: true, tabs: [tab(11, 'Music', true), tab(12, 'Radio', true), tab(13, 'Protected', true)] }] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const level = (id: number) => page.locator(`[data-tab="${id}"] .level`)
    await expect(level(11)).toHaveText('−6.0 dB')
    await expect(level(12)).toHaveText('−20.0 dB')
    await expect(level(13)).toHaveText('playing')
    await expect(level(13)).toHaveAttribute('title', /does not let its level be measured/)
    const cover = (sel: string) => page.locator(`${sel} [data-meter] i`).evaluate((e: HTMLElement) => +/[\d.]+/.exec(e.style.transform)![0])
    expect(await cover('[data-tab="11"]')).toBe(await cover('.app:not(.tab)'))
    expect(await cover('[data-tab="12"]')).toBeGreaterThan(await cover('[data-tab="11"]'))
  })

  test('meters move with every picture, not with every answer of the engine', async ({ page }) => {
    const live = { levels: { 7: 1 } as Record<string, number> }
    await mockApi(page, { available: true, accessibility: true, apps: [app(7, 'Spotify', true)] }, [], live)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const cover = page.locator('[data-meter="app"] i')
    await expect.poll(() => cover.evaluate((e: HTMLElement) => e.style.transform)).toBe('scaleX(0.25)')
    // One single change of the level: the bar has to get there in many small steps.
    const seen = cover.evaluate((e: HTMLElement) => new Promise<string[]>((done) => {
      const all: string[] = [], t0 = performance.now()
      const f = () => { if (all.at(-1) !== e.style.transform) all.push(e.style.transform); if (performance.now() - t0 < 900) requestAnimationFrame(f); else done(all) }
      f()
    }))
    live.levels = { 7: 0.1 }
    const steps = (await seen).map((s) => +/[\d.]+/.exec(s)![0])
    expect(steps.length).toBeGreaterThan(8)
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeGreaterThan(steps[i - 1])
  })

  test('only what plays is listed, the rest on request', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [app(3, 'Zulip', false), app(5, 'Google Chrome', true), app(6, 'Firefox', false)] }, [],
      { browsers: [{ browser: 'chrome', current: true, roles: true, tabs: [tab(11, 'Article with a silent video', false, { playing: true }), tab(12, 'Radio', true)] }] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect.poll(() => names(page)).toEqual(['Google Chrome', 'Radio'])
    await page.getByRole('button', { name: 'Show silent apps and tabs (3)' }).click()
    await expect.poll(() => names(page)).toEqual(['Google Chrome', 'Radio', 'Article with a silent video', 'Zulip', 'Firefox'])
    await page.getByRole('button', { name: 'Hide silent apps and tabs (3)' }).click()
    await expect.poll(() => names(page)).toEqual(['Google Chrome', 'Radio'])
  })

  test('rows keep their place, and none leaves under the pointer', async ({ page }) => {
    const mixer = { available: true, accessibility: true, apps: [app(3, 'Zulip', false), app(5, 'Spotify', true), app(9, 'Music', true)] }
    await mockApi(page, mixer)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect.poll(() => names(page)).toEqual(['Spotify', 'Music'])
    mixer.apps = [app(3, 'Zulip', true), app(5, 'Spotify', true), app(9, 'Music', true)]      // the engine has it first
    await expect.poll(() => names(page)).toEqual(['Spotify', 'Music', 'Zulip'])
    await page.locator('.rows .app').nth(1).hover()
    mixer.apps = [app(3, 'Zulip', true), app(5, 'Spotify', false), app(9, 'Music', true)]
    await page.waitForTimeout(1200)
    expect(await names(page)).toEqual(['Spotify', 'Music', 'Zulip'])
    await page.mouse.move(5, 5)
    await expect.poll(() => names(page)).toEqual(['Music', 'Zulip'])
  })

  test('with nothing playing, the silent ones can still be reached', async ({ page }) => {
    await mockApi(page, { available: true, accessibility: true, apps: [app(3, 'Zulip', false)] })
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    await expect(page.getByText('No app is playing audio right now.')).toBeVisible()
    await page.getByRole('button', { name: 'Show silent apps and tabs (1)' }).click()
    await expect(page.getByLabel('Zulip volume')).toBeVisible()
  })

  test('a dB field takes a decimal comma, and an emptied field changes nothing', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, { available: true, accessibility: true, apps: [
      { id: 7, pid: 700, name: 'Spotify', icon: '', level: 0.4, gain: 1, transport: 'none' },
    ] }, posted)
    await page.goto('/')
    await page.getByRole('button', { name: 'Apps' }).click()
    const field = page.getByTitle('Volume of Spotify in dB')
    await field.fill('')
    await field.press('Enter')
    await page.waitForTimeout(200)
    expect(posted).toHaveLength(0)
    await field.fill('-6,5')
    await field.press('Enter')
    await expect.poll(() => posted.at(-1)?.gain).toBeCloseTo(0.473, 3)
  })
})
