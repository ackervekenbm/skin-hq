// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { netFromPrice, priceForNet, snap, steamBuyerPriceFromSeller, type Venue } from '../src/shared/fees'
import type { Confidence, SoldReference } from '../src/shared/sold'
import {
  DUMP_CANDIDATE_MAX_CENTS,
  DUMP_CANDIDATE_MIN_VOLUME,
  isDumpCandidate,
  listingDrift,
  premiumGap,
  resolveStrategy,
  strategyIndex,
  suggestTraderPrice,
  type StrategyRow,
  type TraderInput,
} from '../src/shared/strategy'

const sold = (reference_cents: number, confidence: Confidence = 'high', n = 34, source: 'steam' | 'csfloat' = 'steam'): SoldReference => ({
  source,
  reference_cents,
  n,
  n_eff: n,
  confidence,
  window_days: 7,
  newest_at: null,
})
const input = (over: Partial<TraderInput>): TraderInput => ({
  venue: 'steam',
  sold: null,
  lowest_cents: null,
  highest_buy_cents: null,
  own_listing_cents: null,
  paid_cents: null,
  ...over,
})
const suggest = (over: Partial<TraderInput>) => suggestTraderPrice(input(over))
const list = (over: Partial<TraderInput>) => {
  const s = suggest(over)
  if (s.kind !== 'list') throw new Error(`expected list, got ${JSON.stringify(s)}`)
  return s
}

describe('netFromPrice / priceForNet / snap', () => {
  it.each<Venue>(['steam', 'csfloat', 'skinport'])('%s: priceForNet is the smallest price netting at least the net, for 1…10000', (v) => {
    for (let n = 1; n <= 10_000; n++) {
      const p = priceForNet(v, n)
      if (netFromPrice(v, p) < n || netFromPrice(v, p - 1) >= n) throw new Error(`${v} net ${n}: price ${p}`)
      if (snap(v, p) !== p) throw new Error(`${v} net ${n}: ${p} is not reachable`)
    }
  })

  it.each<Venue>(['steam', 'csfloat', 'skinport'])('%s: snap only goes down, to a reachable price, for 3…10000', (v) => {
    for (let b = 3; b <= 10_000; b++) {
      const s = snap(v, b)
      if (s > b || snap(v, s) !== s || netFromPrice(v, s) !== netFromPrice(v, b)) throw new Error(`${v} ${b} → ${s}`)
    }
  })

  it('knows the Steam numbers', () => {
    expect(priceForNet('steam', 1)).toBe(3)
    expect(priceForNet('steam', 1000)).toBe(1150)
    expect(netFromPrice('steam', 1150)).toBe(1000)
    expect(snap('steam', 1149)).toBeLessThan(1149)
    expect(priceForNet('csfloat', 98)).toBe(100)
    expect(priceForNet('csfloat', 0)).toBe(0)
  })
})

describe('suggestTraderPrice (Steam)', () => {
  it('lists 2% over the 7-day median when that is under the lowest listing', () => {
    const s = list({ sold: sold(1000), lowest_cents: 1100 })
    expect(s).toMatchObject({
      buyer_cents: 1020,
      net_cents: netFromPrice('steam', 1020),
      confidence: 'high',
      clamped: null,
    })
    expect(s.reason).toBe('2% over the 7-day Steam median (€10.00, 34 sales)')
  })

  it('caps 1 cent under the lowest listing, snapped to a reachable price', () => {
    const s = list({ sold: sold(1000), lowest_cents: 1000 })
    expect(s.clamped).toBe('lowest')
    expect(s.buyer_cents).toBeLessThanOrEqual(999)
    expect(snap('steam', s.buyer_cents)).toBe(s.buyer_cents)
    expect(s.reason).toContain('capped 1 cent under the lowest listing')
  })

  it('undercuts the lowest listing by a cent without sales, at low confidence', () => {
    const s = list({ lowest_cents: 1000 })
    expect(s.buyer_cents).toBe(snap('steam', 999))
    expect(s.confidence).toBe('low')
    expect(s.reason).toContain('1 cent under the lowest listing (no recent sales)')
    expect(s.reason).toContain('few comparable sales')
  })

  it('has nothing to say without sales or listings', () => {
    expect(suggest({ paid_cents: 500 })).toEqual({
      kind: 'none',
      reason: 'No recent sales or listings to price from.',
    })
  })

  it('raises to what you paid when no competing listing is known', () => {
    const s = list({ sold: sold(1000), paid_cents: 1000 })
    expect(s).toMatchObject({
      buyer_cents: 1150,
      net_cents: 1000,
      clamped: 'paid',
    })
    expect(s.reason).toContain('you paid')
  })

  it('holds when getting back what you paid needs a price over the lowest listing, and lists exactly at the cap', () => {
    const hold = suggest({
      sold: sold(1000),
      lowest_cents: 1150,
      paid_cents: 1000,
    })
    expect(hold).toMatchObject({
      kind: 'hold',
      floor_buyer_cents: steamBuyerPriceFromSeller(1000),
    })
    if (hold.kind === 'hold') expect(hold.reason).toContain('Steam wallet money')
    expect(list({ sold: sold(1000), lowest_cents: 1151, paid_cents: 1000 })).toMatchObject({
      buyer_cents: 1150,
      net_cents: 1000,
      clamped: 'paid',
    })
  })

  it('holds when the lowest listing is already at the minimum price', () => {
    const s = suggest({ lowest_cents: 3 })
    expect(s).toMatchObject({ kind: 'hold', floor_buyer_cents: 3 })
    if (s.kind === 'hold') expect(s.reason).toContain('lowest price you can list at')
  })

  it('lists at the 3-cent minimum, not under it', () => {
    expect(list({ lowest_cents: 4 })).toMatchObject({
      buyer_cents: 3,
      net_cents: 1,
    })
    expect(list({ sold: sold(1) })).toMatchObject({
      buyer_cents: 3,
      net_cents: 1,
      clamped: null,
    })
  })

  it('ignores the lowest listing only when it is exactly your own', () => {
    const own = list({
      sold: sold(1000),
      lowest_cents: 1000,
      own_listing_cents: 1000,
    })
    expect(own).toMatchObject({ buyer_cents: 1020, clamped: null })
    expect(own.reason).toContain('your listing is the lowest')
    // The snapshot predates your cheaper relist: 1000 is a competitor's listing.
    expect(list({ sold: sold(1000), lowest_cents: 1000, own_listing_cents: 950 }).buyer_cents).toBeLessThanOrEqual(999)
  })

  it('nets more than the top buy order', () => {
    const s = list({
      sold: sold(1000),
      lowest_cents: 1100,
      highest_buy_cents: 1050,
    })
    expect(s.clamped).toBe('bid')
    expect(s.buyer_cents).toBe(priceForNet('steam', netFromPrice('steam', 1050) + 1))
    expect(s.confidence).toBe('low')
    expect(s.reason).toContain("recent sales are below today's buy orders")
    expect(s.reason).toContain('a buy order already pays €10.50; Dump sells now')
  })

  it('points to Dump when a buy order sits within a cent of the lowest listing', () => {
    expect(
      suggest({
        sold: sold(1000),
        lowest_cents: 1100,
        highest_buy_cents: 1099,
      }),
    ).toEqual({
      kind: 'none',
      reason: 'A buy order already pays €10.99, within a cent of the lowest listing: Dump sells now.',
    })
  })

  it('takes the premium as a parameter', () => {
    expect(list({ sold: sold(1000), lowest_cents: 2000, premium_pct: 0 }).buyer_cents).toBe(1000)
    const five = list({ sold: sold(1000), lowest_cents: 2000, premium_pct: 5 })
    expect(five.buyer_cents).toBe(snap('steam', 1050))
    expect(five.reason).toContain('5% over')
  })

  it('falls back to the lowest listing on few sales, and keeps a thin median only without one', () => {
    const thin = list({ sold: sold(500, 'low', 3), lowest_cents: 1100 })
    expect(thin.buyer_cents).toBe(snap('steam', 1099))
    expect(thin.confidence).toBe('low')
    expect(thin.reason).toContain('only 3 recent sales (€5.00)')
    const alone = list({ sold: sold(500, 'low', 3) })
    expect(alone.buyer_cents).toBe(snap('steam', 510))
    expect(alone.reason).toContain('few comparable sales')
    expect(list({ sold: sold(1000, 'medium', 8), lowest_cents: 1100 }).confidence).toBe('medium')
  })

  it('never nets under what you paid, for paid 0…2000 against a fixed market', () => {
    for (let paid = 0; paid <= 2000; paid++) {
      const s = suggest({
        sold: sold(1000),
        lowest_cents: 1500,
        highest_buy_cents: 800,
        paid_cents: paid,
      })
      if (s.kind === 'list') {
        if (s.net_cents < paid || s.buyer_cents > 1499) throw new Error(`paid ${paid}: ${JSON.stringify(s)}`)
      } else if (s.kind !== 'hold' || priceForNet('steam', paid) <= 1499) throw new Error(`paid ${paid}: ${JSON.stringify(s)}`)
    }
  })

  it('always nets more than the bid, also where the bid + 1 cent is unreachable (bids 3…5000)', () => {
    for (let bid = 3; bid <= 5000; bid++) {
      const s = list({ sold: sold(1), highest_buy_cents: bid })
      if (s.net_cents <= netFromPrice('steam', bid) || snap('steam', s.buyer_cents) !== s.buyer_cents)
        throw new Error(`bid ${bid}: ${JSON.stringify(s)}`)
    }
  })

  it('keeps its promises on a random market', () => {
    let seed = 42
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n)
    for (let k = 0; k < 20_000; k++) {
      const lowest = rnd(4) ? 3 + rnd(3000) : null
      const bid = rnd(3) && lowest != null ? 3 + rnd(lowest) : null
      const paid = rnd(2) ? rnd(3000) : null
      const own = rnd(4) === 0 ? lowest : null
      const ref = rnd(4) ? 1 + rnd(3000) : null
      const s = suggest({
        sold: ref ? sold(ref, rnd(2) ? 'low' : 'high') : null,
        lowest_cents: lowest,
        highest_buy_cents: bid,
        paid_cents: paid,
        own_listing_cents: own,
      })
      const cap = lowest != null && own !== lowest ? lowest - 1 : null
      if (s.kind !== 'list') continue
      const bad =
        s.net_cents < (paid ?? 0) ||
        (cap != null && s.buyer_cents > cap) ||
        (bid != null && s.net_cents <= netFromPrice('steam', bid)) ||
        snap('steam', s.buyer_cents) !== s.buyer_cents ||
        s.buyer_cents < 3 ||
        s.net_cents !== netFromPrice('steam', s.buyer_cents)
      if (bad) throw new Error(`market ${JSON.stringify({ lowest, bid, paid, own, ref })}: ${JSON.stringify(s)}`)
    }
  })

  it("doesn't cap a float-weighted CSFloat reference (venue wiring follows #128)", () => {
    const s = list({
      venue: 'csfloat',
      sold: sold(1000, 'high', 10, 'csfloat'),
      lowest_cents: 900,
    })
    expect(s).toMatchObject({
      buyer_cents: 1020,
      net_cents: netFromPrice('csfloat', 1020),
      clamped: null,
    })
    expect(s.reason).toContain('CSFloat sales')
  })
})

describe('resolveStrategy', () => {
  const row = (assetid: string, strategy: StrategyRow['strategy'], hash = 'AK'): StrategyRow => ({
    market_hash_name: hash,
    assetid,
    strategy,
    updated_at: '',
  })
  it('prefers the copy, then the skin, then none', () => {
    const rows = strategyIndex([row('', 'trader'), row('1', 'premium'), row('', 'dump', 'M4')])
    expect(resolveStrategy(rows, 'AK', '1')).toEqual({
      strategy: 'premium',
      scope: 'asset',
    })
    expect(resolveStrategy(rows, 'AK', '2')).toEqual({
      strategy: 'trader',
      scope: 'name',
    })
    expect(resolveStrategy(rows, 'AWP', '1')).toEqual({
      strategy: null,
      scope: null,
    })
    expect(resolveStrategy(strategyIndex([row('1', 'premium')]), 'AK', '')).toEqual({
      strategy: null,
      scope: null,
    })
  })
})

describe('isDumpCandidate', () => {
  const base = {
    strategy: null,
    sellable: true,
    lowest_cents: DUMP_CANDIDATE_MAX_CENTS,
    volume: DUMP_CANDIDATE_MIN_VOLUME,
    highest_buy_cents: 180,
  }
  it('takes cheap, liquid, sellable items with a buy order near the market', () => {
    expect(isDumpCandidate(base)).toBe(true)
    expect(isDumpCandidate({ ...base, lowest_cents: DUMP_CANDIDATE_MAX_CENTS + 1 })).toBe(false)
    expect(isDumpCandidate({ ...base, volume: DUMP_CANDIDATE_MIN_VOLUME - 1 })).toBe(false)
    expect(isDumpCandidate({ ...base, volume: null })).toBe(false)
    expect(isDumpCandidate({ ...base, highest_buy_cents: null })).toBe(false)
    expect(isDumpCandidate({ ...base, lowest_cents: null })).toBe(false)
    expect(isDumpCandidate({ ...base, strategy: 'trader' })).toBe(false)
    expect(isDumpCandidate({ ...base, sellable: false })).toBe(false)
    // Dump's own "more than 20% under the market" line: 160 is exactly 80% of 200.
    expect(isDumpCandidate({ ...base, highest_buy_cents: 160 })).toBe(true)
    expect(isDumpCandidate({ ...base, highest_buy_cents: 159 })).toBe(false)
  })
})

describe('premiumGap / listingDrift', () => {
  it('compares with recent sales, else the lowest listing', () => {
    expect(premiumGap(1180, sold(1000), 900)).toEqual({
      pct: 18,
      vs: 'sold',
      ref_cents: 1000,
    })
    expect(premiumGap(990, null, 900)).toEqual({
      pct: 10,
      vs: 'lowest',
      ref_cents: 900,
    })
    expect(premiumGap(990, null, null)).toBeNull()
  })
  it('measures a listing against the suggestion', () => {
    expect(listingDrift(1030, 1000)).toBeCloseTo(3)
    expect(listingDrift(970, 1000)).toBeCloseTo(-3)
  })
})
