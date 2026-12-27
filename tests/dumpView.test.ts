// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { dumpable, dumpBody, dumpWarnings, staleText, type DumpQuote } from '../src/client/dump'

const q = (over: Partial<DumpQuote> = {}): DumpQuote => ({
  market_hash_name: 'Revolution Case', count: 1, skipped: [], fill_cents: 100, net_cents: 88,
  top_bid_cents: 100, lowest_sell_cents: 110, below_market: false, problem: null, ...over,
})

describe('dumpWarnings', () => {
  it('says nothing for a plain single copy at the top bid', () => {
    expect(dumpWarnings(q(), [null, undefined])).toEqual([])
    expect(dumpable(q())).toBe(true)
  })

  it('names the cost of going down the book', () => {
    // net(100) = 88, net(90) = 79: 3 copies give 3 × 9 cents away.
    expect(dumpWarnings(q({ count: 3, fill_cents: 90, net_cents: 79 }), [])).toEqual([
      '3 copies need the buy orders down to €0.90 (top €1.00): you get €0.27 less than at the top.',
    ])
  })

  it('stops at a thin or too cheap book', () => {
    expect(dumpWarnings(q({ count: 2, problem: 'thin', fill_cents: null }), [])).toEqual(['Not enough buy orders for 2 copies.'])
    expect(dumpWarnings(q({ problem: 'thin', fill_cents: null }), [])).toEqual(['Not enough buy orders for 1 copy.'])
    expect(dumpWarnings(q({ problem: 'too_cheap', fill_cents: 2 }), [])[0]).toMatch(/too cheap/)
    expect(dumpable(q({ problem: 'thin', fill_cents: null }))).toBe(false)
    expect(dumpWarnings(q({ count: 0 }), [])).toEqual([])
  })

  it('shows the gap to the lowest listing when the server flags it', () => {
    expect(dumpWarnings(q({ below_market: true, lowest_sell_cents: 147 }), [])).toEqual(['-32% vs. the lowest listing (€1.47).'])
    expect(dumpWarnings(q({ below_market: true, lowest_sell_cents: null }), [])).toEqual(['There is no sell listing to compare with.'])
  })

  it('warns about copies sold under what you paid', () => {
    expect(dumpWarnings(q(), [100])).toEqual(['You get €0.12 less than you paid.'])
    expect(dumpWarnings(q({ count: 3 }), [100, 88, 90])).toEqual(['2 copies get €0.14 less than you paid.'])
  })
})

describe('staleText', () => {
  const s = { assetid: '1', status: 'stale' as const, expected_cents: 100, fresh_bid_cents: 90, fresh_net_cents: 79 }
  it('explains each reason', () => {
    expect(staleText({ ...s, reason: 'dropped' })).toBe("the buy order dropped to €0.90 (you'd get €0.79)")
    expect(staleText({ ...s, reason: 'below_market' })).toMatch(/Re-quote and tick the box to sell at €0.90/)
    expect(staleText({ ...s, reason: 'thin', fresh_bid_cents: null })).toMatch(/not enough/)
    expect(staleText({ ...s, reason: 'too_cheap' })).toMatch(/0.03/)
  })
})

describe('dumpBody', () => {
  it('sends the quoted price, and consent below the market only for that price when ticked', () => {
    expect(dumpBody(['1'], q(), false)).toEqual({ assetids: ['1'], expected_cents: 100, accept_below_market_cents: null })
    expect(dumpBody(['1'], q(), true)).toEqual({ assetids: ['1'], expected_cents: 100, accept_below_market_cents: null })
    expect(dumpBody(['1'], q({ below_market: true }), false)).toBeNull()
    expect(dumpBody(['1'], q({ below_market: true, fill_cents: 70 }), true)).toEqual({ assetids: ['1'], expected_cents: 70, accept_below_market_cents: 70 })
    expect(dumpBody(['1'], q({ problem: 'thin', fill_cents: null }), true)).toBeNull()
  })
})
