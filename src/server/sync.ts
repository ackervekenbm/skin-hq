// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  insertPriceSnapshot,
  listCsfloatListings,
  latestPriceSnapshots,
  listItems,
  listMyListings,
  listLedger,
  listPurchases,
  listStrategies,
  prunePriceSnapshots,
  pruneSales,
  salesFetchedAt,
  storeSales,
  type PriceSnapshotRow,
} from './db'
import type { RateSource } from '../shared/ledger'
import { MAX_TIMER_MIN, numEnv } from './env'
import { pendingByAssetId, pendingDeadlines, refreshListings } from './listings'
import type { ItemPrice, PriceOptions, PriceProvider, SalesResult } from './price'
import { providers, registeredSnapshots } from './price'
import * as steam from './steam'
import { bestFromPrices, steamBuyerPriceFromSeller, steamNetFromBuyerPrice } from './fees'
import { portfolioSummary, type PortfolioSummary } from './portfolio'
import { isSalesCandidate, soldViews } from './sold'
import type { SoldReference } from '../shared/sold'
import { csfloatEnabled, csfloatGrid, refreshCsfloat, type CsfloatGrid } from './csfloatSelling'
import { sleep } from './sleep'
import {
  isDumpCandidate,
  premiumGap,
  resolveStrategy,
  strategyIndex,
  suggestTraderPrice,
  type PremiumGap,
  type Strategy,
  type TraderSuggestion,
} from '../shared/strategy'

export interface SyncStatus {
  running: boolean
  startedAt: string | null
  phase: 'idle' | 'inventory' | 'listings' | 'prices' | 'sales'
  current: number
  total: number
  last: { inventory: string | null; listings: string | null; prices: string | null; sales: string | null }
  errors: string[]
  blockMessage: string | null
  completedRuns: number
  autoSyncMin: number | null
}

export interface GridItem {
  assetid: string
  contextid: string
  name: string
  market_hash_name: string
  icon_url: string
  marketable: boolean
  marketable_restriction?: string | null
  /** When a locked item becomes sellable; null for everything else. */
  unlocks_at: string | null
  rarity: { internal_name: string | null; name: string | null; rank: number } | null
  own: { float_value: number; paint_seed: number; stickers: string | null } | null
  prices: Record<string, PriceSnapshotRow>
  listing: { listingid: string; price_cents: number | null } | null
  pending: PendingView | null
  pricesSyncedAt: string | null
  /** What you paid (EUR cents); null without a purchase price. */
  purchase: {
    paid_cents: number
    paid_at: string | null
    source: string | null
    notes: string | null
    /** Sent back with an edit, so a newer one is never overwritten. */
    updated_at: string
    /** Only for a purchase in US dollars. */
    paid_usd_cents?: number
    rate_source?: RateSource | null
  } | null
  /** Notes kept on an item that has no purchase price. */
  purchase_notes?: string
  /** With purchase_notes: what purchase.updated_at is for a price. */
  notes_updated_at?: string
  /** What it recently sold for (SoldView.primary); null unless CSFloat has sales for it. */
  sold: SoldReference | null
  /** This asset on CSFloat (prices in USD cents, what the buyer pays); null when it isn't. */
  csfloat: { state: 'creating' | 'listed' | 'sold'; price_usd_cents: number; listing_id: string | null; external: boolean } | null
  /** The strategy you picked, and whether it is this copy's own pick or the skin's. */
  strategy: Strategy | null
  strategy_scope: 'asset' | 'name' | null
  /** No strategy, sellable, cheap, liquid and with a buy order Dump can sell into. */
  dump_candidate: boolean
  /** Trader items only: the Steam price suggestion. */
  suggestion: TraderSuggestion | null
  /** Listed Premium items only: how far the listing sits over recent Steam sales (or the lowest listing). */
  premium_gap: PremiumGap | null
}

// A sell Steam accepted but has not turned into a listing yet. See listings.ts.
export interface PendingView {
  state: 'awaiting' | 'declined'
  price_cents: number | null
  created_at: string
  /** When the app first asks Steam whether the sell went through. */
  checks_at: string
  /** When the app stops waiting for an approval. */
  gives_up_at: string
}

export interface GridResponse {
  refreshedAt: string | null
  counts: { inventory: number; marketable: number; listed: number; pending: number; csfloat_listed: number }
  sync: SyncStatus
  items: GridItem[]
  /** The price sources this install asks (CSFloat only with CSFLOAT_API_KEY). */
  providers: string[]
  /** Value, cost and unrealised P&L over the shown items. */
  portfolio: PortfolioSummary
  /** Selling on CSFloat: the USD rate and the to-do lines; null without CSFLOAT_API_KEY. */
  csfloat: CsfloatGrid | null
}

interface InventoryRawFields {
  marketable_restriction?: string | number
  unlocks_at?: string | null
  tags?: Array<{ internal_name: string; name: string; category: string; color?: string }>
}

interface RarityClass {
  key: string
  label: string
  rank: number
}

// Steam uses separate tag names for weapon rarities (Rarity_*_Weapon) and
// charm/other-item rarities (Rarity_*) that represent the same class:
//   Mil-Spec     = High Grade
//   Restricted   = Remarkable
//   Classified   = Exotic
//   Covert       = Extraordinary
// Group by class so e.g. all "Mil-Spec / High Grade" items live in one group.
const RARITY_CLASS: Record<string, RarityClass> = {
  Rarity_Contraband: { key: 'contraband', label: 'Contraband', rank: 0 },
  Rarity_Ancient_Weapon: { key: 'covert-extraordinary', label: 'Covert / Extraordinary', rank: 1 },
  Rarity_Ancient: { key: 'covert-extraordinary', label: 'Covert / Extraordinary', rank: 1 }, // knives, gloves, charm Extraordinary
  Rarity_Legendary_Weapon: { key: 'classified-exotic', label: 'Classified / Exotic', rank: 2 },
  Rarity_Legendary: { key: 'classified-exotic', label: 'Classified / Exotic', rank: 2 }, // charm Exotic
  Rarity_Mythical_Weapon: { key: 'restricted-remarkable', label: 'Restricted / Remarkable', rank: 3 },
  Rarity_Mythical: { key: 'restricted-remarkable', label: 'Restricted / Remarkable', rank: 3 }, // charm Remarkable
  Rarity_Rare_Weapon: { key: 'mil-spec-high-grade', label: 'Mil-Spec / High Grade', rank: 4 },
  Rarity_Rare: { key: 'mil-spec-high-grade', label: 'Mil-Spec / High Grade', rank: 4 }, // charm High Grade
  Rarity_Uncommon_Weapon: { key: 'industrial', label: 'Industrial Grade', rank: 5 },
  Rarity_Common_Weapon: { key: 'consumer', label: 'Consumer Grade', rank: 6 },
  Rarity_Common: { key: 'base', label: 'Base Grade', rank: 7 },
  Rarity_Default_Weapon: { key: 'stock', label: 'Stock', rank: 8 },
}

// Market names of charms mounted on owned weapons (the attached charm decodes
// to a keychain entry whose name maps to a "Charm | <name>" market listing).
export function attachedItemHashes(ownStickersRows: Array<string | null>): string[] {
  const hashes = new Set<string>()
  for (const raw of ownStickersRows) {
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as { keychains?: Array<{ name?: string | null }> }
      const name = parsed?.keychains?.[0]?.name
      if (name) hashes.add(`Charm | ${name}`)
    } catch {
      /* ignore unparseable rows */
    }
  }
  return [...hashes]
}

export function enrichOwnStickers(
  raw: string | null,
  byItem: Map<string, Map<string, PriceSnapshotRow>>,
): string | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as {
      stickers?: unknown[]
      keychains?: Array<{
        name?: string | null
        steam_cents?: number | null
        csfloat_cents?: number | null
        steam_median_cents?: number | null
        steam_buy_cents?: number | null
        steam_buy_count?: number | null
        steam_volume?: number | null
      }>
    }
    const keychain = parsed?.keychains?.[0]
    if (keychain?.name) {
      const snap = byItem.get(`Charm | ${keychain.name}`)
      if (snap) {
        keychain.steam_cents = snap.get('steam')?.lowest_cents ?? null
        keychain.csfloat_cents = snap.get('csfloat')?.lowest_cents ?? null
        keychain.steam_median_cents = snap.get('steam')?.median_cents ?? null
        keychain.steam_buy_cents = snap.get('steam')?.highest_buy_cents ?? null
        keychain.steam_buy_count = snap.get('steam')?.buy_count ?? null
        keychain.steam_volume = snap.get('steam')?.volume ?? null
      }
    }
    return JSON.stringify(parsed)
  } catch {
    return raw
  }
}

function rawFields(i: { raw: string }): InventoryRawFields {
  try {
    return JSON.parse(i.raw) as InventoryRawFields
  } catch {
    return {} // legacy rows
  }
}

function parseRarity(raw: InventoryRawFields): GridItem['rarity'] {
  const tag = raw.tags?.find((t) => t.category === 'Rarity')
  if (!tag?.internal_name) return null
  const cls = RARITY_CLASS[tag.internal_name]
  if (!cls) return { internal_name: tag.internal_name, name: tag.name ?? null, rank: 99 }
  return { internal_name: cls.key, name: cls.label, rank: cls.rank }
}

// Every currently-stale hash is priced in one pass; no per-pass cap. Pacing
// and the 429 abort keep long drains Steam-friendly, and the stale gate makes
// later passes cheap once the backlog is covered.
const PRICE_DELAY_MS = numEnv('SYNC_PRICE_DELAY_MS', 1000)
// Steam's price endpoint throttles aggressively (undocumented, burst-based).
// 6h keeps normal usage comfortably under it; override with SYNC_PRICE_FRESH_MS.
const PRICE_FRESH_MS = numEnv('SYNC_PRICE_FRESH_MS', 6 * 60 * 60_000, Infinity)
const PRICE_429_ABORT = numEnv('SYNC_PRICE_429_ABORT', 3, Infinity)
// How often the server auto-syncs on its own (inventory, listings, prices) so
// an always-on deployment stays current without a manual "Sync now". 0 = no
// scheduled syncs. Syncs never overlap: a tick that lands while one is running
// is skipped, and the price phase is stale-gated (PRICE_FRESH_MS), so frequent
// cadences are cheap.
// `||`, not `??`, on every setting: compose passes an unset one as an empty string.
export const AUTO_SYNC_MIN = numEnv('SYNC_INTERVAL_MIN', 60, MAX_TIMER_MIN)
// Sales history (CSFloat) is fetched for at most SALES_PER_PASS items per sync,
// each item at most once per SALES_FRESH_MS.
const SALES_PER_PASS = 40
const SALES_FRESH_MS = 24 * 60 * 60_000

class SyncEngine {
  private running = false
  private startedAt: string | null = null
  private phase: SyncStatus['phase'] = 'idle'
  private current = 0
  private total = 0
  private last: SyncStatus['last'] = { inventory: null, listings: null, prices: null, sales: null }
  private errors: string[] = []
  private blockMessage: string | null = null
  private completedRuns = 0
  private readonly MAX_ERRORS = 20

  private pushError(message: string): void {
    this.errors.push(message)
    if (this.errors.length > this.MAX_ERRORS) this.errors.splice(0, this.errors.length - this.MAX_ERRORS)
  }

  status(): SyncStatus {
    return {
      running: this.running,
      startedAt: this.startedAt,
      phase: this.phase,
      current: this.current,
      total: this.total,
      last: { ...this.last },
      errors: [...this.errors],
      blockMessage: this.blockMessage,
      completedRuns: this.completedRuns,
      autoSyncMin: AUTO_SYNC_MIN > 0 ? AUTO_SYNC_MIN : null,
    }
  }

  /** Runs a whole sync and resolves when it is done; false when it could not start. */
  async syncAll(): Promise<boolean> {
    const run = await this.start()
    await run?.done
    return run != null
  }

  /** Starts a sync; null when it can't (blockMessage says why, or one runs already). `done` never rejects. */
  async start(): Promise<{ done: Promise<void> } | null> {
    if (this.running) return null
    if (!steam.authStatus().loggedIn) {
      this.blockMessage = 'Sign in to Steam first'
      return null
    }
    // Claimed before the first await, so two calls can't both get through.
    this.running = true
    this.phase = 'inventory'
    this.startedAt = new Date().toISOString()
    this.blockMessage = null
    let probe: steam.SessionProbeState
    try {
      // Probe first so a silently-rejected session never reaches the market:
      // a force probe is one cheap GET and the only 'dead' outcome clears the
      // stored session (see steam.ts).
      probe = await steam.probeSessionNow()
    } catch (err) {
      this.release()
      throw err
    }
    if (probe === 'dead') {
      console.warn('[sync] aborted: Steam session was rejected — sign in again')
      this.blockMessage = 'Steam session expired — sign in again'
      this.release()
      return null
    }
    this.errors = []
    return { done: this.runPhases() }
  }

  private release(): void {
    this.running = false
    this.phase = 'idle'
    this.startedAt = null
  }

  private async runPhases(): Promise<void> {
    try {
      await this.syncInventory()
      await this.syncListings()
      await this.syncCsfloat()
      const skipped = await this.syncPrices()
      await this.syncSales(skipped)
    } catch (err) {
      this.pushError(`sync: ${(err as Error).message}`)
      console.error('[sync] failed', err)
    } finally {
      this.release()
      this.completedRuns++
    }
  }

  private async syncInventory(): Promise<void> {
    this.phase = 'inventory'
    this.current = 1
    this.total = 1
    try {
      const { items } = await steam.getInventory()
      this.last.inventory = new Date().toISOString()
      console.info(`[sync] inventory: ${items.length} items`)
    } catch (err) {
      this.last.inventory = null
      this.pushError(`inventory: ${(err as Error).message}`)
      console.warn('[sync] inventory failed', (err as Error).message)
      // A session rejection usually surfaces here first — reclassify so the
      // running sync aborts downstream instead of grinding on a dead session.
      void steam.probeSessionNow()
    }
  }

  private async syncListings(): Promise<void> {
    this.phase = 'listings'
    this.current = 1
    this.total = 1
    // Shared with the post-sell/post-cancel reconciles in listings.ts, so a
    // scheduled sync can never race a live reconcile onto Steam's market
    // endpoint — and both clear the same pending sells.
    let res = await refreshListings()
    // A failed request may be an expired session (the probe renews it): re-check, then try once more.
    if (!res.ok && (await steam.probeSessionNow()) === 'valid') res = await refreshListings()
    if (!res.ok) {
      // The cached listings were kept, so the last successful sync still stands.
      this.pushError(`listings: ${res.error}`)
      console.warn('[sync] listings failed', res.error)
      return
    }
    this.last.listings = new Date().toISOString()
    console.info(`[sync] listings: ${res.total} active`)
  }

  // Part of the listings phase: your CSFloat stall and sales, so a listing made
  // on the website or a sale blocks Steam selling.
  private async syncCsfloat(): Promise<void> {
    if (!csfloatEnabled()) return
    const res = await refreshCsfloat()
    for (const note of res.notes) this.pushError(`csfloat: ${note}`)
    if (!res.ok) this.pushError(`csfloat: ${res.error}`)
  }

  /** Returns the providers that went fatal, so the sales phase doesn't ask them again. */
  private async syncPrices(): Promise<Set<string>> {
    // Failures of the last sync (or a manual refresh) must not count against this one.
    for (const p of providers) p.resetPass?.()
    const now = Date.now()
    const listedHashes = [...new Set(listMyListings().map((l) => l.market_hash_name).filter((h): h is string => !!h))]
    const listedSet = new Set(listedHashes)

    // Ask each price source only for hashes whose newest good snapshot of that
    // source is stale (a failed fetch is retried next sync, see
    // latestPriceSnapshots). Listed items are sorted first so they refresh
    // before non-listed ones at the cap, but respect the same freshness window —
    // a back-to-back sync is a no-op.
    const { byItem } = latestPriceSnapshots()
    const freshAt = (hash: string, provider: string): number => {
      const row = byItem.get(hash)?.get(provider)
      return row && !row.had_error ? new Date(row.fetched_at).getTime() : 0
    }
    const due = (hash: string): PriceProvider[] => providers.filter((p) => now - freshAt(hash, p.name) > PRICE_FRESH_MS)
    const oldest = (hash: string): number => Math.min(...providers.map((p) => freshAt(hash, p.name)))

    const candidates = [
      ...new Set(
        listItems()
          // Locked skins are priced too, so their cards show what they'll be worth.
          .filter((i) => i.marketable === 1 || listedSet.has(i.market_hash_name) || !!rawFields(i).unlocks_at)
          .map((i) => i.market_hash_name),
      ),
    ].filter((h): h is string => !!h)

    // Attached charms/stickers don't appear in the inventory listing (they
    // live on the weapon they are mounted to). Price them under their own
    // market name so the grid can show a "worth" on the weapon card. They are
    // also given pricing priority (after listed items) so a large inventory
    // can't starve the charm worth out of the per-sync price cap.
    const attachedCharmHashes = attachedItemHashes(listItems().map((i) => i.own_stickers ?? null))
    const attachedCharmSet = new Set(attachedCharmHashes)
    for (const hash of attachedCharmHashes) if (!candidates.includes(hash)) candidates.push(hash)
    const staleSorted = candidates
      .filter((h) => due(h).length > 0)
      .sort((a, b) => {
        const priority = (h: string): number => (listedSet.has(h) ? 0 : attachedCharmSet.has(h) ? 1 : 2)
        return priority(a) - priority(b) || oldest(a) - oldest(b)
      })
    const toPrice = staleSorted
    // A provider that went fatal (bad key, rate-limited, unreadable answers)
    // is skipped for the rest of this pass, with one error instead of one per item.
    const skipped = new Set<string>()

    if (toPrice.length === 0) {
      this.last.prices = new Date().toISOString()
      console.info('[sync] prices already fresh — nothing to refresh')
      return skipped
    }

    this.phase = 'prices'
    this.current = 0
    this.total = toPrice.length
    let okCount = 0
    let noAnswer = 0
    let aborted = false

    for (const hash of toPrice) {
      this.current++
      let hashOk = false
      const ask = due(hash).filter((p) => !skipped.has(p.name))
      // Nothing to ask means nothing to pace: a dead source must not cost a pause per item.
      if (ask.length === 0) continue
      for (const provider of ask) {
        const res = await fetchPrice(provider, hash)
        if (res.error) {
          console.warn(`[sync] ${provider.name} ${hash} failed`, res.error)
          if (res.fatal) {
            skipped.add(provider.name)
            this.pushError(`${provider.name}: ${res.error}; skipped for the rest of this sync`)
          } else {
            this.pushError(`${provider.name} ${hash}: ${res.error}`)
          }
        }
        storePrice(hash, provider.name, res)
        // Only Steam's own answers count toward (or reset) the abort.
        if (provider.name !== 'steam') continue
        const limited = /\b429\b/.test(res.error ?? '')
        // Unreachable or hanging: every further item would cost a full timeout.
        if (limited || /timeout|fetch failed/i.test(res.error ?? '')) {
          if (++noAnswer >= PRICE_429_ABORT) {
            const why = limited ? `Steam rate-limited after ${noAnswer} straight 429s` : `Steam could not be reached ${noAnswer} times in a row`
            this.pushError(`prices: ${why} — price refresh aborted`)
            console.warn(`[sync] prices: ${why} — aborting price phase`)
            aborted = true
            break
          }
        } else {
          noAnswer = 0
          if (!res.error) hashOk = true
        }
      }
      if (aborted) break
      if (hashOk) okCount++
      // Skinport answers from one cached list.
      if (ask.some((p) => p.name !== 'skinport')) await sleep(PRICE_DELAY_MS)
    }

    this.last.prices = new Date().toISOString()
    const pruned = prunePriceSnapshots()
    console.info(
      `[sync] prices: ${okCount}/${this.current} steam hashes snapshotted in this pass${aborted ? ' (aborted early)' : ''}, ${candidates.length - toPrice.length} fresh skipped, ${pruned} old snapshots pruned`,
    )
    return skipped
  }

  // Best effort, after the prices so it can never slow or abort them: up to
  // SALES_PER_PASS items whose sales are older than SALES_FRESH_MS, listed ones
  // first. Quick requests (a 429 ends the phase, no waits): it reruns next sync.
  private async syncSales(skipped: Set<string>): Promise<void> {
    const provider = providers.find((p) => p.getSales)
    if (!provider) return
    try {
      if (skipped.has(provider.name)) return
      const now = Date.now()
      const fetched = salesFetchedAt(provider.name)
      const at = (hash: string): number => Date.parse(fetched.get(hash) ?? '') || 0
      const listed = new Set(listMyListings().map((l) => l.market_hash_name))
      const todo = [...new Set(listItems().filter(isSalesCandidate).map((i) => i.market_hash_name))]
        .filter((h) => now - at(h) > SALES_FRESH_MS)
        .sort((a, b) => Number(!listed.has(a)) - Number(!listed.has(b)) || at(a) - at(b))
        .slice(0, SALES_PER_PASS)
      this.phase = 'sales'
      this.current = 0
      this.total = todo.length
      const failed: string[] = []
      for (const hash of todo) {
        this.current++
        const res = await fetchSales(provider, hash)
        if (res.error) console.warn(`[sync] ${provider.name} sales ${hash} failed`, res.error)
        if (res.fatal) {
          this.pushError(`${provider.name} sales: ${res.error}; skipped for the rest of this sync`)
          break
        }
        if (res.error) failed.push(res.error)
        // Also on a plain error, so the item is retried after SALES_FRESH_MS rather than every sync.
        storeSales(provider.name, hash, res.sales)
        await sleep(PRICE_DELAY_MS)
      }
      // One line for the whole phase: a gone route must not flood the error list.
      if (failed.length) this.pushError(`${provider.name} sales: ${failed.length}/${todo.length} items failed (first: ${failed[0]})`)
      this.last.sales = new Date().toISOString()
      console.info(`[sync] sales: ${this.current}/${todo.length} items fetched`)
    } finally {
      pruneSales()
    }
  }
}

export const sync = new SyncEngine()

/** One provider's price for one item; a thrown error becomes an errored result. */
async function fetchPrice(provider: PriceProvider, hash: string, opts?: PriceOptions): Promise<ItemPrice> {
  try {
    return await provider.getItem(hash, opts)
  } catch (err) {
    return { provider: provider.name, currency: 'EUR', lowest_cents: null, error: (err as Error).message }
  }
}

async function fetchSales(provider: PriceProvider, hash: string): Promise<SalesResult> {
  try {
    return await provider.getSales!(hash, { detail: true })
  } catch (err) {
    return { sales: [], error: (err as Error).message }
  }
}

function storePrice(hash: string, provider: string, res: ItemPrice): void {
  insertPriceSnapshot({
    market_hash_name: hash,
    provider,
    lowest_cents: res.lowest_cents,
    median_cents: res.median_cents ?? null,
    volume: res.volume,
    sell_count: res.sell_count,
    buy_count: res.buy_count,
    highest_buy_cents: res.highest_buy_cents,
    float_value: res.float_value,
    paint_seed: res.paint_seed,
    stickers: res.stickers ? JSON.stringify(res.stickers) : null,
    had_error: res.error ? 1 : 0,
    note: res.error,
  })
}

// One manual refresh per item per REFRESH_COOLDOWN_MS, and none during a sync,
// so the button can't double the request rate Steam sees.
const REFRESH_COOLDOWN_MS = 30_000
const lastRefresh = new Map<string, number>()

/** Why a manual refresh of `hash` has to wait, or null when it may run now. */
export function refreshRefusal(hash: string, now = Date.now()): string | null {
  if (sync.status().running) return 'a sync is running and refreshes prices itself; try again when it finishes'
  const wait = (lastRefresh.get(hash) ?? -Infinity) + REFRESH_COOLDOWN_MS - now
  return wait > 0 ? `refreshed just now; try again in ${Math.ceil(wait / 1000)} s` : null
}

/**
 * Fetches and stores fresh prices for one item from every provider, outside
 * the scheduled sync (the "Refresh prices" button in the detail view).
 * Returns the provider errors, empty when everything answered. Check
 * refreshRefusal first.
 */
export async function refreshItemPrices(hash: string): Promise<string[]> {
  lastRefresh.set(hash, Date.now())
  const errors: string[] = []
  for (const provider of providers) {
    const res = await fetchPrice(provider, hash, { detail: true })
    storePrice(hash, provider.name, res)
    if (res.error) errors.push(`${provider.name}: ${res.error}`)
    if (provider.getSales && !res.fatal && listItems().some((i) => i.market_hash_name === hash && isSalesCandidate(i))) {
      const sales = await fetchSales(provider, hash)
      if (!sales.fatal) storeSales(provider.name, hash, sales.sales)
      if (sales.error) errors.push(`${provider.name} sales: ${sales.error}`)
    }
  }
  return errors
}

// Schedules the server-side auto-sync. First run shortly after boot (so a
// restored session starts refreshing on its own), then every AUTO_SYNC_MIN.
// Disabled when SYNC_INTERVAL_MIN=0. Timers are unref'd so they never keep the
// process alive on their own.
export function startAutoSync(): void {
  if (!(AUTO_SYNC_MIN > 0)) {
    console.info('[sync] auto-sync disabled (SYNC_INTERVAL_MIN=0)')
    return
  }
  const tick = (): Promise<boolean> => autoSyncTick()
  const timer = setTimeout(() => {
    void tick()
    const loop = setInterval(() => void tick(), AUTO_SYNC_MIN * 60_000)
    loop.unref()
  }, 60_000)
  timer.unref()
  console.info(`[sync] auto-sync every ${AUTO_SYNC_MIN} min (SYNC_INTERVAL_MIN)`)
}

async function autoSyncTick(): Promise<boolean> {
  if (!steam.authStatus().loggedIn) return false
  if (sync.status().running) return false
  console.info('[sync] auto-sync starting')
  const ok = await sync.syncAll()
  console.info(`[sync] auto-sync ${ok ? 'finished' : 'skipped'}`)
  return ok
}

type ListingRef = { listingid: string; price_cents: number | null }
type ListingRow = { listingid: string; assetid: string | null; market_hash_name: string | null; price_cents: number | null }

// Pair each owned item with its active listing.
//
// assetid is the exact key and is what Steam returns for every listing we
// created, so it is the only join that is safe on an inventory full of duplicate
// market hash names ("Charm | Lil' SAS" x6, "USP-S | Ticket to Hell" x5).
//
// hash is the fallback for rows that came without an assetid — but only when we
// own exactly one copy of that item. With six identical charms there is no way
// to tell which one the orphan refers to, and guessing wrong is how the grid
// used to end up claiming all six were listed (or cancelling the wrong one). A
// row that names another asset is another copy, also when we don't know that one.
// `duplicateHashes` counts the copies of each hash we own so the fallback can
// refuse to guess.
export function makeListingLookup(
  rows: Array<ListingRow>,
  duplicateHashes: ReadonlyMap<string, number> = new Map(),
): (assetid: string, hash: string) => ListingRef | null {
  const byAsset = new Map<string, ListingRef>()
  const byHash = new Map<string, ListingRef>()
  // Cheapest wins when several listings share a hash: that is the one a buyer
  // would actually beat, so it is the honest stand-in for "listed".
  const priceAsc = (a: ListingRef, b: ListingRef): number => (a.price_cents ?? Infinity) - (b.price_cents ?? Infinity)
  for (const l of [...rows].sort(priceAsc)) {
    const ref: ListingRef = { listingid: l.listingid, price_cents: l.price_cents }
    if (l.assetid && !byAsset.has(l.assetid)) byAsset.set(l.assetid, ref)
    if (!l.assetid && l.market_hash_name && !byHash.has(l.market_hash_name)) byHash.set(l.market_hash_name, ref)
  }
  return (assetid, hash) => {
    const exact = byAsset.get(assetid)
    if (exact) return exact
    if (!hash || (duplicateHashes.get(hash) ?? 0) > 1) return null
    return byHash.get(hash) ?? null
  }
}

export function buildGrid(): GridResponse {
  const { byItem, latestAt } = registeredSnapshots()
  const listings = listMyListings()
  const all = listItems()

  // How many copies of each market item we own. Hashes we hold more than once
  // can no longer be matched by name, only by assetid.
  const copies = new Map<string, number>()
  for (const i of all) copies.set(i.market_hash_name, (copies.get(i.market_hash_name) ?? 0) + 1)
  const duplicateHashes = new Map([...copies].filter(([, n]) => n > 1))
  const listingFor = makeListingLookup(listings, duplicateHashes)
  const pendingById = pendingByAssetId()
  const purchases = new Map(listPurchases().map((p) => [p.assetid, p]))
  // Notes of rows without a price: not a purchase, but the detail view still shows them.
  const noted = new Map(listLedger().flatMap((r) => (r.assetid && r.notes ? [[r.assetid, { purchase_notes: r.notes, notes_updated_at: r.updated_at }] as const] : [])))
  const csfloatRows = listCsfloatListings()
  const onCsfloat = new Map(csfloatRows.map((r) => [r.assetid, r]))
  // Steam reports marketable=0 for items that left the active inventory
  // context (context 16 — currently listed/on-market items), even though they
  // are sellable. An item with an active listing is by definition saleable, so
  // treat that as marketable.
  //
  // A pending sell also keeps its item visible, for the same reason: Steam drops
  // the asset out of the sellable context the moment it accepts the request, so
  // a pending-only item would otherwise disappear from the grid exactly when the
  // user most needs to see that it is in flight.
  const keepVisible = (i: (typeof all)[number]): boolean =>
    i.marketable === 1 || listingFor(i.assetid, i.market_hash_name) != null || pendingById.has(i.assetid) || onCsfloat.has(i.assetid)
  const marketable = all.filter(keepVisible)
  // A temporarily locked skin is yours and sellable later, so it is shown (under
  // the Locked filter) and counted. Items that can never be sold (medals,
  // default graffiti, storage units) carry no unlock date and are left out.
  const shown = all.filter((i) => keepVisible(i) || !!rawFields(i).unlocks_at)
  const sold = soldViews(shown)
  const strategies = strategyIndex(listStrategies())
  // Your cheapest listing per skin, buyer side: the Trader suggestion must not undercut your own copies.
  const ownCheapest = new Map<string, number>()
  for (const l of listings) {
    if (!l.market_hash_name || l.price_cents == null) continue
    const buyer = steamBuyerPriceFromSeller(l.price_cents)
    if (buyer < (ownCheapest.get(l.market_hash_name) ?? Infinity)) ownCheapest.set(l.market_hash_name, buyer)
  }

  const items: GridItem[] = shown
    .map((i) => {
      const raw = rawFields(i)
      const listing = listingFor(i.assetid, i.market_hash_name)
      // A pending sell only shows while the item is genuinely not listed. If a
      // listing does exist (matched by hash, say) that is the stronger fact and
      // the item is already shown as listed.
      const pendingRow = pendingById.get(i.assetid)
      const bought = purchases.get(i.assetid)
      const csf = onCsfloat.get(i.assetid)
      const pending: PendingView | null =
        listing || !pendingRow
          ? null
          : { state: pendingRow.state, price_cents: pendingRow.price_cents, created_at: pendingRow.created_at, ...pendingDeadlines(pendingRow.created_at) }
      // Each source is refreshed on its own, so the card's "prices synced" is
      // Steam's (what the suggestions build on), else the newest good one.
      const good = [...(byItem.get(i.market_hash_name)?.values() ?? [])].filter((r) => !r.had_error)
      const pricesSyncedAt = good.find((r) => r.provider === 'steam')?.fetched_at ?? good.map((r) => r.fetched_at).sort().at(-1) ?? null
      const { strategy, scope } = resolveStrategy(strategies, i.market_hash_name, i.assetid)
      const steamPrice = byItem.get(i.market_hash_name)?.get('steam')
      const steamSold = sold.get(i.assetid)?.steam ?? null
      // On CSFloat (creating, listed or sold) it can't be sold on Steam now.
      const sellable = i.marketable === 1 && !listing && pending?.state !== 'awaiting' && !csf
      return {
        assetid: i.assetid,
        contextid: i.contextid ?? '2',
        name: i.name ?? i.market_hash_name,
        market_hash_name: i.market_hash_name,
        icon_url: i.icon_url ?? '',
        marketable: i.marketable === 1,
        marketable_restriction: typeof raw.marketable_restriction === 'number' ? String(raw.marketable_restriction) : raw.marketable_restriction,
        unlocks_at: i.marketable === 1 ? null : (raw.unlocks_at ?? null),
        rarity: parseRarity(raw),
        own:
          i.own_float != null
            ? { float_value: i.own_float, paint_seed: i.own_seed ?? 0, stickers: enrichOwnStickers(i.own_stickers, byItem) }
            : null,
        prices: Object.fromEntries(byItem.get(i.market_hash_name) ?? []),
        listing: listing ? { listingid: listing.listingid, price_cents: listing.price_cents } : null,
        pending,
        pricesSyncedAt,
        purchase: bought
          ? {
              paid_cents: bought.paid_cents,
              paid_at: bought.paid_at,
              source: bought.source,
              notes: bought.notes,
              updated_at: bought.updated_at,
              ...(bought.paid_usd_cents != null && { paid_usd_cents: bought.paid_usd_cents, rate_source: bought.rate_source }),
            }
          : null,
        ...(!bought && noted.get(i.assetid)),
        // Steam's 24 h median is already on the card; a sold line only with CSFloat sales.
        sold: sold.get(i.assetid)?.csfloat ? (sold.get(i.assetid)?.primary ?? null) : null,
        csfloat: csf ? { state: csf.state, price_usd_cents: csf.price_usd_cents, listing_id: csf.listing_id, external: csf.external === 1 } : null,
        strategy,
        strategy_scope: scope,
        dump_candidate: isDumpCandidate({
          strategy,
          sellable,
          lowest_cents: steamPrice?.lowest_cents,
          volume: steamPrice?.volume,
          highest_buy_cents: steamPrice?.highest_buy_cents,
        }),
        // Steam only for now: CSFloat suggestions need the USD sell box and sell-time FX (#128).
        suggestion:
          strategy === 'trader'
            ? suggestTraderPrice({
                venue: 'steam',
                sold: steamSold,
                lowest_cents: steamPrice?.lowest_cents ?? null,
                highest_buy_cents: steamPrice?.highest_buy_cents ?? null,
                own_listing_cents: ownCheapest.get(i.market_hash_name) ?? null,
                paid_cents: bought?.paid_cents ?? null,
              })
            : null,
        premium_gap:
          strategy === 'premium' && listing?.price_cents != null
            ? premiumGap(steamBuyerPriceFromSeller(listing.price_cents), steamSold, steamPrice?.lowest_cents ?? null)
            : null,
      }
    })
    .sort(
      (a, b) =>
        (a.rarity?.rank ?? 99) - (b.rarity?.rank ?? 99) ||
        a.market_hash_name.localeCompare(b.market_hash_name) ||
        // Copies of one skin would otherwise follow updated_at, which every
        // inventory sync rewrites, so they swapped places between polls.
        a.assetid.localeCompare(b.assetid),
    )

  return {
    refreshedAt: latestAt,
    counts: {
      inventory: shown.length,
      marketable: marketable.length,
      listed: listings.length,
      pending: items.filter((i) => i.pending != null).length,
      csfloat_listed: csfloatRows.filter((r) => r.state === 'listed').length,
    },
    sync: sync.status(),
    items,
    providers: providers.map((p) => p.name),
    portfolio: portfolioSummary(
      items.map((i) => ({
        steam_net_cents: steamNetFromBuyerPrice(i.prices.steam?.lowest_cents ?? 0),
        best: bestFromPrices(i.prices),
        paid_cents: i.purchase?.paid_cents ?? null,
      })),
    ),
    csfloat: csfloatGrid(csfloatRows),
  }
}