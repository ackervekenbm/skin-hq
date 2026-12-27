// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { portfolioSummary } from '../src/server/portfolio'
import { bestFromPrices } from '../src/shared/fees'

const best = (net_cents: number) => ({ venue: 'csfloat' as const, net_cents, runnerUp: null, deltaPercent: null })

describe('portfolioSummary', () => {
  it('is all zeros for an empty inventory', () => {
    expect(portfolioSummary([])).toEqual({ items: 0, valued: 0, steamNetCents: 0, bestNetCents: 0, withPurchase: 0, costCents: 0, pnlCents: 0, pnlBasisCents: 0 })
  })

  it('values items without purchases and counts unpriced ones as unvalued', () => {
    expect(portfolioSummary([
      { steam_net_cents: 870, best: best(980), paid_cents: null },
      { steam_net_cents: 0, best: null, paid_cents: null },
    ])).toMatchObject({ items: 2, valued: 1, steamNetCents: 870, bestNetCents: 980, withPurchase: 0, pnlBasisCents: 0 })
  })

  it('counts a purchase without a price as cost but leaves it out of the P&L', () => {
    expect(portfolioSummary([
      { steam_net_cents: 1000, best: best(1200), paid_cents: 1500 }, // a €3 loss
      { steam_net_cents: 0, best: null, paid_cents: 700 },
      { steam_net_cents: 0, best: best(50), paid_cents: 0 }, // a drop
    ])).toEqual({ items: 3, valued: 2, steamNetCents: 1000, bestNetCents: 1250, withPurchase: 3, costCents: 2200, pnlCents: -250, pnlBasisCents: 1500 })
  })
})

describe('bestFromPrices', () => {
  it('picks the venue that nets the most from the latest snapshots', () => {
    // Steam €11.50 nets €10.00; CSFloat €10.30 nets €10.09.
    expect(bestFromPrices({ steam: { lowest_cents: 1150 }, csfloat: { lowest_cents: 1030 } })).toMatchObject({ venue: 'csfloat', net_cents: 1009, runnerUp: 'steam' })
    expect(bestFromPrices({ steam: { lowest_cents: null } })).toBeNull()
  })

  it('values the P&L at the Skinport net when Skinport nets the most', () => {
    // Steam €11.50 nets €10.00; CSFloat €10.30 nets €10.09; Skinport €12.00 nets €11.04.
    const b = bestFromPrices({ steam: { lowest_cents: 1150 }, csfloat: { lowest_cents: 1030 }, skinport: { lowest_cents: 1200 } })
    expect(b).toMatchObject({ venue: 'skinport', net_cents: 1104, runnerUp: 'csfloat' })
    expect(portfolioSummary([{ steam_net_cents: 1000, best: b, paid_cents: 1000 }])).toMatchObject({ bestNetCents: 1104, pnlCents: 104 })
  })
})
