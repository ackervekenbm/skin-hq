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

// ---------- CSV import ----------

export type ImportStatus = 'new' | 'update' | 'override' | 'unchanged' | 'ambiguous' | 'unmatched' | 'invalid'
export type ImportSummary = Record<ImportStatus, number>

/** What you pick for a row the import could not place. */
export type ImportChoice = 'used' | 'check' | 'skip' | { assetid: string }

export interface PreviewRow {
  line: number
  name: string
  status: ImportStatus
  reason?: string
  assetid?: string
  /** Euros per copy, from a row with a euro price. */
  paid_cents?: number
  previous_paid_cents?: number
  paid_at?: string
  qty?: number
  kind?: LedgerKind
  /** Totals for the row in euros; usd_cents is what a dollar row cost. */
  spent_cents?: number
  usd_cents?: number
  sold_cents?: number
}

export interface ImportCopy {
  assetid: string
  name: string
  float_value: number | null
  /** What your list already has on this copy. */
  paid_cents?: number
}

export interface PendingRow {
  line: number
  name: string
  /** How many of the row's copies the choice is for. */
  copies: number
  /** Free copies it can go on; empty for more than one copy. */
  options: ImportCopy[]
  suggest: ImportChoice
}

export interface ImportPreviewData {
  summary: ImportSummary
  rows: PreviewRow[]
  choices: PendingRow[]
  totals: { rows: number; spent_cents: number; received_cents: number }
  /** Rows of an earlier import that this file no longer has; they stay. */
  missing: Array<{ id: number; name: string; bought_cents: number | null; sold_cents: number | null }>
  /** A full inventory read happened since the server started. */
  synced: boolean
  /** Unchanged rows that only get tied to the file, so a later import knows them. */
  links: number
  /** Fingerprint of the plan; a commit sends it back and gets 409 if the plan changed. */
  check: string
}

export interface ImportResult extends ImportPreviewData {
  /** What a commit wrote; empty on a preview. */
  saved: Array<{ name: string; updated: boolean }>
  committed: number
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
