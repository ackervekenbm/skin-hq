// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { formatEuro } from './format'
import { steamNetFromBuyerPrice } from '../shared/fees'
import type { DumpResult } from '../shared/dump'

/** POST /api/dump/quote; all prices buyer side except net_cents (what you get per copy). */
export interface DumpQuote {
  market_hash_name: string
  count: number
  skipped: Array<{ assetid: string; message: string }>
  fill_cents: number | null
  net_cents: number
  top_bid_cents: number | null
  lowest_sell_cents: number | null
  below_market: boolean
  problem: 'thin' | 'too_cheap' | null
}

export type { DumpResult } from '../shared/dump'

/** True when the quote can be sent as a dump at all (ticking the below-market box aside). */
export const dumpable = (q: DumpQuote): boolean => q.count > 0 && q.problem == null && q.fill_cents != null

/** What to tell you before you confirm: a thin book, the cost of going down the book, the gap to the market, a loss. */
export function dumpWarnings(q: DumpQuote, paid: Array<number | null | undefined>): string[] {
  if (q.count === 0) return []
  if (q.problem === 'thin') return [`Not enough buy orders for ${q.count} ${q.count === 1 ? 'copy' : 'copies'}.`]
  if (q.problem === 'too_cheap' || q.fill_cents == null) return ['The buy orders are under €0.03: too cheap to sell.']
  const out: string[] = []
  const fill = q.fill_cents
  if (q.top_bid_cents != null && fill < q.top_bid_cents) {
    const cost = q.count * (steamNetFromBuyerPrice(q.top_bid_cents) - q.net_cents)
    out.push(`${q.count} copies need the buy orders down to ${formatEuro(fill)} (top ${formatEuro(q.top_bid_cents)}): you get ${formatEuro(cost)} less than at the top.`)
  }
  if (q.below_market) {
    out.push(
      q.lowest_sell_cents == null
        ? 'There is no sell listing to compare with.'
        : `${Math.round((fill / q.lowest_sell_cents - 1) * 100)}% vs. the lowest listing (${formatEuro(q.lowest_sell_cents)}).`,
    )
  }
  const losses = paid.filter((p): p is number => p != null && q.net_cents < p)
  if (losses.length) {
    const less = losses.reduce((sum, p) => sum + p - q.net_cents, 0)
    out.push(`${losses.length === 1 ? 'You get' : `${losses.length} copies get`} ${formatEuro(less)} less than you paid.`)
  }
  return out
}

/** One line per stale outcome. */
export function staleText(r: Extract<DumpResult, { status: 'stale' }>): string {
  if (r.reason === 'thin') return 'not enough buy orders any more'
  if (r.reason === 'too_cheap') return 'the buy orders dropped under €0.03'
  const fresh = r.fresh_bid_cents == null ? '' : `${formatEuro(r.fresh_bid_cents)} (you'd get ${formatEuro(r.fresh_net_cents)})`
  if (r.reason === 'below_market') return `more than 20% under the lowest listing now. Re-quote and tick the box to sell at ${fresh}`
  return `the buy order dropped to ${fresh}`
}

/**
 * The /api/dump body for this quote, or null when it can't be sent. A tick
 * consents to the quoted fill price only: the server refuses a lower one.
 */
export function dumpBody(ids: string[], q: DumpQuote, acceptBelow: boolean) {
  if (!dumpable(q) || (q.below_market && !acceptBelow)) return null
  return { assetids: ids, expected_cents: q.fill_cents!, accept_below_market_cents: q.below_market ? q.fill_cents : null }
}
