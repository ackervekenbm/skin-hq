// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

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

const nameKey = (name: string) => withoutWear(itemKey(name))

/** A row with a sale no market reported, of this name and about this much: perhaps the same sale, typed or imported. */
const sameSale = (r: LedgerRow, name: string, cents: number) =>
  r.kind === 'item' && r.qty === 1 && !r.sold_ref && r.sold_cents != null && nameKey(r.name) === nameKey(name) && Math.abs(r.sold_cents - cents) <= cents * 0.1

/**
 * The rows a CSFloat sale may be moved onto: for an unconfirmed one, the sales
 * it may be; and the unsold buys it may belong to. None when the sale's own row
 * holds anything that moving it would lose.
 */
export function linkTargets(from: LedgerRow, rows: LedgerRow[], inInventory: ReadonlySet<string>): LedgerRow[] {
  const probable = from.sold_state === 'probable'
  if (!from.sold_ref || from.sold_cents == null || from.bought_cents != null || from.import_key || from.notes) return []
  return rows.filter((r) => {
    if (r.id === from.id) return false
    if (r.sold_cents != null) return probable && sameSale(r, from.name, from.sold_cents!)
    // A buy of a copy you still have is not the one that sold.
    const kept = r.assetid != null && r.assetid !== from.assetid && inInventory.has(r.assetid)
    return r.kind === 'item' && r.qty === 1 && !r.sold_ref && !r.used && r.bought_cents != null && !kept && nameKey(r.name) === nameKey(from.name)
  })
}

// Trades still awaiting delivery at the last read: what "a separate sale" becomes.
const openSales = new Set<string>()

/** Moves the sale of `from` onto `to` (keeping the euros `to` has), or (null) says it is a sale of its own. */
export function linkSale(from: LedgerRow, to: LedgerRow | null): void {
  const state = from.sold_state === 'probable' ? (openSales.has(from.sold_ref!) ? 'open' : 'done') : from.sold_state
  if (!to) return updateLedger(from.id, { ...from, sold_state: state })
  db.transaction(() => {
    // First: the asset and the trade id are unique.
    deleteLedger(from.id)
    const sold = to.sold_cents != null
    updateLedger(to.id, {
      ...to,
      assetid: from.assetid ?? to.assetid,
      float_value: from.float_value ?? to.float_value,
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

/** Puts a sale not yet on the list on it. Run in a transaction: it reads the list as it is now. */
function record(s: Sale, eurUsd: number): void {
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
  // The same copy under a new asset id (back from a trade or a storage unit): the float tells.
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
      !(r.assetid && getItem(r.assetid)),
  )
  if (moved.length === 1) return updateLedger(moved[0].id, { ...moved[0], ...sale, assetid: s.asset })

  insertLedger({
    ...sale,
    // Perhaps already on your list: not counted until you say.
    sold_state: rows.some((r) => sameSale(r, s.name!, cents)) ? 'probable' : s.state,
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

/**
 * Brings the list up to date with your CSFloat sales: cancelled ones first, then
 * what is new. Writes nothing and asks for no rate when nothing changed. Never
 * throws: a failure is logged, noted for the sync log and tried again next poll.
 */
export async function recordCsfloatSales(trades: unknown[], cut: boolean): Promise<string[]> {
  const notes: string[] = []
  const failed = (what: string, err: unknown) => {
    const note = `could not record ${what} on your list: ${(err as Error).message}`
    console.warn(`[csfloat] ${note}`)
    notes.push(note)
  }
  try {
    if (cut) once('not all sales could be read: older ones are not on your list')
    openSales.clear()
    const cancelled: string[] = []
    const live: Array<[string, Trade]> = []
    for (const t of trades as Array<Trade | null>) {
      const id = idOf(t?.id)
      if (!t || !id) once('skipped a sale without a usable trade id')
      else if (t.state === 'cancelled' || t.state === 'failed') cancelled.push(id)
      else live.push([id, t])
    }

    for (const id of cancelled) {
      try {
        db.transaction(() => {
          const row = listLedger().find((r) => r.sold_ref === id)
          if (row) unsell(row)
        })()
      } catch (err) {
        failed(`the cancelled sale ${id}`, err)
      }
    }

    const fresh: Sale[] = []
    for (const [id, t] of live) {
      try {
        if (t.state !== 'verified') openSales.add(id)
        const rows = listLedger()
        const known = rows.find((r) => r.sold_ref === id)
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
    if (!fresh.length) return notes

    const rates = await eurUsdHistory(fresh.map((s) => s.date))
    for (const s of fresh) {
      const rate = rates.get(s.date)
      // No rate, no amount: the next poll tries again.
      if (rate == null) continue
      try {
        db.transaction(() => record(s, rate))()
      } catch (err) {
        failed(`sale ${s.id}`, err)
      }
    }
  } catch (err) {
    failed('your CSFloat sales', err)
  }
  return notes
}
