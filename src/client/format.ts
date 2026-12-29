// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PriceSnapshotRow } from '../server/db'
import { steamBuyerPriceFromSeller, steamNetFromBuyerPrice } from '../shared/fees'

// The server's CSV import parses amounts the same way, so this lives in shared/.
import { eurosToCents, isZeroAmount } from '../shared/money'
export { eurosToCents }

/** Profit or loss as "+€4.10 (+33%)"; the percentage only when something was paid. */
export function formatPnl(cents: number, paidCents: number): string {
  const sign = cents < 0 ? '-' : '+'
  const pct = paidCents > 0 ? ` (${sign}${Math.round((Math.abs(cents) / paidCents) * 100)}%)` : ''
  return `${sign}${formatEuro(Math.abs(cents))}${pct}`
}

/** A typed purchase price in cents; unlike a sell ask, €0 is a price (drops, case openings). */
export function paidToCents(input: string): number | null {
  return isZeroAmount(input) ? 0 : eurosToCents(input)
}

/** A CSV file's text: UTF-8, else Windows-1252 (Excel's export on Windows), so € and ™ survive. */
export function decodeText(bytes: ArrayBuffer | Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

export interface StickerRef {
  name: string
  slot: number
}

/** One source's latest prices for an item, as the grid sends them. */
export type GridPrice = Omit<PriceSnapshotRow, 'id' | 'market_hash_name'>

export function formatEuro(cents: number | null | undefined): string {
  if (cents == null) return '—'
  return `€${(cents / 100).toFixed(2)}`
}

/** US dollars, for CSFloat prices (stored and sent in USD cents). */
export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

export function formatGridPrice(p: GridPrice | null | undefined): string {
  if (!p || p.lowest_cents == null) {
    // Steam returns a "0,00 €" placeholder for lowest_price when nothing is
    // actively listed even though the item still trades (median/volume are
    // real). A successful fetch with no lowest is "no listings", not "no
    // data" — surface that state instead of a bare dash.
    return p && p.had_error === 0 ? 'no listings' : '—'
  }
  return formatEuro(p.lowest_cents)
}

export function formatFloat(f: number | null | undefined): string {
  if (f == null) return '—'
  return f.toFixed(4)
}

export function parseStickers(raw: string | null | undefined): StickerRef[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw) as StickerRef[]
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

export function relTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  const h = Math.floor(s / 3600)
  if (h < 48) return `${h}h ago`
  const d = Math.floor(h / 24)
  return d < 14 ? `${d}d ago` : `${Math.floor(d / 7)}w ago`
}

export function formatAutoSyncMin(min: number): string {
  return min % 60 === 0 ? `Auto-sync every ${min / 60}h` : `Auto-sync every ${min}m`
}

export { wearOf } from '../shared/sold'

export function isStatTrak(name: string, hash: string): boolean {
  return /^StatTrak/i.test(name) || /^StatTrak/i.test(hash)
}

export function baseName(name: string): string {
  return name.replace(/^StatTrak\u2122?\s*/i, '').replace(/\s*\([^)]+\)$/, '').trim()
}

export function centsToEuros(cents: number): string {
  return (cents / 100).toFixed(2)
}

export interface QuickPrice {
  label: string
  /** The ask: what you type and what you receive. */
  cents: number
  /** What buyers will see for that ask, Steam's fee included. */
  buyerCents: number
  title: string
}

/**
 * Reference asks for the sell box, derived from the prices we already show.
 *
 * Every market number we display (floor, median, top buy) is what the *buyer*
 * pays, but the sell box takes what the *seller* asks — and Steam adds ~15% on
 * top of the ask. Typing the floor straight into the box would put you above
 * everyone instead of on the floor, so each chip converts through the same fee
 * math the server uses and returns the ask that lands on that buyer price,
 * with the buyer price it really lands on (not every buyer price is reachable).
 */
export function quickPrices(steam: GridPrice | null | undefined): QuickPrice[] {
  if (!steam || steam.provider !== 'steam') return []
  const chips: QuickPrice[] = []
  const add = (label: string, ask: number, reference: string) => {
    const buyerCents = steamBuyerPriceFromSeller(ask)
    chips.push({
      label,
      cents: ask,
      buyerCents,
      title: `${reference}. You receive ${formatEuro(ask)}; buyers see ${formatEuro(buyerCents)} with Steam's fee.`,
    })
  }
  const askFor = (buyerCents: number | null | undefined): number | null => {
    if (buyerCents == null || buyerCents <= 0) return null
    const ask = steamNetFromBuyerPrice(buyerCents)
    return ask > 0 ? ask : null
  }

  const floorAsk = askFor(steam.lowest_cents)
  if (floorAsk != null) {
    add('Match floor', floorAsk, `Floor is ${formatEuro(steam.lowest_cents)}`)
    add('Undercut', Math.max(1, floorAsk - 1), `One cent under the ${formatEuro(steam.lowest_cents)} floor`)
  }

  const medianAsk = askFor(steam.median_cents)
  if (medianAsk != null) add('At median', medianAsk, `24h median is ${formatEuro(steam.median_cents)}`)

  const buyAsk = askFor(steam.highest_buy_cents)
  if (buyAsk != null) add('At top buy', buyAsk, `Best standing buy order is ${formatEuro(steam.highest_buy_cents)}`)
  return chips
}

/** A duration as m:ss (or h:mm:ss), never negative: 42_000 → "0:42". */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

/** A moment on your own clock, day first whatever the browser's language: "27 Nov 2026, 14:05". */
export const formatMoment = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

/** How long until a locked item unlocks: "in 3 days", "in 5 h", "in 12 min", "any moment now". */
export function formatUnlock(iso: string, now = Date.now()): string {
  const min = Math.ceil((new Date(iso).getTime() - now) / 60_000)
  if (!(min > 0)) return 'any moment now'
  if (min < 60) return `in ${min} min`
  if (min < 48 * 60) return `in ${Math.ceil(min / 60)} h`
  return `in ${Math.ceil(min / 1440)} days`
}

export const CSFLOAT_OFF = 'CSFloat is off: set CSFLOAT_API_KEY to add its prices (see docs/deploy/operations.md).'

export function marketIcon(item: { icon_url: string }): string {
  return item.icon_url && `https://community.cloudflare.steamstatic.com/economy/image/${item.icon_url}`
}
