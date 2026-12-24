// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// What the Buys & sales page shows of the rows: filters, search, order and the
// wording of amounts. Pure, so it is tested without a browser.

import { depositFor, eurAtDeposit, type Deposit, type LedgerRow, type LedgerStatus, type RateSource } from '../shared/ledger'
import { formatEuro, formatPnl, paidToCents } from './format'

export type ViewRow = LedgerRow & { status: LedgerStatus }

export type LedgerFilter = 'all' | 'owned' | 'sold' | 'consumables' | 'used' | 'check' | 'float'

export const hasNoFloat = (r: ViewRow): boolean => r.kind === 'item' && !(r.float_value != null && r.float_value > 0)

export const LEDGER_FILTERS: Array<{ id: LedgerFilter; label: string; match: (r: ViewRow) => boolean }> = [
  { id: 'all', label: 'All', match: () => true },
  { id: 'owned', label: 'Owned', match: (r) => r.status === 'owned' },
  { id: 'sold', label: 'Sold', match: (r) => r.status === 'sold' },
  { id: 'consumables', label: 'Consumables', match: (r) => r.kind === 'consumable' },
  { id: 'used', label: 'Used', match: (r) => r.status === 'used' },
  { id: 'check', label: 'To check', match: (r) => r.status === 'check' },
  { id: 'float', label: 'Float missing', match: hasNoFloat },
]

export const STATUS_LABEL: Record<LedgerStatus, string> = {
  sold: 'Sold',
  used: 'Used',
  consumable: 'Consumable',
  owned: 'Owned',
  check: 'To check',
}

export const RATE_LABEL: Record<RateSource, string> = {
  manual: 'your euros',
  deposit: 'deposit rate',
  ecb: 'bank rate',
  estimate: 'estimate',
}

/** Sale minus buy; null unless both are known and the sale is sure. */
export const profitOf = (r: ViewRow): number | null =>
  r.sold_cents == null || r.bought_cents == null || r.sold_state === 'probable' ? null : r.sold_cents - r.bought_cents

export const dateOf = (r: ViewRow): string | null => r.sold_at ?? r.bought_at
export const whereOf = (r: ViewRow): string | null => r.sold_on ?? r.source

export type SortKey = 'item' | 'float' | 'bought' | 'sold' | 'profit' | 'date' | 'where'
export interface Sort {
  key: SortKey
  desc: boolean
}

const SORT_VALUE: Record<SortKey, (r: ViewRow) => string | number | null> = {
  item: (r) => r.name,
  float: (r) => r.float_value,
  bought: (r) => r.bought_cents,
  sold: (r) => r.sold_cents,
  profit: profitOf,
  date: dateOf,
  where: whereOf,
}

/** The rows of one filter and search, sorted. Rows without the sorted value come last either way. */
export function viewRows(rows: ViewRow[], filter: LedgerFilter, query: string, sort: Sort): ViewRow[] {
  const match = LEDGER_FILTERS.find((f) => f.id === filter)!.match
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const value = SORT_VALUE[sort.key]
  return rows
    .filter((r) => {
      if (!match(r)) return false
      const hay = [r.name, r.source, r.sold_on, r.notes].join(' ').toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    .sort((a, b) => {
      const x = value(a)
      const y = value(b)
      if (x == null || y == null) return x == null ? (y == null ? b.id - a.id : 1) : -1
      const order = typeof x === 'number' ? x - (y as number) : x.localeCompare(y as string)
      return (sort.desc ? -order : order) || b.id - a.id
    })
}

/** An unknown amount is an en dash, never €0. */
export const euroOrDash = (cents: number | null): string => (cents == null ? '–' : formatEuro(cents))
export const signedEuro = (cents: number): string => formatPnl(cents, 0)

export const formatDay = (iso: string): string =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** A typed amount in cents (€ or $, comma or dot); null when it isn't one. */
export const typedCents = (input: string): number | null => paidToCents(input.replace('$', ''))

/** What a dollar amount will roughly cost in euros: the deposit of that date, else today's rate. */
export function estimateEur(usdCents: number, date: string, deposits: Deposit[], eurUsd: number): { cents: number; from: 'deposit' | 'today' } {
  const deposit = depositFor(deposits, date)
  return deposit ? { cents: eurAtDeposit(usdCents, deposit), from: 'deposit' } : { cents: Math.round(usdCents / eurUsd), from: 'today' }
}
