// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { bestCashOut, csfloatNetFromPrice, plausibleRate, steamBuyerPriceFromSeller, steamNetFromBuyerPrice, usdToEurCents } from '../src/server/fees'
import { skinportNetFromPrice, underpriced } from '../src/shared/fees'
import { usdToCents } from '../src/shared/money'

describe('steamBuyerPriceFromSeller', () => {
  it('charges the 5% transaction fee and 10% publisher fee on top', () => {
    expect(steamBuyerPriceFromSeller(10000)).toBe(10000 + 500 + 1000)
  })

  it('floors each fee component at $0.01', () => {
    expect(steamBuyerPriceFromSeller(1)).toBe(3)
    expect(steamBuyerPriceFromSeller(10)).toBe(12)
  })
})

describe('steamNetFromBuyerPrice', () => {
  it('inverts the buyer price back to the seller net', () => {
    expect(steamNetFromBuyerPrice(steamBuyerPriceFromSeller(10000))).toBe(10000)
    expect(steamNetFromBuyerPrice(steamBuyerPriceFromSeller(1))).toBe(1)
  })

  it('matches the live compare value for the Skeleton Knife listing', () => {
    expect(steamNetFromBuyerPrice(76960)).toBe(66922)
  })

  it('never lands above the buyer price and at most 2 cents under it, for every bid from 3 to 200000', () => {
    // Dump sends this net for a buy order: above the bid it would not fill, far under it gives money away.
    for (let b = 3; b <= 200_000; b++) {
      const buyer = steamBuyerPriceFromSeller(steamNetFromBuyerPrice(b))
      if (buyer > b || buyer < b - 2) throw new Error(`bid ${b}: buyers would see ${buyer}`)
    }
    expect(steamNetFromBuyerPrice(3)).toBe(1)
    expect(steamNetFromBuyerPrice(2)).toBe(0)
  })

  it('returns 0 for non-positive or non-finite inputs', () => {
    expect(steamNetFromBuyerPrice(0)).toBe(0)
    expect(steamNetFromBuyerPrice(-500)).toBe(0)
    expect(steamNetFromBuyerPrice(Number.NaN)).toBe(0)
    expect(steamNetFromBuyerPrice(Number.POSITIVE_INFINITY)).toBe(0)
  })
})

describe('csfloatNetFromPrice', () => {
  it('deducts the 2% seller fee', () => {
    expect(csfloatNetFromPrice(10000)).toBe(9800)
    expect(csfloatNetFromPrice(56000)).toBe(54880)
  })

  it('returns 0 for non-positive input', () => {
    expect(csfloatNetFromPrice(0)).toBe(0)
    expect(csfloatNetFromPrice(-1)).toBe(0)
  })
})

describe('skinportNetFromPrice', () => {
  it('deducts the 8% seller fee, flooring to the cent', () => {
    expect(skinportNetFromPrice(10000)).toBe(9200)
    expect(skinportNetFromPrice(596)).toBe(548)
    expect(skinportNetFromPrice(0)).toBe(0)
  })
})

describe('plausibleRate', () => {
  it('keeps a believable rate and replaces anything else with 1.1', () => {
    expect(plausibleRate(1.17)).toBe(1.17)
    expect(plausibleRate(Number('1,10'))).toBe(1.1)
    expect(plausibleRate(0)).toBe(1.1)
    expect(plausibleRate(110)).toBe(1.1)
  })
})

describe('usdToEurCents', () => {
  it('divides by the USD-per-EUR rate and rounds to the cent', () => {
    expect(usdToEurCents(1250, 1.25)).toBe(1000)
    expect(usdToEurCents(110, 1.1)).toBe(100)
    expect(usdToEurCents(66921, 1.1)).toBe(60837)
  })
})

describe('bestCashOut', () => {
  it('picks the venue that nets the most and says by how much it beats the runner-up', () => {
    // Steam €11.50 nets €10.00; CSFloat €10.50 nets €10.29.
    const best = bestCashOut({ steam: 1150, csfloat: 1050 })
    expect(best).toMatchObject({ venue: 'csfloat', net_cents: 1029, runnerUp: 'steam' })
    expect(best!.deltaPercent).toBeCloseTo(2.9, 5)
  })

  it('ranks all three venues', () => {
    expect(bestCashOut({ steam: 1150, csfloat: 1000, skinport: 1200 })).toMatchObject({ venue: 'skinport', net_cents: 1104, runnerUp: 'steam' })
  })

  it('answers for a single venue, without a runner-up', () => {
    expect(bestCashOut({ steam: 1150, csfloat: null })).toEqual({ venue: 'steam', net_cents: 1000, runnerUp: null, deltaPercent: null })
  })

  it('gives a tie to the earlier venue with a delta of 0', () => {
    // CSFloat 1000 nets 980; Skinport 1066 nets 980.
    expect(bestCashOut({ skinport: 1066, csfloat: 1000 })).toEqual({ venue: 'csfloat', net_cents: 980, runnerUp: 'skinport', deltaPercent: 0 })
  })

  it('ignores prices that net nothing, so the delta never divides by zero', () => {
    expect(bestCashOut({ steam: 1, csfloat: 1000 })).toMatchObject({ venue: 'csfloat', runnerUp: null, deltaPercent: null })
    expect(bestCashOut({ steam: 0, csfloat: null })).toBeNull()
    expect(bestCashOut({})).toBeNull()
  })
})

describe('underpriced', () => {
  // Floor €10.00 at 1.10 = $11.00; 80% of it is $8.80.
  it('is true only more than 20% under the CSFloat floor', () => {
    expect(underpriced(880, 1000, null, 1.1)).toBe(false)
    expect(underpriced(879, 1000, null, 1.1)).toBe(true)
  })

  it('falls back to the Steam net, and is false with no price to compare with', () => {
    const steamNetUsd = Math.round(steamNetFromBuyerPrice(1150) * 1.1)
    expect(underpriced(Math.floor(steamNetUsd * 0.8), null, 1150, 1.1)).toBe(false)
    expect(underpriced(Math.floor(steamNetUsd * 0.8) - 1, 0, 1150, 1.1)).toBe(true)
    expect(underpriced(3, null, null, 1.1)).toBe(false)
  })
})

describe('usdToCents', () => {
  it.each([
    ['12.34', 1234],
    ['$12', 1200],
    [' 1234.5 ', 123450],
    ['0.03', 3],
  ])('reads %j', (input, cents) => expect(usdToCents(input)).toBe(cents))

  it.each(['12,34', '1,234.56', '12.345', '1e3', '0', '', '-1', '12.'])('refuses %j', (input) => expect(usdToCents(input)).toBeNull())
})
