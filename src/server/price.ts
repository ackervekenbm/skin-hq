// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { latestPriceSnapshots, type SaleInput } from './db'
import { FX_EUR_USD, usdToEurCents } from './fees'
import { marketOrderSpread, priceOverview } from './steam'
import { csfloatRequest, rowsOf, type CSFloatAnswer } from './csfloat'
import { parseCsv } from './purchaseCsv'

export interface StickerRef {
  name: string
  slot: number
  image_url?: string
  float_value?: number
  wear?: number
}

export interface ItemPrice {
  provider: string
  currency: string
  lowest_cents: number | null
  median_cents?: number | null
  volume?: number
  sell_count?: number
  buy_count?: number
  highest_buy_cents?: number | null
  float_value?: number | null
  paint_seed?: number | null
  stickers?: StickerRef[] | null
  error?: string
  /** The provider can't answer anything else this pass (bad key, rate-limited, changed API). */
  fatal?: boolean
}

export interface PriceOptions {
  /** A manual per-item refresh: fetch extras (CSFloat's top buy order) and never wait on retries. */
  detail?: boolean
}

export interface SalesResult {
  sales: SaleInput[]
  error?: string
  /** As ItemPrice.fatal. */
  fatal?: boolean
}

export interface PriceProvider {
  name: string
  getItem(hashName: string, opts?: PriceOptions): Promise<ItemPrice>
  /** Recent individual sales, for marketplaces that publish them (CSFloat). */
  getSales?(hashName: string, opts?: PriceOptions): Promise<SalesResult>
  /** Called when a sync's price phase starts: forget the last pass's failures. */
  resetPass?(): void
}

class SteamProvider implements PriceProvider {
  readonly name = 'steam'

  async getItem(hashName: string): Promise<ItemPrice> {
    try {
      const [overview, spread] = await Promise.allSettled([priceOverview(hashName), marketOrderSpread(hashName)])
      const ov = overview.status === 'fulfilled' ? overview.value : null
      const det = spread.status === 'fulfilled' ? spread.value : null
      // Keep Steam's own error text: the sync's 429 abort matches on it.
      const reasons = [overview, spread].flatMap((r) => (r.status === 'rejected' ? [String((r.reason as Error)?.message ?? r.reason)] : []))
      const limited = reasons.find((m) => /\b429\b/.test(m))
      return {
        provider: this.name,
        currency: 'EUR',
        lowest_cents: det?.lowest_sell_cents ?? ov?.lowest_cents ?? null,
        median_cents: ov?.median_cents ?? null,
        volume: ov?.volume ?? undefined,
        sell_count: det?.sell_count ?? undefined,
        buy_count: det?.buy_count ?? undefined,
        highest_buy_cents: det?.highest_buy_cents ?? null,
        // A 429 on one request counts even when the other answered: half a price would pass for a fresh one.
        error: limited ?? (ov?.success || det ? undefined : (reasons[0] ?? 'no listing data')),
      }
    } catch (err) {
      return { provider: this.name, currency: 'EUR', lowest_cents: null, error: (err as Error).message }
    }
  }
}

interface CSFloatSticker {
  name?: string
  slot?: number
  image_url?: string
  float_value?: number
  wear?: number
}

interface CSFloatListingItem {
  float_value?: number
  paint_seed?: number
  keychains?: CSFloatSticker[]
  stickers?: CSFloatSticker[]
}

interface CSFloatListing {
  id?: string | number
  price?: number
  sold_at?: string
  item?: CSFloatListingItem & { market_hash_name?: string }
}

function mapStickers(item: CSFloatListingItem | undefined): StickerRef[] | null {
  if (!item) return null
  const rows = item.stickers ?? item.keychains ?? []
  if (!rows.length) return null
  return rows
    .filter((s) => !!s.name)
    .map((s) => {
      const ref: StickerRef = { name: String(s.name), slot: s.slot ?? 0, image_url: s.image_url }
      if (s.float_value != null) ref.float_value = s.float_value
      if (s.wear != null) ref.wear = s.wear
      return ref
    })
}

// ECB euro reference rate (USD per EUR), published on business days. Fetched
// only when a CSFloat price needs converting, cached 12 h; on a failure the
// FX_EUR_USD fallback is used and the ECB is asked again after 1 h.
const ECB_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml'
let fx: { rate: number; until: number; date: string | null; fallback: boolean } | null = null
let fxLoading: Promise<number> | null = null

export function eurUsdRate(): Promise<number> {
  if (fx && Date.now() < fx.until) return Promise.resolve(fx.rate)
  fxLoading ??= (async () => {
    try {
      const res = await fetch(ECB_URL, { signal: AbortSignal.timeout(8000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      const rate = Number(/currency=['"]USD['"]\s+rate=['"]([\d.]+)['"]/.exec(text)?.[1])
      if (!(rate >= 0.5 && rate <= 2)) throw new Error('no plausible USD rate in the ECB file')
      const date = /time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(text)?.[1] ?? null
      fx = { rate, until: Date.now() + 12 * 3_600_000, date, fallback: false }
    } catch (err) {
      console.warn(`[price] ECB rate unavailable (${(err as Error).message}), using FX_EUR_USD=${FX_EUR_USD}`)
      fx = { rate: FX_EUR_USD, until: Date.now() + 3_600_000, date: null, fallback: true }
    } finally {
      fxLoading = null
    }
    return fx.rate
  })()
  return fxLoading
}

// Past ECB rates, for dollar buys: one range request from the data API, which
// (unlike the daily file) goes back years. Kept in memory once a day is over.
const ECB_HISTORY_URL = 'https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A'
// Weekends and holidays have no rate: the last one before counts, at most this old.
const ECB_LOOKBACK_DAYS = 10
// The data API takes well over 10 s for a range it has not served lately.
const ECB_HISTORY_TIMEOUT_MS = 30_000
const history = new Map<string, number>()
const daysBefore = (date: string, days: number): string => new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10)

/** USD per EUR on each 'YYYY-MM-DD' date (or the last business day before it). A date without one is left out. */
export async function eurUsdHistory(dates: string[]): Promise<Map<string, number>> {
  const found = new Map<string, number>()
  const missing: string[] = []
  for (const date of [...new Set(dates)].sort()) {
    const known = history.get(date)
    if (known != null) found.set(date, known)
    else missing.push(date)
  }
  if (!missing.length) return found
  try {
    const url = `${ECB_HISTORY_URL}?startPeriod=${daysBefore(missing[0], ECB_LOOKBACK_DAYS)}&endPeriod=${missing.at(-1)}&format=csvdata&detail=dataonly`
    const res = await fetch(url, { signal: AbortSignal.timeout(ECB_HISTORY_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const [head, ...rows] = parseCsv(await res.text())
    const day = head?.cells.indexOf('TIME_PERIOD') ?? -1
    const value = head?.cells.indexOf('OBS_VALUE') ?? -1
    const rates = rows
      .map((r) => ({ date: r.cells[day], rate: Number(r.cells[value]) }))
      .filter((r) => r.date && r.rate >= 0.5 && r.rate <= 2)
      .sort((a, b) => a.date.localeCompare(b.date))
    const today = new Date().toISOString().slice(0, 10)
    for (const date of missing) {
      const hit = rates.filter((r) => r.date <= date).at(-1)
      if (!hit || hit.date < daysBefore(date, ECB_LOOKBACK_DAYS)) continue
      found.set(date, hit.rate)
      // Today's rate comes out in the afternoon: only a past day is final.
      if (date < today) history.set(date, hit.rate)
    }
  } catch (err) {
    console.warn(`[price] ECB rate history unavailable (${(err as Error).message})`)
  }
  return found
}

// Consecutive items CSFloat could not answer (5xx, timeouts) before it is skipped for the pass.
const CSFLOAT_UNAVAILABLE_LIMIT = 3

class CSFloatProvider implements PriceProvider {
  readonly name = 'csfloat'
  private unavailableStreak = 0

  constructor(private readonly apiKey: string) {}

  resetPass(): void {
    this.unavailableStreak = 0
  }

  private request(url: string, init: RequestInit, quick: boolean): Promise<CSFloatAnswer> {
    return csfloatRequest(this.apiKey, url, init, quick)
  }

  /** The listing rows a GET answers with, or why there are none. */
  private async listings(url: string, quick: boolean): Promise<{ rows: CSFloatListing[] } | { error: string; fatal?: boolean }> {
    const answer = await this.request(url, {}, quick)
    if (!answer.ok) {
      if (!answer.unavailable) return answer
      // A CSFloat outage would cost every item two timeouts; give up after a few in a row.
      return { error: answer.error, fatal: ++this.unavailableStreak >= CSFLOAT_UNAVAILABLE_LIMIT }
    }
    this.unavailableStreak = 0
    const rows = rowsOf<CSFloatListing>(answer.body)
    return rows ? { rows } : { error: 'CSFloat answered in an unexpected format', fatal: true }
  }

  async getItem(hashName: string, opts: PriceOptions = {}): Promise<ItemPrice> {
    const url = `https://csfloat.com/api/v1/listings?market_hash_name=${encodeURIComponent(hashName)}&limit=1&sort_by=lowest_price&type=buy_now`
    const answer = await this.listings(url, !!opts.detail)
    if ('error' in answer) return { provider: this.name, currency: 'EUR', lowest_cents: null, error: answer.error, fatal: answer.fatal }
    const listings = answer.rows
    const rate = await eurUsdRate()
    const lowest = listings.filter((l) => typeof l.price === 'number').reduce<number>((min, l) => Math.min(min, l.price as number), Infinity)
    const first = listings[0]
    return {
      provider: this.name,
      currency: 'EUR',
      lowest_cents: Number.isFinite(lowest) ? usdToEurCents(lowest, rate) : null,
      highest_buy_cents: opts.detail ? await this.topBuyOrder(hashName, rate) : null,
      float_value: first?.item?.float_value ?? null,
      paint_seed: first?.item?.paint_seed ?? null,
      stickers: mapStickers(first?.item),
    }
  }

  // Unofficial route; only the first page is read.
  async getSales(hashName: string, opts: PriceOptions = {}): Promise<SalesResult> {
    const answer = await this.listings(`https://csfloat.com/api/v1/history/${encodeURIComponent(hashName)}/sales`, !!opts.detail)
    if ('error' in answer) return { sales: [], error: answer.error, fatal: answer.fatal }
    const rate = await eurUsdRate()
    const sales = answer.rows.flatMap((r): SaleInput[] => {
      const soldAt = typeof r.sold_at === 'string' ? Date.parse(r.sold_at) : NaN
      const name = r.item?.market_hash_name
      if (typeof r.price !== 'number' || !(r.price > 0) || Number.isNaN(soldAt) || (name != null && name !== hashName)) return []
      const float = typeof r.item?.float_value === 'number' ? r.item.float_value : null
      return [
        {
          sale_id: r.id != null ? String(r.id) : `${r.sold_at}|${r.price}|${float}`,
          sold_at: new Date(soldAt).toISOString(),
          price_cents: usdToEurCents(r.price, rate),
          float_value: float,
          paint_seed: typeof r.item?.paint_seed === 'number' ? r.item.paint_seed : null,
        },
      ]
    })
    return { sales }
  }

  // Best effort: an unofficial route, so any failure just leaves the top buy order empty.
  private async topBuyOrder(hashName: string, rate: number): Promise<number | null> {
    try {
      const answer = await this.request(
        'https://csfloat.com/api/v1/buy-orders/similar-orders?limit=1',
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ market_hash_name: hashName }) },
        true,
      )
      const prices = (answer.ok ? (rowsOf<{ price?: unknown }>(answer.body) ?? []) : []).map((o) => o.price).filter((p): p is number => typeof p === 'number')
      return prices.length ? usdToEurCents(Math.max(...prices), rate) : null
    } catch {
      return null
    }
  }
}

interface SkinportRow {
  market_hash_name?: unknown
  min_price?: unknown
  median_price?: unknown
  quantity?: unknown
}
interface SkinportPrice {
  lowest_cents: number | null
  median_cents: number | null
  quantity: number
}

// Keyless, 8 requests per 5 min shared by everyone behind the same IP, and
// Skinport caches the list 5 min itself: one bulk call per 10 min is plenty.
const SKINPORT_URL = 'https://api.skinport.com/v1/items?app_id=730&currency=EUR&tradable=0'
const SKINPORT_TTL_MS = 10 * 60_000
// Every request while blocked extends Skinport's block, so a failure is never retried sooner.
const SKINPORT_BACKOFF_MS = 6 * 60_000
const SKINPORT_TIMEOUT_MS = 20_000

const euroCents = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 100) : null)

class SkinportProvider implements PriceProvider {
  readonly name = 'skinport'
  private list: { until: number; byName: Map<string, SkinportPrice>; missed: Set<string> } | null = null
  private failure: { error: string; until: number } | null = null
  private loading: Promise<void> | null = null

  // Single flight: concurrent callers share one request; reset in finally so a
  // failed load is remembered in `failure` rather than retried by the next caller.
  private load(): Promise<void> {
    this.loading ??= (async () => {
      try {
        if (this.list?.missed.size) {
          const sample = [...this.list.missed].slice(0, 3).join('; ')
          console.warn(`[price] Skinport had no price for ${this.list.missed.size} item(s), e.g. ${sample}`)
        }
        const error = await this.fetchList()
        this.failure = error ? { error, until: Date.now() + SKINPORT_BACKOFF_MS } : null
      } finally {
        this.loading = null
      }
    })()
    return this.loading
  }

  /** Loads the price list into `list`; returns an error message instead on any failure. */
  private async fetchList(): Promise<string | null> {
    let res: Response
    try {
      res = await fetch(SKINPORT_URL, {
        headers: { Accept: 'application/json', 'Accept-Encoding': 'br' },
        signal: AbortSignal.timeout(SKINPORT_TIMEOUT_MS),
      })
    } catch (err) {
      return `Skinport unavailable (${(err as Error).message})`
    }
    if (res.status === 429) return 'Skinport rate-limited (HTTP 429)'
    if (res.status === 406) return 'Skinport refused the request (HTTP 406)'
    if (!res.ok) return `Skinport unavailable (HTTP ${res.status})`
    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = null
    }
    if (!Array.isArray(body)) return 'Skinport answered in an unexpected format'
    // Doppler phases come as several rows per name: keep the lowest floor, sum the listings.
    const byName = new Map<string, SkinportPrice & { top: number }>()
    for (const row of body as SkinportRow[]) {
      if (typeof row?.market_hash_name !== 'string') continue
      const quantity = typeof row.quantity === 'number' && row.quantity > 0 ? row.quantity : 0
      const lowest = quantity ? euroCents(row.min_price) : null
      const median = quantity ? euroCents(row.median_price) : null
      const seen = byName.get(row.market_hash_name)
      if (!seen) {
        byName.set(row.market_hash_name, { lowest_cents: lowest, median_cents: median, quantity, top: quantity })
        continue
      }
      if (lowest != null && (seen.lowest_cents == null || lowest < seen.lowest_cents)) seen.lowest_cents = lowest
      if (quantity > seen.top) Object.assign(seen, { median_cents: median, top: quantity }) // median of the busiest row
      seen.quantity += quantity
    }
    this.list = { until: Date.now() + SKINPORT_TTL_MS, byName, missed: new Set() }
    return null
  }

  async getItem(hashName: string): Promise<ItemPrice> {
    const now = Date.now()
    if (!(this.failure && now < this.failure.until) && !(this.list && now < this.list.until)) await this.load()
    if (this.failure && Date.now() < this.failure.until) {
      return { provider: this.name, currency: 'EUR', lowest_cents: null, error: this.failure.error, fatal: true }
    }
    const hit = this.list?.byName.get(hashName)
    if (!hit) this.list?.missed.add(hashName)
    return {
      provider: this.name,
      currency: 'EUR',
      lowest_cents: hit?.lowest_cents ?? null,
      median_cents: hit?.median_cents ?? null,
      sell_count: hit?.quantity ?? 0,
    }
  }
}

/** The last known rate without waiting on the ECB (buildGrid is synchronous); `fallback` until the ECB answered. */
export function cachedEurUsd(): { rate: number; date: string | null; fallback: boolean } {
  return fx ? { rate: fx.rate, date: fx.date, fallback: fx.fallback } : { rate: FX_EUR_USD, date: null, fallback: true }
}

// CSFloat needs an API key; without one it isn't asked at all. Skinport is keyless.
const csfloatKey = process.env.CSFLOAT_API_KEY
export const providers: PriceProvider[] = [
  new SteamProvider(),
  ...(csfloatKey ? [new CSFloatProvider(csfloatKey)] : []),
  new SkinportProvider(),
]

/**
 * latestPriceSnapshots without the rows of providers this install no longer
 * asks (CSFloat after its key was removed): their last price would otherwise
 * show, and count toward the best net, forever.
 */
export function registeredSnapshots(): ReturnType<typeof latestPriceSnapshots> {
  const { byItem, latestAt } = latestPriceSnapshots()
  const names = new Set(providers.map((p) => p.name))
  for (const rows of byItem.values()) for (const name of rows.keys()) if (!names.has(name)) rows.delete(name)
  return { byItem, latestAt }
}
