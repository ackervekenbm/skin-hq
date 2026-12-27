// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// CSFloat sales on the buys & sales list: what the trades read by the poller
// (csfloatSelling.ts) add to it, and the "is this the same sale?" link.

import { csfloatNetFromPrice } from '../shared/fees'
import type { LedgerRow } from '../shared/ledger'
import { assetOf, centsOf, textOf } from './csfloat'
import { db, deleteLedger, getItem, insertLedger, listLedger, updateLedger } from './db'
import { usdToEurCents } from './fees'
import { eurUsdHistory } from './price'
import { hasFloat, isNotFuture, itemKey, MAX_NAME, withoutWear } from './purchaseCsv'

// ---------- Which rows may be one and the same ----------

/** Name keys without the wear, each worked out once: make one per request. */
export function nameKeys(): (name: string) => string {
  const keys = new Map<string, string>()
  return (name) => {
    let key = keys.get(name)
    if (key == null) keys.set(name, (key = withoutWear(itemKey(name))))
    return key
  }
}
type NameKey = ReturnType<typeof nameKeys>

/**
 * A sale no market reported, typed or imported, that may be this one. The same
 * float is enough; else the amount (per copy on a row of several) has to be near.
 */
function sameSale(r: LedgerRow, sale: { name: string; cents: number; float: number | null; asset?: string | null }, keyOf: NameKey): boolean {
  // A Steam sale you confirmed of another item is not the one CSFloat sold.
  if (sale.asset && r.assetid && r.assetid !== sale.asset && r.origin === 'auto' && r.sold_on === 'Steam') return false
  if (r.kind !== 'item' || r.sold_ref || r.sold_cents == null || keyOf(r.name) !== keyOf(sale.name)) return false
  if (hasFloat(r.float_value) && hasFloat(sale.float)) {
    const off = Math.abs(r.float_value - sale.float)
    if (off <= 1e-6) return true
    // Further apart than the digits you typed allow: another copy.
    if (off > 10 ** -(String(r.float_value).split('.')[1]?.length ?? 0)) return false
  }
  return Math.abs(r.sold_cents / r.qty - sale.cents) <= Math.max(sale.cents * 0.1, 2)
}

/** What a sale's own row may hold besides the sale. Not the import key: the moved row's own wins. */
const CARRIED = ['bought_cents', 'bought_at', 'source', 'notes'] as const

/** Moving `from` onto `to` loses nothing: what both have is the same. */
const mergeable = (from: LedgerRow, to: LedgerRow) =>
  CARRIED.every((c) => from[c] == null || to[c] == null || from[c] === to[c]) &&
  (from.bought_cents == null || to.bought_cents == null || from.bought_usd_cents === to.bought_usd_cents)

/** A sale a market's own data put on the list: CSFloat's trades, or a confirmed Steam listing. */
export const fromMarket = (r: LedgerRow): boolean => !!r.sold_ref || (r.origin === 'auto' && r.sold_on === 'Steam')

/**
 * For a CSFloat or Steam sale: `targets`, the rows it may be moved onto (for an
 * unconfirmed one the sales it may be, else the unsold buys it may belong to),
 * and `hints`, sales it may be that can't take it (a quantity row, or details
 * that differ).
 */
export function linker(rows: LedgerRow[], inInventory: ReadonlySet<string>) {
  const keyOf = nameKeys()
  return (from: LedgerRow): { targets: LedgerRow[]; hints: LedgerRow[] } => {
    const targets: LedgerRow[] = []
    const hints: LedgerRow[] = []
    if (!fromMarket(from) || from.sold_cents == null) return { targets, hints }
    const sale = { name: from.name, cents: from.sold_cents, float: from.float_value, asset: from.sold_on === 'CSFloat' ? from.assetid : null }
    for (const r of rows) {
      if (r.id === from.id) continue
      if (r.sold_cents != null) {
        if (from.sold_state !== 'probable' || !sameSale(r, sale, keyOf)) continue
        if (r.qty === 1 && mergeable(from, r)) targets.push(r)
        else hints.push(r)
        continue
      }
      // A buy of a copy you still have is not the one that sold.
      const kept = r.assetid != null && r.assetid !== from.assetid && inInventory.has(r.assetid)
      // A row with a buy of its own takes no second one.
      const buy = from.bought_cents == null && r.kind === 'item' && r.qty === 1 && !r.sold_ref && !r.used && r.bought_cents != null && !kept
      if (buy && keyOf(r.name) === keyOf(from.name) && mergeable(from, r)) targets.push(r)
    }
    return { targets, hints }
  }
}

// Trades still awaiting delivery at the last read: what "a separate sale" becomes.
const openSales = new Set<string>()

/** Moves the sale of `from` onto `to` (keeping what `to` has), or (null) says it is a sale of its own. */
export function linkSale(from: LedgerRow, to: LedgerRow | null): void {
  const state = from.sold_state === 'probable' ? (openSales.has(from.sold_ref!) ? 'open' : 'done') : from.sold_state
  if (!to) return updateLedger(from.id, { ...from, sold_state: state })
  db.transaction(() => {
    // First: the asset, the trade id and the import key are unique.
    deleteLedger(from.id)
    const sold = to.sold_cents != null
    // The dollars and where the euros came from go with the euros they belong to.
    const buy = to.bought_cents != null ? to : from
    updateLedger(to.id, {
      ...to,
      assetid: from.assetid ?? to.assetid,
      float_value: from.float_value ?? to.float_value,
      bought_cents: buy.bought_cents,
      bought_usd_cents: buy.bought_usd_cents,
      bought_rate_source: buy.bought_rate_source,
      bought_at: to.bought_at ?? from.bought_at,
      source: to.source ?? from.source,
      notes: to.notes ?? from.notes,
      import_key: from.import_key ?? to.import_key,
      sold_cents: sold ? to.sold_cents : from.sold_cents,
      sold_usd_cents: sold ? (to.sold_usd_cents ?? from.sold_usd_cents) : from.sold_usd_cents,
      sold_on: to.sold_on ?? from.sold_on,
      sold_at: from.sold_at,
      sold_ref: from.sold_ref,
      sold_state: state,
      used: 0,
    })
  })()
}

// ---------- Recording ----------

interface Trade {
  id?: unknown
  state?: unknown
  created_at?: unknown
  contract?: { price?: unknown; item?: { asset_id?: unknown; market_hash_name?: unknown; float_value?: unknown } }
}

interface Sale {
  id: string
  asset: string
  name: string | null
  float: number | null
  /** After CSFloat's fee. */
  usd_cents: number
  date: string
  state: 'open' | 'done'
}

const logged = new Set<string>()
/** The poller reads the same trades again and again: say each thing once. */
function once(message: string): void {
  if (logged.has(message)) return
  logged.add(message)
  console.warn(`[csfloat] ${message}`)
}

const idOf = (v: unknown): string | null => (Number.isSafeInteger(v) ? String(v) : textOf(v))

/** The sale an unfinished or verified trade describes, or what it lacks. */
function saleOf(id: string, t: Trade): Sale | string {
  const item = t.contract?.item
  const asset = assetOf(item?.asset_id)
  const price = centsOf(t.contract?.price)
  const at = typeof t.created_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(t.created_at) ? Date.parse(t.created_at) : NaN
  const date = Number.isNaN(at) ? null : new Date(at).toISOString().slice(0, 10)
  if (!asset) return 'asset id'
  if (price == null) return 'price'
  if (!date || !isNotFuture(date)) return 'date'
  const float = item?.float_value
  const name = textOf(item?.market_hash_name)
  return {
    id,
    asset,
    name: name && name.length <= MAX_NAME ? name : (getItem(asset)?.market_hash_name ?? null),
    float: typeof float === 'number' && float <= 1 && hasFloat(float) ? float : null,
    usd_cents: csfloatNetFromPrice(price),
    date,
    state: t.state === 'verified' ? 'done' : 'open',
  }
}

/** A cancelled or failed trade: its sale did not happen. */
function unsell(row: LedgerRow): void {
  if (row.bought_cents == null && !row.import_key && !row.notes) return deleteLedger(row.id)
  updateLedger(row.id, { ...row, sold_cents: null, sold_usd_cents: null, sold_at: null, sold_on: null, sold_ref: null, sold_state: null })
}

/** The same copy under a new asset id (back from a trade or a storage unit): the float tells. */
export function movedRow(rows: LedgerRow[], s: { float: number | null; name: string | null; date: string }): LedgerRow | undefined {
  const moved = rows.filter(
    (r) =>
      s.float != null &&
      s.name != null &&
      r.kind === 'item' &&
      r.qty === 1 &&
      !r.used &&
      !r.sold_ref &&
      r.sold_cents == null &&
      hasFloat(r.float_value) &&
      Math.abs(r.float_value - s.float) <= 1e-6 &&
      itemKey(r.name) === itemKey(s.name) &&
      !(r.assetid && getItem(r.assetid)) &&
      // Not a buy made after this sale.
      !(r.bought_at && r.bought_at > s.date),
  )
  return moved.length === 1 ? moved[0] : undefined
}

/** Puts a sale not yet on the list on it. Run in a transaction: it reads the list as it is now. */
function record(s: Sale, eurUsd: number, keyOf: NameKey): void {
  const rows = listLedger()
  if (rows.some((r) => r.sold_ref === s.id)) return
  const cents = usdToEurCents(s.usd_cents, eurUsd)
  const sale = { sold_cents: cents, sold_usd_cents: s.usd_cents, sold_at: s.date, sold_on: 'CSFloat', sold_ref: s.id, sold_state: s.state, used: 0 } as const

  const held = rows.find((r) => r.assetid === s.asset)
  if (held) {
    if (held.sold_ref) return
    // A sale you typed or imported keeps what it says; the trade only adds what is missing.
    const kept =
      held.sold_cents == null
        ? {}
        : { sold_cents: held.sold_cents, sold_usd_cents: held.sold_usd_cents ?? s.usd_cents, sold_at: held.sold_at ?? s.date, sold_on: held.sold_on ?? 'CSFloat' }
    updateLedger(held.id, { ...held, ...sale, ...kept, float_value: held.float_value ?? s.float })
    return
  }
  const moved = movedRow(rows, s)
  if (moved) return updateLedger(moved.id, { ...moved, ...sale, assetid: s.asset })

  insertLedger({
    ...sale,
    // Perhaps already on your list: not counted until you say.
    sold_state: rows.some((r) => sameSale(r, { name: s.name!, cents, float: s.float, asset: s.asset }, keyOf)) ? 'probable' : s.state,
    assetid: s.asset,
    kind: 'item',
    name: s.name!,
    float_value: s.float,
    qty: 1,
    bought_cents: null,
    bought_usd_cents: null,
    bought_rate_source: null,
    bought_at: null,
    source: null,
    notes: null,
    origin: 'auto',
  })
}

let queued: { trades: unknown[]; cut: boolean } | null = null
let running: Promise<void> | null = null

/**
 * Brings the list up to date with your CSFloat sales. One run at a time: trades
 * that arrive during a run get one more after it, the newest only. The poller
 * does not wait for it (an ECB lookup can be slow) and it never rejects.
 */
export function recordCsfloatSales(trades: unknown[], cut: boolean): Promise<void> {
  queued = { trades, cut }
  running ??= (async () => {
    while (queued) {
      const next = queued
      queued = null
      await recordTrades(next.trades, next.cut)
    }
    running = null
  })()
  return running
}

/**
 * Cancelled sales first, then what is new. Writes nothing and asks for no rate
 * when nothing changed. A failure is logged and tried again next poll.
 */
async function recordTrades(trades: unknown[], cut: boolean): Promise<void> {
  const failed = (what: string, err: unknown) => console.warn(`[csfloat] could not record ${what} on your list: ${(err as Error).message}`)
  try {
    if (cut) once('not all sales could be read: older ones are not on your list')
    openSales.clear()
    const cancelled: string[] = []
    const live: Array<[string, Trade]> = []
    for (const t of trades as Array<Trade | null>) {
      const id = idOf(t?.id)
      if (!t || !id) once('skipped a sale without a usable trade id')
      else if (t.state === 'cancelled' || t.state === 'failed') cancelled.push(id)
      else {
        live.push([id, t])
        if (t.state !== 'verified') openSales.add(id)
      }
    }
    if (!cancelled.length && !live.length) return

    let rows = listLedger()
    const bySoldRef = () => new Map(rows.flatMap((r) => (r.sold_ref ? [[r.sold_ref, r] as const] : [])))
    let byRef = bySoldRef()
    let unsold = false
    for (const id of cancelled) {
      const row = byRef.get(id)
      if (!row) continue
      try {
        db.transaction(() => unsell(row))()
        byRef.delete(id)
        unsold = true
      } catch (err) {
        failed(`the cancelled sale ${id}`, err)
      }
    }
    if (unsold) {
      rows = listLedger()
      byRef = bySoldRef()
    }

    const fresh: Sale[] = []
    for (const [id, t] of live) {
      try {
        const known = byRef.get(id)
        if (known) {
          // Once recorded, a sale is yours: only its delivery state follows CSFloat.
          const state = t.state === 'verified' ? 'done' : 'open'
          if (known.sold_state !== 'probable' && known.sold_state !== state) updateLedger(known.id, { ...known, sold_state: state })
          continue
        }
        const sale = saleOf(id, t)
        if (typeof sale === 'string') once(`skipped sale ${id}: no usable ${sale}`)
        else {
          const held = rows.find((r) => r.assetid === sale.asset)
          if (held?.sold_ref) once(`skipped sale ${id}: that item's row has another CSFloat sale`)
          else if (!held && !sale.name) once(`skipped sale ${id}: no usable name`)
          else fresh.push(sale)
        }
      } catch (err) {
        failed(`sale ${id}`, err)
      }
    }
    if (!fresh.length) return

    const rates = await eurUsdHistory(fresh.map((s) => s.date))
    const keyOf = nameKeys()
    for (const s of fresh) {
      const rate = rates.get(s.date)
      // No rate, no amount: the next poll tries again.
      if (rate == null) continue
      try {
        db.transaction(() => record(s, rate, keyOf))()
      } catch (err) {
        failed(`sale ${s.id}`, err)
      }
    }
  } catch (err) {
    failed('your CSFloat sales', err)
  }
}
