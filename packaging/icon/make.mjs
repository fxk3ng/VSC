// Makes all icon files from icon.mjs. Needs `npm ci` in webui, for its browser, and a Mac for the .icns.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { chromium } from '../../webui/node_modules/@playwright/test/index.mjs'
import { icon } from './icon.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url)), set = `${fs.mkdtempSync(`${os.tmpdir()}/vsc-icon-`)}/VSC.iconset`
fs.mkdirSync(set)
// What of the drawing is on the picture. A Mac wants all of it, with the margin; elsewhere it would look small.
const ALL = '0 0 1024 1024', CLOSE = '56 56 912 912', FULL = '96 96 832 832'
const cut = (svg, box) => svg.replace(`viewBox="${ALL}"`, `viewBox="${box}"`)
const files = [['VSCAppIcon.png', 1024, ALL], ['docs/images/icon.png', 256, CLOSE],
  ...[48, 64, 128, 256, 512].map((s) => [`packaging/linux/icons/${s}.png`, s, CLOSE]), ...[48, 128].map((s) => [`firefox-extension/icon-${s}.png`, s, FULL]),
  ...[16, 32, 128, 256, 512].flatMap((s) => [[`${set}/icon_${s}x${s}.png`, s, ALL], [`${set}/icon_${s}x${s}@2x.png`, 2 * s, ALL]])]

const browser = await chromium.launch(), page = await browser.newPage()
for (const [file, size, box] of files) {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${cut(icon({ small: size <= 64 }), box)}`)
  await page.screenshot({ path: file.startsWith('/') ? file : root + file, omitBackground: true })
}
await browser.close()
execFileSync('iconutil', ['-c', 'icns', set, '-o', `${root}packaging/icon/VSC.icns`])
fs.writeFileSync(`${root}webui/public/icon.svg`, cut(icon({ small: true }), FULL).replaceAll('\n', ''))
