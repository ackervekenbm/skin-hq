// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Regenerates the README screenshots in docs/screenshots/ from a made-up inventory
// (scripts/seed-demo.ts), in a temporary data folder of its own.
//
//   npm run build
//   npm i --no-save playwright && npx playwright install chromium
//   node scripts/screenshots.mjs
//
// Playwright is not a dependency on purpose: only this script and the banner need it.
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const { chromium } = await import('playwright').catch(() => {
  console.error('Needs Playwright: npm i --no-save playwright && npx playwright install chromium')
  process.exit(1)
})

const PORT = 3995
const APP = `http://localhost:${PORT}`
const OUT = resolve('docs/screenshots')
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
const DESKTOP = { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 }
// [file, device, style, what to open first]
const SHOTS = [
  ['inventory-desktop', DESKTOP, 'onyx'],
  ['inventory-phone', PHONE, 'onyx'],
  ['item-phone', PHONE, 'ember', (page) => page.getByRole('button', { name: 'Sell', exact: true }).nth(1).click()],
  ['ledger-phone', PHONE, 'dusk', (page) => page.getByText('Buys & sales').first().click()],
]
// Our own drawing: the real icons are Valve's artwork.
const icon = (tint) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 200"><g fill="#${tint}"><path d="M18 92h64l14-14h118l10 12h112v14H226l-8 14h-34l-12 44h-30l8-44h-26l-34 30H18z"/><path d="M150 62h52v10h-52z"/></g><path d="M100 88h104" stroke="#fff" stroke-opacity=".45" stroke-width="6"/></svg>`

const data = await mkdtemp(join(tmpdir(), 'skin-hq-demo-'))
// No Steam session, a fake CSFloat key (only to show its prices) and no polling or sync, so nothing is asked of either.
const env = { PATH: process.env.PATH, PORT: String(PORT), DATA_DIR: data, CSFLOAT_API_KEY: 'demo', SKINHQ_CSFLOAT_POLL_MIN: '0', SYNC_INTERVAL_MIN: '0', SKINHQ_SESSION_KEY: '0'.repeat(64) }
execFileSync('npx', ['tsx', 'scripts/seed-demo.ts'], { env, stdio: 'inherit' })
const server = spawn('node', ['dist-server/index.js'], { env, stdio: 'inherit' })

try {
  for (let i = 0; !(await fetch(`${APP}/api/health`).catch(() => null))?.ok; i++) {
    if (i === 50 || server.exitCode !== null) throw new Error('The app did not start. Run npm run build first.')
    await new Promise((done) => setTimeout(done, 200))
  }
  const signedOut = await (await fetch(`${APP}/api/auth/status`)).json()
  await mkdir(OUT, { recursive: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  for (const [name, device, theme, open] of SHOTS) {
    const page = await browser.newPage({ ...device, reducedMotion: 'reduce' })
    page.on('pageerror', (error) => console.error('page error:', error.message))
    await page.addInitScript((id) => localStorage.setItem('skin-hq-theme', id), theme)
    // Only the page thinks it is signed in; the server has no session.
    await page.route('**/api/auth/status', (route) =>
      route.fulfill({ json: { ...signedOut, loggedIn: true, steamid: '76561190000000000', accountName: 'demo', session: { state: 'valid', checkedAt: new Date().toISOString() } } }))
    await page.route('https://community.cloudflare.steamstatic.com/**', (route) =>
      route.fulfill({ contentType: 'image/svg+xml', body: icon(/demo-(\w+)/.exec(route.request().url())?.[1] ?? '888888') }))
    await page.goto(APP, { waitUntil: 'networkidle' })
    await open?.(page)
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(OUT, `${name}.png`) })
    console.log('wrote', `${name}.png`)
    await page.close()
  }
  await browser.close()
} finally {
  server.kill()
  await rm(data, { recursive: true, force: true })
}
