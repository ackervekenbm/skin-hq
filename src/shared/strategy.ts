// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Strategies (#15): the plan you picked per skin or per copy, which items look
// like Dump candidates, the Premium gap, and the Trader price suggestion. Pure,
// so the grid (server) and the sell box (client) share it. Every price here is
// buyer side, in EUR cents, unless it is called net.

import { belowMarket } from './dump'
import { netFromPrice, priceForNet, snap, type Venue } from './fees'
import type { Confidence, SoldReference } from './sold'

export type Strategy = 'dump' | 'premium' | 'trader'
export const STRATEGIES: readonly Strategy[] = ['dump', 'premium', 'trader']
export const STRATEGY_LABEL: Record<Strategy, string> = {
  dump: 'Dump',
  premium: 'Premium',
  trader: 'Trader',
}

/** A stored pick. assetid '' is the default for every copy of the skin; a row with an assetid overrides it. */
export interface StrategyRow {
  market_hash_name: string
  assetid: string
  strategy: Strategy
  updated_at: string
}

export interface ResolvedStrategy {
  strategy: Strategy | null
  scope: 'asset' | 'name' | null
}

/** The stored picks keyed `hash\0assetid` (`hash\0` for the skin's default), built once per grid. */
export const strategyIndex = (rows: readonly StrategyRow[]): Map<string, Strategy> =>
  new Map(rows.map((r) => [`${r.market_hash_name}\0${r.assetid}`, r.strategy]))

/** This copy's own pick, else the skin's, else none. */
export function resolveStrategy(index: ReadonlyMap<string, Strategy>, hash: string, assetid: string): ResolvedStrategy {
  const own = assetid !== '' ? index.get(`${hash}\0${assetid}`) : undefined
  if (own) return { strategy: own, scope: 'asset' }
  const name = index.get(`${hash}\0`)
  return name ? { strategy: name, scope: 'name' } : { strategy: null, scope: null }
}

/** Dump candidates: cheap (buyer side), liquid (Steam sales per day) and with a buy order to sell into. */
export const DUMP_CANDIDATE_MAX_CENTS = 200
export const DUMP_CANDIDATE_MIN_VOLUME = 20

export interface DumpCandidateInput {
  strategy: Strategy | null
  sellable: boolean
  lowest_cents: number | null | undefined
  volume: number | null | undefined
  highest_buy_cents: number | null | undefined
}

/** An unlabelled, sellable item that Dump would sell without its "under the market" warning. */
export function isDumpCandidate(i: DumpCandidateInput): boolean {
  return (
    i.strategy == null &&
    i.sellable &&
    i.lowest_cents != null &&
    i.lowest_cents <= DUMP_CANDIDATE_MAX_CENTS &&
    (i.volume ?? 0) >= DUMP_CANDIDATE_MIN_VOLUME &&
    i.highest_buy_cents != null &&
    !belowMarket(i.highest_buy_cents, i.lowest_cents)
  )
}

export interface PremiumGap {
  pct: number
  vs: 'sold' | 'lowest'
  ref_cents: number
}

/** How far a Premium listing sits over recent Steam sales, or over the lowest listing without them. */
export function premiumGap(listingBuyerCents: number, sold: SoldReference | null, lowestCents: number | null): PremiumGap | null {
  const [vs, ref] = sold ? (['sold', sold.reference_cents] as const) : (['lowest', lowestCents] as const)
  if (ref == null || ref <= 0) return null
  return { pct: ((listingBuyerCents - ref) / ref) * 100, vs, ref_cents: ref }
}

export const TRADER_PREMIUM_PCT = 2

export interface TraderInput {
  venue: Venue
  /** That venue's recently-sold reference (Steam: the 7-day median). */
  sold: SoldReference | null
  lowest_cents: number | null
  highest_buy_cents: number | null
  /** Your cheapest listing of this skin on that venue, buyer side. */
  own_listing_cents: number | null
  paid_cents: number | null
  premium_pct?: number
}

export type TraderSuggestion =
  | {
      kind: 'list'
      buyer_cents: number
      net_cents: number
      confidence: Confidence
      reason: string
      clamped: 'lowest' | 'paid' | 'bid' | null
    }
  | { kind: 'hold'; floor_buyer_cents: number; reason: string }
  | { kind: 'none'; reason: string }

const eur = (cents: number): string => `€${(cents / 100).toFixed(2)}`

/**
 * A price a little over what the skin recently sold for, under the cheapest
 * competing listing, never netting less than you paid (after the venue's fee;
 * on Steam that is wallet money) and always netting more than the top buy
 * order would. `hold` when getting back what you paid needs a price above the
 * cheapest competing listing; `none` without data, or when a buy order sits
 * within a cent of the lowest listing (Dump sells now).
 */
export function suggestTraderPrice(input: TraderInput): TraderSuggestion {
  const { venue, sold, highest_buy_cents: bid, paid_cents: paid } = input
  const pct = input.premium_pct ?? TRADER_PREMIUM_PCT
  const notes: string[] = []
  let lowest = input.lowest_cents
  // The snapshot can't show the second-lowest listing; a lowest that is exactly yours is no competitor.
  if (lowest != null && lowest === input.own_listing_cents) {
    lowest = null
    notes.push('your listing is the lowest')
  }

  let target: number
  let basis: string
  const where = sold?.source === 'csfloat' ? 'CSFloat sales' : '7-day Steam median'
  if (sold && !(sold.confidence === 'low' && lowest != null)) {
    target = Math.round(sold.reference_cents * (1 + pct / 100))
    basis = `${pct}% over the ${where} (${eur(sold.reference_cents)}, ${sold.n} sales)`
  } else if (lowest != null) {
    target = lowest - 1
    basis = sold
      ? `1 cent under the lowest listing; only ${sold.n} recent sales (${eur(sold.reference_cents)})`
      : '1 cent under the lowest listing (no recent sales)'
  } else {
    return {
      kind: 'none',
      reason: 'No recent sales or listings to price from.',
    }
  }
  let confidence: Confidence = sold?.confidence ?? 'low'
  if (bid != null && target <= bid) {
    confidence = 'low'
    notes.push("recent sales are below today's buy orders")
  }

  // A float-weighted CSFloat reference isn't capped: the lowest CSFloat listing is usually another float.
  const cap = lowest != null && sold?.source !== 'csfloat' ? lowest - 1 : null
  let clamped: 'lowest' | 'paid' | 'bid' | null = null
  let price = target
  if (cap != null && price > cap) {
    price = cap
    clamped = 'lowest'
  }
  price = snap(venue, price)

  // Getting back what you paid (at least 1 cent net: the venue's minimum price) comes before everything else.
  const floor = priceForNet(venue, Math.max(1, paid ?? 0))
  if (cap != null && floor > cap) {
    const why =
      paid != null && paid > 0
        ? `Getting back the ${eur(paid)} you paid (after the fees, in ${venue === 'steam' ? 'Steam wallet money' : 'cash'}) needs buyers to pay ${eur(floor)}`
        : `The lowest price you can list at is ${eur(floor)}`
    return {
      kind: 'hold',
      floor_buyer_cents: floor,
      reason: `${why}, at or above the lowest listing (${eur(cap + 1)}). Hold it, or switch it to Premium.`,
    }
  }
  if (price < floor) {
    price = floor
    if (paid != null && paid > 0) {
      clamped = 'paid'
      notes.push(`raised to get back the ${eur(paid)} you paid`)
    }
  }

  // Listing at or under what a buy order nets gets less than Dump would.
  if (bid != null) {
    const bidFloor = priceForNet(venue, netFromPrice(venue, bid) + 1)
    if (cap != null && bidFloor > cap) {
      return {
        kind: 'none',
        reason: `A buy order already pays ${eur(bid)}, within a cent of the lowest listing: Dump sells now.`,
      }
    }
    if (price < bidFloor) {
      price = bidFloor
      clamped = 'bid'
      notes.push(`a buy order already pays ${eur(bid)}; Dump sells now`)
    }
  }

  if (clamped === 'lowest') notes.push('capped 1 cent under the lowest listing')
  if (confidence === 'low') notes.push('few comparable sales')
  return {
    kind: 'list',
    buyer_cents: price,
    net_cents: netFromPrice(venue, price),
    confidence,
    reason: [basis, ...notes].join('; '),
    clamped,
  }
}

/** How far a listing (buyer side) sits from the suggestion, in percent; positive is over it. */
export const listingDrift = (listingBuyerCents: number, suggestedBuyerCents: number): number =>
  ((listingBuyerCents - suggestedBuyerCents) / suggestedBuyerCents) * 100
