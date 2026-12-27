// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ItemRow, SaleRow, SteamDay } from '../src/server/db'
import type { SoldReference } from '../src/shared/sold'

const dbMock = vi.hoisted(() => ({
  getItem: vi.fn((): ItemRow | undefined => undefined),
  listSales: vi.fn((): SaleRow[] => []),
  steamDailyMedians: vi.fn(() => new Map<string, SteamDay[]>()),
}))
const priceMock = vi.hoisted(() => ({ providers: [{ name: 'steam' }, { name: 'csfloat' }] }))
vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/price', () => priceMock)

const { floatWeightedReference, isSalesCandidate, soldFor, soldReference, soldViews, steamAggregateReference } = await import('../src/server/sold')
const { wearBand, wearOf } = await import('../src/shared/sold')

const NOW = new Date('2026-12-08T12:00:00Z')
const FT = 'AK-47 | Redline (Field-Tested)'
const daysAgo = (d: number): string => new Date(NOW.getTime() - d * 86_400_000).toISOString()
const sale = (price_cents: number, float_value: number | null, age = 0, paint_seed: number | null = null): SaleRow => ({
  provider: 'csfloat', sale_id: `${price_cents}-${float_value}-${age}`, market_hash_name: FT, sold_at: daysAgo(age), price_cents, float_value, paint_seed,
})
const ref = (hash: string, float: number | null, sales: SaleRow[]) => floatWeightedReference({ hash, float }, sales, NOW)

describe('wear bands', () => {
  it('reads the wear from the hash and knows its float range', () => {
    expect(wearOf(FT)).toBe('Field-Tested')
    expect(wearBand(FT)).toEqual([0.15, 0.38])
    expect(wearBand('AWP | Asiimov (Battle-Scarred)')).toEqual([0.45, 1])
    expect(wearBand('Sticker | Crown (Foil)')).toBeNull()
    expect(wearBand('★ Karambit')).toBeNull()
  })

  it('only fetches sales for items with a real float in a wear band', () => {
    expect(isSalesCandidate({ market_hash_name: FT, own_float: 0.2 })).toBe(true)
    expect(isSalesCandidate({ market_hash_name: FT, own_float: null })).toBe(false)
    // Charms and vanilla knives decode to float 0 and have no wear band.
    expect(isSalesCandidate({ market_hash_name: "Charm | Lil' SAS", own_float: 0 })).toBe(false)
    expect(isSalesCandidate({ market_hash_name: '★ Karambit', own_float: 0 })).toBe(false)
    expect(isSalesCandidate({ market_hash_name: '★ Karambit', own_float: 0.3 })).toBe(false)
  })
})

describe('floatWeightedReference', () => {
  it('is null without sales, or with only sales older than 90 days', () => {
    expect(ref(FT, 0.2, [])).toBeNull()
    expect(ref(FT, 0.2, [sale(1000, 0.2, 91), sale(1100, 0.2, 200)])).toBeNull()
  })

  it('weights by float closeness: exact numbers on a fixture', () => {
    // FT is 0.23 wide, spread 0.0345: 0.05 away weighs exp(-1.05) = 0.35, 0.15 away hits the 0.01 floor.
    const r = ref(FT, 0.2, [sale(1000, 0.2), sale(1100, 0.25), sale(1500, 0.35)])
    expect(r).toEqual({
      source: 'csfloat', reference_cents: 1000, n: 3, n_eff: 1.36, confidence: 'low', window_days: 90, newest_at: daysAgo(0),
    })
  })

  it('halves a sale every 14 days', () => {
    // 1000 today (w 1) against two 1200s at 14 days (w 0.5 each): the cheaper sale holds exactly half.
    expect(ref(FT, 0.2, [sale(1200, 0.2, 14), sale(1200, 0.2, 14), sale(1000, 0.2)])?.reference_cents).toBe(1000)
    // At 7 days each 1200 weighs 0.71: they outweigh the newer sale.
    expect(ref(FT, 0.2, [sale(1200, 0.2, 7), sale(1200, 0.2, 7), sale(1000, 0.2)])?.reference_cents).toBe(1200)
  })

  it('gives one sale its own price at low confidence', () => {
    expect(ref(FT, 0.2, [sale(1234, 0.21, 3)])).toMatchObject({ reference_cents: 1234, n: 1, confidence: 'low' })
  })

  it('keeps a lone far-float sale as a low-confidence number', () => {
    expect(ref(FT, 0.16, [sale(900, 0.37)])).toMatchObject({ reference_cents: 900, n_eff: 0.01, confidence: 'low' })
  })

  it('uses recency only without an own float, float-less sales included', () => {
    const r = ref(FT, null, [sale(1000, null), sale(1100, 0.3), sale(1200, null)])
    expect(r).toMatchObject({ reference_cents: 1100, n: 3, n_eff: 3, confidence: 'medium' })
  })

  it('ignores a float of 0 or a hash without a wear band', () => {
    // A float-less sale only counts when the own float is ignored.
    expect(ref(FT, 0, [sale(1000, null)])).toMatchObject({ n: 1 })
    expect(ref('★ Karambit', 0.3, [sale(1000, null)])).toMatchObject({ n: 1 })
  })

  it('drops sales it cannot compare: no float, or outside the band', () => {
    expect(ref(FT, 0.2, [sale(1000, null), sale(1100, null)])).toBeNull()
    expect(ref(FT, 0.2, [sale(1000, 0.05), sale(1100, 0.5)])).toBeNull()
    expect(ref(FT, 0.2, [sale(1000, 0.05), sale(1300, 0.2)])).toMatchObject({ reference_cents: 1300, n: 1 })
  })

  it('picks the heavier cluster and is not dragged by a 10x outlier', () => {
    const near = [sale(1000, 0.2), sale(1010, 0.21), sale(990, 0.19)]
    const far = [sale(2000, 0.3), sale(2100, 0.31), sale(2050, 0.32), sale(1990, 0.33)]
    expect(ref(FT, 0.2, [...near, ...far])?.reference_cents).toBe(1000)
    expect(ref(FT, 0.2, [...near, sale(10_000, 0.205)])?.reference_cents).toBe(1000)
  })

  it('takes the cheaper of two equally weighted sales (lower median)', () => {
    expect(ref(FT, 0.2, [sale(1200, 0.2), sale(1000, 0.2)])?.reference_cents).toBe(1000)
  })

  it('clamps a sale dated in the future to age 0', () => {
    expect(ref(FT, 0.2, [sale(1000, 0.2, -2)])).toMatchObject({ n_eff: 1, newest_at: daysAgo(-2) })
  })

  it('sets confidence from the summed weights, not how even they are', () => {
    // Ten sales far from the float: even weights, but less than one comparable sale.
    expect(ref(FT, 0.16, Array.from({ length: 10 }, () => sale(1000, 0.37, 1)))?.confidence).toBe('low')
    // Ten sales at the float, two days old: 10 × 0.91.
    expect(ref(FT, 0.2, Array.from({ length: 10 }, () => sale(1000, 0.2, 2)))).toMatchObject({ n_eff: 9.06, confidence: 'high' })
    expect(ref(FT, 0.2, Array.from({ length: 3 }, () => sale(1000, 0.2)))?.confidence).toBe('medium')
    expect(ref(FT, 0.2, Array.from({ length: 8 }, () => sale(1000, 0.2)))?.confidence).toBe('high')
  })

  it('is never high on stale data', () => {
    // Twelve sales 8 days old sum to 8.08, but nothing sold in the last week.
    expect(ref(FT, 0.2, Array.from({ length: 12 }, () => sale(1000, 0.2, 8)))).toMatchObject({ n_eff: 8.08, confidence: 'medium' })
  })
})

describe('steamAggregateReference', () => {
  const day = (ago: number, median_cents: number, volume: number | null): SteamDay => ({ day: daysAgo(ago).slice(0, 10), median_cents, volume })

  it('is null without days in the last week', () => {
    expect(steamAggregateReference([], NOW)).toBeNull()
    expect(steamAggregateReference([day(8, 1000, 50)], NOW)).toBeNull()
  })

  it('takes the volume-weighted median of the last 7 days', () => {
    const r = steamAggregateReference([day(1, 1000, 10), day(2, 1200, 3), day(3, 900, 0), day(10, 5000, 100), day(0, 1100, null)], NOW)
    // 0-volume days drop out, a day without volume counts once, older days are ignored.
    expect(r).toEqual({
      source: 'steam', reference_cents: 1000, n: 14, n_eff: 14, confidence: 'medium', window_days: 7, newest_at: daysAgo(0).slice(0, 10),
    })
  })

  it('grades confidence by the summed volume', () => {
    expect(steamAggregateReference([day(1, 1000, 20)], NOW)?.confidence).toBe('high')
    expect(steamAggregateReference([day(1, 1000, 5)], NOW)?.confidence).toBe('medium')
    expect(steamAggregateReference([day(1, 1000, 4)], NOW)?.confidence).toBe('low')
  })
})

describe('soldFor', () => {
  const item = { market_hash_name: FT, own_float: 0.2 }
  const steamDays = (volume: number): SteamDay[] => [{ day: daysAgo(1).slice(0, 10), median_cents: 1500, volume }]
  const pick = (sales: SaleRow[], days: SteamDay[]): SoldReference['source'] | null => soldFor(item, sales, days, NOW).primary?.source ?? null
  const many = Array.from({ length: 4 }, () => sale(1000, 0.2))

  it('prefers CSFloat unless it is low-confidence and Steam is not', () => {
    expect(pick(many, steamDays(50))).toBe('csfloat')
    expect(pick([sale(1000, 0.2)], steamDays(50))).toBe('steam')
    expect(pick([sale(1000, 0.2)], steamDays(1))).toBe('csfloat')
    expect(pick([sale(1000, 0.2)], [])).toBe('csfloat')
    expect(pick([], steamDays(1))).toBe('steam')
    expect(pick([], [])).toBeNull()
  })

  it('lists the 20 newest CSFloat sales', () => {
    const sales = Array.from({ length: 25 }, (_, i) => sale(1000 + i, 0.2, i, i))
    const { recent } = soldFor(item, sales, [], NOW)
    expect(recent).toHaveLength(20)
    expect(recent[0]).toEqual({ sold_at: daysAgo(0), price_cents: 1000, float_value: 0.2, paint_seed: 0 })
  })
})

describe('soldViews / soldReference', () => {
  const row = { assetid: '1', market_hash_name: FT, own_float: 0.2 } as ItemRow
  beforeEach(() => {
    vi.clearAllMocks()
    dbMock.listSales.mockReturnValue([sale(1000, 0.2), { ...sale(500, 0.2), market_hash_name: 'Other (Field-Tested)' }])
    dbMock.steamDailyMedians.mockReturnValue(new Map([[FT, [{ day: daysAgo(1).slice(0, 10), median_cents: 1500, volume: 30 }]]]))
  })

  it('groups the stored sales by item from one query each', () => {
    const view = soldViews([row], NOW).get('1')
    expect(view?.csfloat).toMatchObject({ reference_cents: 1000, n: 1 })
    expect(view?.steam).toMatchObject({ reference_cents: 1500, n: 30 })
    expect(dbMock.listSales).toHaveBeenCalledWith('csfloat', daysAgo(90))
  })

  it('leaves CSFloat out once it is no longer asked', () => {
    priceMock.providers = [{ name: 'steam' }]
    try {
      expect(soldViews([row], NOW).get('1')?.csfloat).toBeNull()
      expect(dbMock.listSales).not.toHaveBeenCalled()
    } finally {
      priceMock.providers = [{ name: 'steam' }, { name: 'csfloat' }]
    }
  })

  it('shares one view between copies with the same float', () => {
    const views = soldViews([row, { ...row, assetid: '2' }, { ...row, assetid: '3', own_float: 0.3 }], NOW)
    expect(views.get('2')).toBe(views.get('1'))
    expect(views.get('3')).not.toBe(views.get('1'))
  })

  it('answers one owned item, null for an unknown one', () => {
    expect(soldReference('9', NOW)).toBeNull()
    dbMock.getItem.mockReturnValue(row)
    // One CSFloat sale is low confidence, Steam's 30 sales are not.
    expect(soldReference('1', NOW)).toMatchObject({ primary: { source: 'steam' }, csfloat: { n: 1 } })
    expect(soldReference('1')).not.toBeNull()
  })
})
