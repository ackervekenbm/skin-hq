// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// The buys & sales list: its row types and the rules the server and the page share.

export type RateSource = 'manual' | 'deposit' | 'ecb' | 'estimate'
export type LedgerKind = 'item' | 'consumable'
export type LedgerStatus = 'sold' | 'used' | 'consumable' | 'owned' | 'check'

export interface LedgerRow {
  id: number
  kind: LedgerKind
  name: string
  assetid: string | null
  float_value: number | null
  qty: number
  /** Amounts are totals for qty, in cents; null is unknown, 0 is free. */
  bought_cents: number | null
  bought_usd_cents: number | null
  bought_rate_source: RateSource | null
  /** 'YYYY-MM-DD' */
  bought_at: string | null
  source: string | null
  /** Net, after the market's fee. */
  sold_cents: number | null
  sold_usd_cents: number | null
  sold_at: string | null
  sold_on: string | null
  sold_ref: string | null
  sold_state: 'open' | 'done' | 'probable' | null
  used: 0 | 1
  notes: string | null
  origin: 'import' | 'manual' | 'auto'
  import_key: string | null
  created_at: string
  updated_at: string
}

export interface Deposit {
  id: number
  deposited_at: string
  eur_cents: number
  usd_cents: number
}

export interface LedgerTotals {
  spent_cents: number
  received_cents: number
  net_cents: number
  /** Over the sales with both amounts. */
  profit_cents: number
  /** Received on sales without a buy price. */
  unpriced_received_cents: number
  consumables_cents: number
  used_cents: number
}

/** The last deposit on or before `date`; the newest entry wins on the same day. */
export function depositFor(deposits: Deposit[], date: string): Deposit | null {
  let best: Deposit | null = null
  for (const d of deposits) {
    if (d.deposited_at > date) continue
    if (!best || d.deposited_at > best.deposited_at || (d.deposited_at === best.deposited_at && d.id > best.id)) best = d
  }
  return best
}

export const eurAtDeposit = (usdCents: number, d: Deposit): number => Math.round((usdCents * d.eur_cents) / d.usd_cents)
