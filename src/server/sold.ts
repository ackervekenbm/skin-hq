// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// The "recently sold" reference: what an item actually sold for, per venue.
// CSFloat publishes individual sales with their float, so its reference is a
// weighted median where sales close to your float and recent sales count most.
// Steam only has a 24 h median over all floats, so its reference is the
// volume-weighted median of the stored daily medians of the last 7 days.

import { getItem, listSales, steamDailyMedians, type ItemRow, type SaleRow, type SteamDay } from './db'
import { providers } from './price'
import { wearBand, type Confidence, type SoldReference, type SoldView } from '../shared/sold'

const DAY_MS = 86_400_000
const WINDOW_DAYS = 90
const HALF_LIFE_DAYS = 14
// Spread of the float weight as a share of the wear band's width: 0.04 away in Field-Tested weighs ~½.
const FLOAT_SPREAD = 0.15
// So a lone far-float sale still gives a (low-confidence) number instead of none.
const MIN_FLOAT_WEIGHT = 0.01
const STEAM_DAYS = 7
const RECENT = 20

/** Items whose sales are worth fetching: a real float in a wear band (not charms, vanilla knives, cases). */
export function isSalesCandidate(item: Pick<ItemRow, 'market_hash_name' | 'own_float'>): boolean {
  return (item.own_float ?? 0) > 0 && wearBand(item.market_hash_name) != null
}

/** Lower weighted median: the first price where the cumulative weight reaches half (two equal weights: the cheaper). */
function weightedMedian(points: Array<{ price: number; w: number }>): number {
  const sorted = [...points].sort((a, b) => a.price - b.price)
  const half = sorted.reduce((sum, p) => sum + p.w, 0) / 2
  let cum = 0
  // Summed in the same order as `half`, so the last point always qualifies.
  return sorted.find((p) => (cum += p.w) >= half)!.price
}

// Two decimals, so a lone far-float sale doesn't read as 0.
const round2 = (x: number): number => Math.round(x * 100) / 100

/** A sale with its date parsed once (`t`, ms), for the grid's many lookups. */
type Sale = Pick<SaleRow, 'sold_at' | 'price_cents' | 'float_value'> & { t?: number }

/**
 * CSFloat's reference for one item from its sales (all of the same hash, so
 * the same wear band and StatTrak status). Weight per sale = recency (half-life
 * 14 days) × float closeness; confidence from the summed weights, so sales far
 * from your float or long ago count as less than one comparable sale.
 */
export function floatWeightedReference(
  own: { hash: string; float: number | null },
  sales: Sale[],
  now: Date,
): SoldReference | null {
  const band = wearBand(own.hash)
  const ownFloat = own.float != null && own.float > 0 && band ? own.float : null
  const points: Array<{ price: number; w: number; at: string }> = []
  for (const s of sales) {
    const age = Math.max(0, now.getTime() - (s.t ?? Date.parse(s.sold_at))) / DAY_MS
    if (!(age <= WINDOW_DAYS)) continue
    let f = 1
    if (ownFloat != null && band) {
      // Bad data (no float, or outside the band) can't be compared.
      if (s.float_value == null || s.float_value < band[0] || s.float_value > band[1]) continue
      const z = Math.abs(ownFloat - s.float_value) / (FLOAT_SPREAD * (band[1] - band[0]))
      f = Math.max(MIN_FLOAT_WEIGHT, Math.exp(-0.5 * z * z))
    }
    points.push({ price: s.price_cents, w: 0.5 ** (age / HALF_LIFE_DAYS) * f, at: s.sold_at })
  }
  if (!points.length) return null
  const sumW = points.reduce((sum, p) => sum + p.w, 0)
  const newest = points.reduce((a, p) => (p.at > a ? p.at : a), points[0].at)
  const fresh = now.getTime() - Date.parse(newest) <= 7 * DAY_MS
  const confidence: Confidence = sumW >= 8 && fresh ? 'high' : sumW >= 3 ? 'medium' : 'low'
  return {
    source: 'csfloat',
    reference_cents: weightedMedian(points),
    n: points.length,
    n_eff: round2(sumW),
    confidence,
    window_days: WINDOW_DAYS,
    newest_at: newest,
  }
}

/**
 * Steam's reference: the volume-weighted median of the last 7 days' stored
 * 24 h medians. Each day's row is a rolling 24 h median taken at that day's
 * last sync, so adjacent days can overlap or leave gaps and n can double-count
 * the overlap; fine for a figure labelled as an aggregate over all floats.
 */
export function steamAggregateReference(days: SteamDay[], now: Date): SoldReference | null {
  const since = new Date(now.getTime() - STEAM_DAYS * DAY_MS).toISOString().slice(0, 10)
  // A day with a median but no volume still counts once.
  const points = days.filter((d) => d.day > since && (d.volume ?? 1) > 0).map((d) => ({ price: d.median_cents, w: d.volume ?? 1, day: d.day }))
  if (!points.length) return null
  const n = points.reduce((sum, p) => sum + p.w, 0)
  return {
    source: 'steam',
    reference_cents: weightedMedian(points),
    n,
    n_eff: n,
    confidence: n >= 20 ? 'high' : n >= 5 ? 'medium' : 'low',
    window_days: STEAM_DAYS,
    newest_at: points.reduce((a, p) => (p.day > a ? p.day : a), points[0].day),
  }
}

/** One item's view from its CSFloat sales (newest first) and Steam days. */
export function soldFor(item: Pick<ItemRow, 'market_hash_name' | 'own_float'>, sales: Array<SaleRow & { t?: number }>, days: SteamDay[], now: Date): SoldView {
  const csfloat = floatWeightedReference({ hash: item.market_hash_name, float: item.own_float }, sales, now)
  const steam = steamAggregateReference(days, now)
  const primary = csfloat && !(csfloat.confidence === 'low' && steam && steam.confidence !== 'low') ? csfloat : steam
  const recent = sales.slice(0, RECENT).map(({ sold_at, price_cents, float_value, paint_seed }) => ({ sold_at, price_cents, float_value, paint_seed }))
  return { steam, csfloat, primary, recent }
}

/** Sold views for many items from two queries (the grid). CSFloat rows only count while CSFloat is asked. */
export function soldViews(items: Array<Pick<ItemRow, 'assetid' | 'market_hash_name' | 'own_float'>>, now = new Date()): Map<string, SoldView> {
  const salesByHash = new Map<string, Array<SaleRow & { t: number }>>()
  if (providers.some((p) => p.name === 'csfloat')) {
    for (const row of listSales('csfloat', new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString())) {
      const s = { ...row, t: Date.parse(row.sold_at) }
      const list = salesByHash.get(s.market_hash_name)
      if (list) list.push(s)
      else salesByHash.set(s.market_hash_name, [s])
    }
  }
  const days = steamDailyMedians(new Date(now.getTime() - (STEAM_DAYS + 1) * DAY_MS).toISOString())
  // Copies of one skin with the same float share a view.
  const cache = new Map<string, SoldView>()
  return new Map(
    items.map((i) => {
      const key = `${i.market_hash_name}\u0000${i.own_float}`
      let view = cache.get(key)
      if (!view) cache.set(key, (view = soldFor(i, salesByHash.get(i.market_hash_name) ?? [], days.get(i.market_hash_name) ?? [], now)))
      return [i.assetid, view]
    }),
  )
}

/** One owned item's sold view (the detail view, and price suggestions in #15); null for an unknown asset. */
export function soldReference(assetid: string, now = new Date()): SoldView | null {
  const item = getItem(assetid)
  return item ? (soldViews([item], now).get(assetid) ?? null) : null
}
