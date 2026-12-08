// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Selling on CSFloat: list and delist from SkinHQ, and keep csfloat_listings in
// step with your stall and your sales there.
//
// A CSFloat listing (and a CSFloat sale awaiting delivery) stays in the Steam
// inventory, so Steam knows nothing about it: the csfloat_listings row is what
// blocks a Steam sell of the same asset (selling.ts csfloatBlock). Every rule
// below errs towards keeping a row, because a row dropped too early makes an
// item sellable on both venues.

import {
  db,
  deleteCsfloatListings,
  getCsfloatListing,
  getItem,
  listCsfloatListings,
  listMyListings,
  listPendingListings,
  upsertCsfloatListing,
  type CsfloatListingRow,
} from './db'
import { CSFLOAT_API, csfloatCooldownMs, csfloatRequest, rowsOf, type CSFloatAnswer } from './csfloat'
import { cachedEurUsd, eurUsdRate, registeredSnapshots } from './price'
import { underpriced } from '../shared/fees'
import { isSteamId } from './guard'
import { assetHeld, BUSY_MESSAGE, holdAsset, releaseAsset } from './selling'
import { lastFullInventoryRead } from './steam'
import { steamId } from './steamWeb'

const KEY = process.env.CSFLOAT_API_KEY ?? ''
export const csfloatEnabled = (): boolean => KEY !== ''

export const MIN_PRICE_USD_CENTS = 3
// A typo guard; CSFloat enforces its own limits and its message is shown.
export const MAX_PRICE_USD_CENTS = 10_000_000
const STALL_LIMIT = 500
const TRADES_LIMIT = 50
// Trades are read page by page until a short page, at most this many.
const TRADES_PAGES = 5
// A 'creating' row is dropped only after two stall reads that miss it, the later one this long after the create.
const CREATING_DROP_MS = 5 * 60_000
// A trade is open (the item is sold and owed) unless it ended in one of these.
const TERMINAL_TRADES = new Set(['verified', 'cancelled', 'failed'])
const KNOWN_TRADES = new Set([...TERMINAL_TRADES, 'queued', 'pending'])
const TRADE_URL = /^https:\/\/steamcommunity\.com\/tradeoffer\/new\/\?partner=\d{1,10}&token=[\w-]{1,16}$/

interface CsfItem {
  asset_id?: unknown
  market_hash_name?: unknown
}
interface StallRow {
  id?: unknown
  price?: unknown
  item?: CsfItem
}
interface TradeRow {
  id?: unknown
  state?: unknown
  created_at?: unknown
  trade_url?: unknown
  contract?: StallRow
}

// Asset ids are ~11 digits, safe as JSON numbers; listing ids are 18-19 and are
// only taken as strings (a JSON number above 2^53 is already rounded).
const assetOf = (v: unknown): string | null =>
  typeof v === 'string' && isSteamId(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : null
const listingIdOf = (v: unknown): string | null => (typeof v === 'string' && isSteamId(v) ? v : null)
const centsOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null)
const textOf = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

type Failure = Extract<CSFloatAnswer, { ok: false }>

// ── Whose stall ────────────────────────────────────────────────────────────

let meId: string | null = null
let mismatch: string | null = null

// /me is required: reading another account's stall (or an empty one) would drop every row.
async function stallOwner(): Promise<{ id: string } | Failure> {
  if (!meId) {
    const answer = await csfloatRequest(KEY, `${CSFLOAT_API}/me`, {}, true)
    if (!answer.ok) return { ...answer, error: `profile: ${answer.error}` }
    const id = (answer.body as { user?: { steam_id?: unknown } } | null)?.user?.steam_id
    if (!(typeof id === 'string' && isSteamId(id))) return { ok: false, error: 'CSFloat profile has no Steam id', fatal: true }
    meId = id
  }
  const own = steamId()
  mismatch = own && own !== meId ? 'the CSFloat key belongs to another Steam account' : null
  return mismatch ? { ok: false, error: mismatch, fatal: true } : { id: meId }
}

async function readRows<T>(url: string, field?: string): Promise<T[] | Failure> {
  const answer = await csfloatRequest(KEY, url, {}, true)
  if (!answer.ok) return answer
  const rows = rowsOf<T>(answer.body) ?? (field ? rowsOf<T>((answer.body as Record<string, unknown> | null)?.[field] ?? null) : null)
  return rows ?? { ok: false, error: 'CSFloat answered in an unexpected format', fatal: true }
}

// ── Reconcile ──────────────────────────────────────────────────────────────

export interface CsfloatRefresh {
  ok: boolean
  error?: string
  fatal?: boolean
  /** Nothing was asked: the shared CSFloat cooldown is running. */
  paused?: boolean
  /** One line per automatic delist, for the sync log. */
  notes: string[]
}

let inflight: Promise<CsfloatRefresh> | null = null
const loggedStates = new Set<string>()
// When SkinHQ took each asset off CSFloat: a pass that read the stall before
// that must not import the listing back (as a phantom external row).
const delistedAt = new Map<string, number>()

function forgetListing(assetid: string): void {
  deleteCsfloatListings([assetid])
  delistedAt.set(assetid, Date.now())
}

async function readTrades(): Promise<{ rows: TradeRow[]; cut: boolean } | Failure> {
  const rows: TradeRow[] = []
  const seen = new Set<string>()
  for (let page = 0; page < TRADES_PAGES; page++) {
    const got = await readRows<TradeRow>(`${CSFLOAT_API}/me/trades?role=seller&limit=${TRADES_LIMIT}&page=${page}`, 'trades')
    if (!Array.isArray(got)) return got
    // A page that starts with a trade already read: CSFloat ignored `page`, so more may exist unseen.
    if (got[0]?.id != null && seen.has(String(got[0].id))) return { rows, cut: true }
    for (const t of got) if (t.id != null) seen.add(String(t.id))
    rows.push(...got)
    if (got.length < TRADES_LIMIT) return { rows, cut: false }
  }
  return { rows, cut: true }
}

/**
 * Reads the stall, then your sales (in that order: a listing that sells
 * between the reads is then on the stall or in the trades, never in neither),
 * and brings csfloat_listings in line. Single-flighted. On any failed read the
 * rows are kept as they are.
 */
export function refreshCsfloat(): Promise<CsfloatRefresh> {
  if (!KEY) return Promise.resolve({ ok: true, notes: [] })
  inflight ??= pass().finally(() => {
    inflight = null
  })
  return inflight
}

async function pass(): Promise<CsfloatRefresh> {
  const passStart = Date.now()
  void eurUsdRate() // warms the cache buildGrid reads
  const fail = (f: Failure): CsfloatRefresh => {
    console.warn(`[csfloat] refresh failed: ${f.error}`)
    return { ok: false, error: f.error, fatal: f.fatal, paused: f.paused, notes: [] }
  }
  for (const [asset, at] of delistedAt) if (at < passStart - 3_600_000) delistedAt.delete(asset)
  const owner = await stallOwner()
  if (!('id' in owner)) return fail(owner)
  const stall = await readRows<StallRow>(`${CSFLOAT_API}/users/${owner.id}/stall?limit=${STALL_LIMIT}`)
  if (!Array.isArray(stall)) return fail(stall)
  const trades = await readTrades()
  if (!('rows' in trades)) return fail(trades)
  // A row we can't place would look like a delisting: refuse the whole answer instead.
  if (stall.some((l) => !assetOf(l.item?.asset_id)) || trades.rows.some((t) => !assetOf(t.contract?.item?.asset_id))) {
    return fail({ ok: false, error: 'CSFloat answered in an unexpected format (a listing or sale without an asset id)', fatal: true })
  }
  reconcile(passStart, stall, trades.rows, trades.cut)
  const notes = await resolveConflicts()
  for (const note of notes) console.info(`[csfloat] ${note}`)
  return { ok: true, notes }
}

function reconcile(passStart: number, stall: StallRow[], trades: TradeRow[], tradesCut: boolean): void {
  // A full page may be cut off: what is missing from it proves nothing.
  const cut = stall.length >= STALL_LIMIT || tradesCut
  const open = new Map<string, TradeRow & { state: string }>()
  // Ids of trades that ended: a sold row whose own trade ended goes even on a cut page.
  const finished = new Set<string>()
  for (const t of trades) {
    const state = typeof t.state === 'string' ? t.state : 'unknown'
    if (!KNOWN_TRADES.has(state) && !loggedStates.has(state)) {
      loggedStates.add(state)
      console.warn(`[csfloat] unknown trade state "${state}", treated as open`)
    }
    const asset = assetOf(t.contract?.item?.asset_id)
    if (TERMINAL_TRADES.has(state)) {
      if (t.id != null) finished.add(String(t.id))
    } else if (asset && !open.has(asset)) open.set(asset, { ...t, state })
  }
  const listed = new Map<string, StallRow>()
  for (const l of stall) {
    const asset = assetOf(l.item?.asset_id)
    if (asset) listed.set(asset, l)
  }
  const rows = new Map(listCsfloatListings().map((r) => [r.assetid, r]))
  // Rows a list/delist wrote during this pass, or is writing now, are that action's to settle.
  const skip = (asset: string): boolean => {
    const row = rows.get(asset)
    return assetHeld(asset) || (row != null && Date.parse(row.updated_at) >= passStart) || (delistedAt.get(asset) ?? -1) >= passStart
  }
  const base = (asset: string, item: CsfItem | undefined) => {
    const row = rows.get(asset)
    return {
      ...row,
      assetid: asset,
      market_hash_name: row?.market_hash_name ?? textOf(item?.market_hash_name),
      external: row ? row.external : 1,
      seen_in_inventory: row ? row.seen_in_inventory : getItem(asset) ? 1 : 0,
      misses: 0,
    }
  }
  db.transaction(() => {
    for (const [asset, t] of open) {
      if (skip(asset)) continue
      const row = rows.get(asset)
      upsertCsfloatListing({
        ...base(asset, t.contract?.item),
        listing_id: row?.listing_id ?? listingIdOf(t.contract?.id),
        price_usd_cents: centsOf(t.contract?.price) ?? row?.price_usd_cents ?? 0,
        state: 'sold',
        trade_id: t.id != null ? String(t.id) : null,
        trade_state: t.state,
        trade_url: textOf(t.trade_url),
        sold_at: textOf(t.created_at) ?? row?.sold_at ?? new Date().toISOString(),
      })
    }
    for (const [asset, l] of listed) {
      if (open.has(asset) || skip(asset)) continue
      const row = rows.get(asset)
      upsertCsfloatListing({
        ...base(asset, l.item),
        listing_id: listingIdOf(l.id),
        price_usd_cents: centsOf(l.price) ?? row?.price_usd_cents ?? 0,
        state: 'listed',
        trade_id: null,
        trade_state: null,
        trade_url: null,
        sold_at: null,
      })
    }
    const ended = [...rows.values()]
      .filter((r) => r.state === 'sold' && r.trade_id != null && finished.has(r.trade_id))
      .map((r) => r.assetid)
      .filter((a) => !open.has(a) && !listed.has(a) && !skip(a))
    deleteCsfloatListings(ended)
    if (cut) return
    const gone: string[] = []
    for (const row of rows.values()) {
      if (open.has(row.assetid) || listed.has(row.assetid) || skip(row.assetid) || ended.includes(row.assetid)) continue
      // Two reads in a row must miss a row before it goes (the stall can lag a
      // create); a 'creating' one also has to be 5 minutes old.
      const misses = row.misses + 1
      const old = row.state !== 'creating' || passStart - Date.parse(row.created_at) >= CREATING_DROP_MS
      if (misses >= 2 && old) gone.push(row.assetid)
      else upsertCsfloatListing({ ...row, misses })
    }
    deleteCsfloatListings(gone)
  })()
}

function deleteListing(row: CsfloatListingRow): Promise<CSFloatAnswer> {
  if (!row.listing_id || !isSteamId(row.listing_id)) {
    return Promise.resolve({ ok: false, error: 'CSFloat gave no usable listing id' })
  }
  return csfloatRequest(KEY, `${CSFLOAT_API}/listings/${row.listing_id}`, { method: 'DELETE' }, true, true)
}

/**
 * A CSFloat listing whose asset is now listed (or awaiting approval) on Steam,
 * or left the inventory, is delisted on CSFloat. A failed delist, a sold one
 * also on Steam, and a website-made listing that left the inventory become a
 * red to-do line (row.conflict) instead.
 */
async function resolveConflicts(): Promise<string[]> {
  const notes: string[] = []
  // Matched on the asset id only: a hash match could be another copy.
  const onSteam = new Set(listMyListings().map((l) => l.assetid).filter(Boolean))
  for (const p of listPendingListings()) if (p.state === 'awaiting') onSteam.add(p.assetid)
  const fullRead = lastFullInventoryRead()
  for (const row of listCsfloatListings()) {
    if (assetHeld(row.assetid)) continue
    const name = row.market_hash_name ?? row.assetid
    const steamListed = onSteam.has(row.assetid)
    // Only an asset seen in the inventory, missing after a full read made later, has left it.
    const left = !steamListed && row.seen_in_inventory === 1 && fullRead != null && fullRead > row.created_at && !getItem(row.assetid)
    let conflict: string | null = null
    if (row.state === 'sold' && steamListed) conflict = 'sold on CSFloat and listed on Steam: cancel the Steam listing'
    else if (row.state === 'listed' && left && row.external) conflict = 'listed on CSFloat but no longer in your inventory: delist it on CSFloat'
    else if (row.state === 'listed' && (steamListed || left) && holdAsset(row.assetid)) {
      let answer: CSFloatAnswer
      try {
        answer = await deleteListing(row)
        if (answer.ok) forgetListing(row.assetid)
      } finally {
        releaseAsset(row.assetid)
      }
      if (answer.ok) {
        notes.push(`delisted ${name}, it is ${steamListed ? 'listed on Steam' : 'no longer in your inventory'}`)
        continue
      }
      const why = answer.message ?? answer.error
      conflict = steamListed
        ? `listed on Steam and CSFloat: delist one (CSFloat delist failed: ${why})`
        : `no longer in your inventory but listed on CSFloat: delist it there (CSFloat delist failed: ${why})`
    }
    if (conflict !== row.conflict) upsertCsfloatListing({ ...row, conflict })
  }
  return notes
}

// ── Routes ─────────────────────────────────────────────────────────────────

export interface RouteAnswer {
  status: number
  body: Record<string, unknown>
}

function offRefusal(): RouteAnswer | null {
  if (!KEY) return { status: 409, body: { error: 'CSFloat is off: set CSFLOAT_API_KEY' } }
  if (mismatch) return { status: 409, body: { error: mismatch } }
  return null
}

function failure(a: Failure): RouteAnswer {
  if (a.status === 429) return { status: 429, body: { error: 'CSFloat rate-limited the request: try again in a minute' } }
  if (a.status === 401 || a.status === 403) return { status: 401, body: { error: a.message ?? a.error } }
  if (a.unavailable) return { status: 502, body: { error: a.error } }
  return { status: 400, body: { error: a.message ?? a.error } }
}

export const isUsdPrice = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= MIN_PRICE_USD_CENTS && v <= MAX_PRICE_USD_CENTS

/** Lists one asset as buy now at `price` USD cents (what the buyer pays). */
export async function listOnCsfloat(assetid: string, price: number, acceptBelowFloor: number | null = null): Promise<RouteAnswer> {
  const off = offRefusal()
  if (off) return off
  const item = getItem(assetid)
  const why = !item
    ? 'not in your inventory'
    : item.contextid !== '2' || !item.tradable
      ? 'not tradable right now, so CSFloat cannot sell it'
      : listMyListings().some((l) => l.assetid === assetid)
        ? 'listed on Steam: cancel that listing first'
        : listPendingListings().some((p) => p.assetid === assetid && p.state === 'awaiting')
          ? 'a Steam sell of it is awaiting approval in Steam Mobile'
          : getCsfloatListing(assetid)
            ? 'already on CSFloat'
            : null
  if (why) return { status: 409, body: { error: why } }
  const name = item!.market_hash_name
  // The same rule as the client's tick-box; consent holds for the exact price it was given for.
  const prices = registeredSnapshots().byItem.get(name)
  if (underpriced(price, prices?.get('csfloat')?.lowest_cents, prices?.get('steam')?.lowest_cents, cachedEurUsd().rate) && acceptBelowFloor !== price) {
    return { status: 409, body: { error: 'more than 20% under the market: tick the box to list at this price', below_floor: true } }
  }
  if (!holdAsset(assetid)) return { status: 409, body: { error: BUSY_MESSAGE } }
  try {
    // CSFloat has no idempotency key: this row is the token that stops a second create.
    upsertCsfloatListing({ assetid, listing_id: null, market_hash_name: name, price_usd_cents: price, state: 'creating', seen_in_inventory: 1 })
    const answer = await csfloatRequest(
      KEY,
      `${CSFLOAT_API}/listings`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ asset_id: assetid, price, type: 'buy_now' }) },
      true,
      true,
    )
    if (answer.ok) {
      const body = answer.body as { id?: unknown; price?: unknown } | null
      const listing_id = listingIdOf(body?.id)
      const at = centsOf(body?.price) ?? price
      upsertCsfloatListing({ assetid, listing_id, market_hash_name: name, price_usd_cents: at, state: 'listed', seen_in_inventory: 1 })
      void refreshCsfloat()
      return { status: 200, body: { success: true, listing_id, price_usd_cents: at } }
    }
    // A timeout, a 5xx or an unreadable 2xx: it may have listed. The row stays and the next reads decide.
    if (answer.unavailable || (answer.status != null && answer.status < 300)) {
      void refreshCsfloat()
      return { status: 202, body: { uncertain: true, message: 'CSFloat did not answer; checking whether the listing went through' } }
    }
    deleteCsfloatListings([assetid])
    return failure(answer)
  } finally {
    releaseAsset(assetid)
  }
}

/** Takes a SkinHQ-known listing off CSFloat. Only a 2xx removes the row. */
export async function delistOnCsfloat(assetid: string): Promise<RouteAnswer> {
  const off = offRefusal()
  if (off) return off
  const row = getCsfloatListing(assetid)
  if (!row || row.state !== 'listed') {
    const error = !row ? 'not listed on CSFloat' : row.state === 'sold' ? 'it sold on CSFloat: deliver it' : 'still being listed on CSFloat; try again in a minute'
    return { status: 409, body: { error } }
  }
  if (!row.listing_id) return { status: 409, body: { error: 'CSFloat gave no usable listing id: delist it on the CSFloat website' } }
  if (!holdAsset(assetid)) return { status: 409, body: { error: BUSY_MESSAGE } }
  let answer: CSFloatAnswer
  try {
    answer = await deleteListing(row)
    if (answer.ok) forgetListing(assetid)
  } finally {
    releaseAsset(assetid)
  }
  if (answer.ok) {
    void refreshCsfloat()
    return { status: 200, body: { success: true } }
  }
  if (answer.status == null || answer.status === 429 || answer.status === 401 || answer.status === 403) return failure(answer)
  // A 404 or another refusal can mean it just sold: let a stall + trades read say what happened.
  await refreshCsfloat()
  if (getCsfloatListing(assetid)?.state === 'sold') return { status: 409, body: { error: 'it sold on CSFloat: deliver it' } }
  return { status: 409, body: { error: `CSFloat refused the delist (${answer.message ?? answer.error}); SkinHQ keeps checking it` } }
}

// ── Grid ───────────────────────────────────────────────────────────────────

export interface CsfloatTodo {
  assetid: string
  name: string
  price_usd_cents: number
  sold_at: string | null
  /** The buyer's Steam trade link, only when it has the expected shape. */
  trade_url: string | null
  conflict: string | null
}

export interface CsfloatGrid {
  eur_usd: number
  rate_date: string | null
  rate_fallback: boolean
  todo: CsfloatTodo[]
}

/** The grid's CSFloat block: null without a key. The to-do comes from the rows, so it outlives the item. */
export function csfloatGrid(rows: CsfloatListingRow[]): CsfloatGrid | null {
  if (!KEY) return null
  const fx = cachedEurUsd()
  return {
    eur_usd: fx.rate,
    rate_date: fx.date,
    rate_fallback: fx.fallback,
    todo: rows
      .filter((r) => r.state === 'sold' || r.conflict)
      .map((r) => ({
        assetid: r.assetid,
        name: getItem(r.assetid)?.name ?? r.market_hash_name ?? r.assetid,
        price_usd_cents: r.price_usd_cents,
        sold_at: r.sold_at,
        trade_url: r.trade_url && TRADE_URL.test(r.trade_url) ? r.trade_url : null,
        conflict: r.conflict,
      })),
  }
}

// ── Watch loop ─────────────────────────────────────────────────────────────

const POLL_MIN = Number(process.env.SKINHQ_CSFLOAT_POLL_MIN ?? 5)
const MAX_DELAY_MS = 60 * 60_000

/** The wait before the next poll: the base after a success, doubled on a 429, the cap after a rejected key, the rest of a pause. */
export function nextDelay(r: CsfloatRefresh, delay: number, base: number): number {
  if (r.paused) return Math.max(base, csfloatCooldownMs())
  const next = r.ok ? base : /\b429\b/.test(r.error ?? '') ? Math.min(delay * 2, MAX_DELAY_MS) : r.fatal ? MAX_DELAY_MS : base
  return Math.max(next, csfloatCooldownMs())
}

/**
 * Polls the stall and sales every SKINHQ_CSFLOAT_POLL_MIN (default 5, 0 = only
 * with a sync) while a key is set, so a listing made on the website or a sale
 * blocks Steam selling within minutes. Skips a tick while `busy()` (a sync is
 * running and reads CSFloat itself). Timers are unref'd.
 */
export function startCsfloatWatch(busy: () => boolean): void {
  if (!KEY) return
  if (!(POLL_MIN > 0)) {
    console.info('[csfloat] polling off (SKINHQ_CSFLOAT_POLL_MIN=0): CSFloat is read with each sync')
    return
  }
  const base = POLL_MIN * 60_000
  let delay = base
  const tick = async (): Promise<void> => {
    if (!busy()) delay = nextDelay(await refreshCsfloat(), delay, base)
    setTimeout(() => void tick(), delay).unref()
  }
  setTimeout(() => void tick(), 30_000).unref()
  console.info(`[csfloat] watching your stall and sales every ${POLL_MIN} min (SKINHQ_CSFLOAT_POLL_MIN)`)
}
