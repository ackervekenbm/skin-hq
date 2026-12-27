// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Renders the README banner to docs/banner.png (860x300, at 2x) in the default
// Onyx theme, with the app icon from public/favicon.svg. Run `npm run banner`
// after changing the icon or the wording, then commit the PNG. No item data:
// the card shows the three steps, not a made-up listing.

import sharp from 'sharp'
import { mkdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const path = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url))

const BG = '#0b0d10'
const PANEL = '#131519'
const BORDER = '#262a33'
const TEXT = '#f2f3f5'
const MUTED = '#878d96'
const LIME = '#b9e233'
const FONT = "font-family=\"'Segoe UI', 'Helvetica Neue', Arial, 'Liberation Sans', sans-serif\""

const icon = (await readFile(path('public/favicon.svg'), 'utf8'))
  .replace('<svg ', '<svg x="56" y="64" width="72" height="72" ')

const steps = [
  ['1', 'Sync your CS2 inventory', 'from Steam, in the background'],
  ['2', 'Compare prices', 'Steam floor, buy orders, CSFloat'],
  ['3', 'Confirm on your phone', 'in the Steam Mobile app'],
]
const stepRows = steps
  .map(([n, title, sub], i) => {
    const y = 92 + i * 62
    return `
    <circle cx="528" cy="${y + 2}" r="15" fill="${LIME}"/>
    <text x="528" y="${y + 8}" text-anchor="middle" font-size="16" font-weight="700" fill="${BG}" ${FONT}>${n}</text>
    <text x="556" y="${y}" font-size="18" font-weight="600" fill="${TEXT}" ${FONT}>${title}</text>
    <text x="556" y="${y + 22}" font-size="14" fill="${MUTED}" ${FONT}>${sub}</text>`
  })
  .join('')

const banner = `<svg xmlns="http://www.w3.org/2000/svg" width="860" height="300" viewBox="0 0 860 300">
  <defs>
    <radialGradient id="glow" cx="0.2" cy="0.1" r="0.9">
      <stop offset="0" stop-color="#191c22"/>
      <stop offset="1" stop-color="${BG}"/>
    </radialGradient>
  </defs>
  <rect width="860" height="300" rx="24" fill="url(#glow)"/>
  ${icon}
  <text x="146" y="120" font-size="54" font-weight="700" fill="${TEXT}" letter-spacing="-1.5" ${FONT}>Skin<tspan fill="${LIME}">HQ</tspan></text>
  <text x="58" y="190" font-size="21" fill="${MUTED}" ${FONT}>Your CS2 inventory, priced and listed</text>
  <text x="58" y="218" font-size="21" fill="${MUTED}" ${FONT}>on the Steam Market, <tspan fill="${TEXT}" font-weight="600">from one screen</tspan>.</text>
  <rect x="490" y="50" width="320" height="200" rx="14" fill="${PANEL}" stroke="${BORDER}" stroke-width="1.5"/>${stepRows}
</svg>`

await mkdir(path('docs'), { recursive: true })
await sharp(Buffer.from(banner), { density: 144 }).png().toFile(path('docs/banner.png'))
console.log('generated: docs/banner.png')
