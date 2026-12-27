// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Buys & sales: derived status and totals, the euros of a dollar buy, and the
// recompute after a deposit changes. The first half is pure; the rest does I/O.

import { depositFor, eurAtDeposit, type Deposit, type LedgerRow, type LedgerTotals, type RateSource } from '../shared/ledger'
import { db, getLedger, insertLedger, listDeposits, listLedger, setBoughtEur, setImportKey, updateLedger } from './db'
import { usdToEurCents } from './fees'
import { eurUsdHistory, eurUsdRate } from './price'
import type { CsvPurchase, ImportContext, ImportPlan, ImportWrite } from './purchaseCsv'

export { statusOf } from '../shared/ledger'

/** Unknown amounts count nowhere; a `probable` sale is not money received yet. */
export function totalsOf(rows: LedgerRow[]): LedgerTotals {
  const t: LedgerTotals = {
    spent_cents: 0,
    received_cents: 0,
    net_cents: 0,
    profit_cents: 0,
    unpriced_received_cents: 0,
    consumables_cents: 0,
    used_cents: 0,
  }
  for (const r of rows) {
    const bought = r.bought_cents
    t.spent_cents += bought ?? 0
    if (r.kind === 'consumable') t.consumables_cents += bought ?? 0
    if (r.used) t.used_cents += bought ?? 0
    if (r.sold_cents == null || r.sold_state === 'probable') continue
    t.received_cents += r.sold_cents
    if (bought == null) t.unpriced_received_cents += r.sold_cents
    else t.profit_cents += r.sold_cents - bought
  }
  t.net_cents = t.received_cents - t.spent_cents
  return t
}

export interface Euros {
  cents: number
  source: RateSource
}

/** The deposit of that date, else the ECB rate, else `today`'s rate as an estimate; null without any of them. */
export function resolveUsd(usdCents: number, date: string, deposits: Deposit[], ecb: number | null, today: number | null): Euros | null {
  const deposit = depositFor(deposits, date)
  if (deposit) return { cents: eurAtDeposit(usdCents, deposit), source: 'deposit' }
  if (ecb != null) return { cents: usdToEurCents(usdCents, ecb), source: 'ecb' }
  return today == null ? null : { cents: usdToEurCents(usdCents, today), source: 'estimate' }
}

/** The day whose rate a buy uses; an undated one, the day it was entered. */
export const rateDate = (row: Pick<LedgerRow, 'bought_at' | 'created_at'>): string => row.bought_at ?? row.created_at.slice(0, 10)

// ---------- I/O ----------

/**
 * The euros of a dollar buy being saved. `typed` euros win. `old` is the row as
 * stored: when the rate lookup fails, the same dollars on the same day keep
 * their euros.
 */
export async function dollarBuy(usdCents: number, date: string, typed: number | null, old?: LedgerRow): Promise<Euros> {
  if (typed != null) return { cents: typed, source: 'manual' }
  const ecb = depositFor(listDeposits(), date) ? null : ((await eurUsdHistory([date])).get(date) ?? null)
  const hit = resolveUsd(usdCents, date, listDeposits(), ecb, null)
  if (hit) return hit
  return kept(usdCents, date, old) ?? resolveUsd(usdCents, date, [], null, await eurUsdRate())!
}

/** No real rate now: the same dollars on the same day keep what they had, an earlier estimate too. */
function kept(usdCents: number, date: string, old?: LedgerRow): Euros | null {
  const src = old?.bought_rate_source
  if (!old || !src || src === 'manual' || old.bought_usd_cents !== usdCents || rateDate(old) !== date) return null
  return { cents: old.bought_cents!, source: src }
}

/** `dollarBuy` for a whole file: every date's rate is fetched once, up front, so planning needs no I/O. */
export async function importEuros(rows: CsvPurchase[], today: string): Promise<ImportContext['euros']> {
  const dollars = rows.filter((r) => r.currency === 'USD')
  const ecb = new Map<string, number>()
  const asked = new Set<string>()
  const fallback = dollars.length ? await eurUsdRate() : 1
  let deposits = listDeposits()
  // Again after each lookup: a deposit or a buy may have changed meanwhile.
  while (dollars.length) {
    deposits = listDeposits()
    const dates = [...dollars.map((r) => r.paid_at ?? today), ...listLedger().map(rateDate)].filter((d) => !asked.has(d) && !depositFor(deposits, d))
    if (!dates.length) break
    for (const d of dates) asked.add(d)
    for (const [d, rate] of await eurUsdHistory(dates)) ecb.set(d, rate)
  }
  return (usdCents, date, old) =>
    resolveUsd(usdCents, date, deposits, ecb.get(date) ?? null, null) ??
    kept(usdCents, date, old) ??
    resolveUsd(usdCents, date, [], null, fallback)!
}

/** Writes an import in one transaction. */
export function saveImport(writes: ImportWrite[], links: ImportPlan['links']): void {
  db.transaction(() => {
    // Keys are cleared first: one that moves between rows must not meet itself.
    for (const x of [...links, ...writes]) if (x.id != null) setImportKey(x.id, null)
    for (const l of links) setImportKey(l.id, l.import_key)
    for (const w of writes) {
      const old = w.id == null ? undefined : getLedger(w.id)!
      const sold = w.sold_cents ?? old?.sold_cents ?? null
      const row = {
        kind: w.kind ?? old?.kind ?? 'item',
        qty: w.qty ?? old?.qty ?? 1,
        assetid: w.assetid,
        name: w.market_hash_name,
        float_value: w.float_value,
        bought_cents: w.paid_cents,
        bought_usd_cents: w.paid_usd_cents === undefined ? (old?.bought_usd_cents ?? null) : w.paid_usd_cents,
        bought_rate_source: w.rate_source === undefined ? (old?.bought_rate_source ?? null) : w.rate_source,
        bought_at: w.paid_at,
        source: w.source,
        sold_cents: sold,
        sold_usd_cents: old && old.sold_cents === sold ? old.sold_usd_cents : null,
        sold_at: w.sold_at === undefined ? (old?.sold_at ?? null) : w.sold_at,
        sold_on: old?.sold_on ?? null,
        sold_state: sold == null ? (old?.sold_state ?? null) : (old?.sold_state ?? 'done'),
        used: w.used ?? old?.used ?? 0,
        notes: w.notes,
        // Filling blanks leaves a row yours: a later import must know you touched it.
        origin: w.origin ?? ('import' as const),
        import_key: w.import_key,
      }
      if (old) updateLedger(old.id, row)
      else insertLedger(row)
    }
  })()
}

const followsRates = (r: LedgerRow) => r.bought_usd_cents != null && r.bought_rate_source !== 'manual'

/**
 * Applies a change to the deposits and reprices every dollar buy whose euros
 * you did not type, in one transaction. Rates are fetched first; a row whose
 * rate can't be had keeps what it has.
 */
export async function changeDeposits(apply: () => void): Promise<void> {
  const ecb = new Map<string, number>()
  const asked = new Set<string>()
  // Again after each lookup: a buy saved meanwhile may need another date.
  for (;;) {
    const dates = listLedger().filter(followsRates).map(rateDate).filter((d) => !asked.has(d))
    if (!dates.length) break
    for (const d of dates) asked.add(d)
    for (const [d, rate] of await eurUsdHistory(dates)) ecb.set(d, rate)
  }
  db.transaction(() => {
    apply()
    const deposits = listDeposits()
    for (const r of listLedger().filter(followsRates)) {
      const next = resolveUsd(r.bought_usd_cents!, rateDate(r), deposits, ecb.get(rateDate(r)) ?? null, null)
      if (next && (next.cents !== r.bought_cents || next.source !== r.bought_rate_source)) setBoughtEur(r.id, next.cents, next.source)
    }
  })()
}
