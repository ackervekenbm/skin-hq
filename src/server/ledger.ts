// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Buys & sales: derived status and totals, the euros of a dollar buy, and the
// recompute after a deposit changes. The first half is pure; the rest does I/O.

import { depositFor, eurAtDeposit, type Deposit, type LedgerRow, type LedgerStatus, type LedgerTotals, type RateSource } from '../shared/ledger'
import { db, listDeposits, listLedger, setBoughtEur } from './db'
import { usdToEurCents } from './fees'
import { eurUsdHistory, eurUsdRate } from './price'

export function statusOf(row: LedgerRow, inInventory: ReadonlySet<string>): LedgerStatus {
  if (row.sold_cents != null) return 'sold'
  if (row.used) return 'used'
  if (row.kind === 'consumable') return 'consumable'
  return row.assetid != null && inInventory.has(row.assetid) ? 'owned' : 'check'
}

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
  const src = old?.bought_rate_source
  // No real rate now: the same dollars on the same day keep what they had, an earlier estimate too.
  if (old && src && src !== 'manual' && old.bought_usd_cents === usdCents && rateDate(old) === date) {
    return { cents: old.bought_cents!, source: src }
  }
  return resolveUsd(usdCents, date, [], null, await eurUsdRate())!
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
