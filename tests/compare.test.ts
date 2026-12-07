// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ItemRow, MyListingRow, PriceSnapshotRow } from '../src/server/db'

const dbMock = vi.hoisted(() => ({
  latestPriceSnapshots: vi.fn(),
  listItems: vi.fn((): ItemRow[] => []),
  listMyListings: vi.fn((): MyListingRow[] => []),
}))
const priceMock = vi.hoisted(() => ({ registeredSnapshots: vi.fn() }))
vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/price', () => priceMock)

const { buildCompare } = await import('../src/server/compare')

const HASH = 'AK-47 | Redline (Field-Tested)'
const snap = (over: Partial<PriceSnapshotRow>): PriceSnapshotRow =>
  ({ market_hash_name: HASH, provider: 'steam', lowest_cents: null, had_error: 0, note: null, fetched_at: 'T', stickers: null, ...over }) as PriceSnapshotRow
const withSnapshots = (...rows: PriceSnapshotRow[]) =>
  priceMock.registeredSnapshots.mockReturnValue({ byItem: new Map([[HASH, new Map(rows.map((r) => [r.provider, r]))]]), latestAt: null })

beforeEach(() => {
  dbMock.listItems.mockReturnValue([{ market_hash_name: HASH, name: 'AK-47 | Redline', icon_url: 'icon' } as ItemRow])
  dbMock.listMyListings.mockReturnValue([])
  withSnapshots()
})

describe('buildCompare', () => {
  it('returns null for an item we do not own', () => {
    expect(buildCompare('Nope')).toBeNull()
  })

  it('nets both venues in EUR and names the best one', () => {
    withSnapshots(
      snap({ provider: 'steam', lowest_cents: 1150, volume: 40, highest_buy_cents: 1000, buy_count: 7 }),
      snap({ provider: 'csfloat', lowest_cents: 1050, float_value: 0.2, paint_seed: 3, highest_buy_cents: 900, stickers: '[{"name":"Crown","slot":1},{"slot":2}]' }),
    )
    const row = buildCompare(HASH)!
    expect(row.steam).toMatchObject({ provider: 'steam', lowest_cents: 1150, net_cents: 1000, volume: 40, buy_count: 7, error: undefined })
    expect(row.csfloat).toMatchObject({ provider: 'csfloat', net_cents: 1029, float_value: 0.2, highest_buy_cents: 900, stickers: [{ name: 'Crown', slot: 1 }] })
    expect(row.best).toMatchObject({ venue: 'csfloat', net_cents: 1029, runnerUp: 'steam' })
    expect(row.best!.deltaPercent).toBeCloseTo(2.9, 5)
  })

  it('still names a best venue with one price, without a runner-up', () => {
    withSnapshots(snap({ provider: 'steam', lowest_cents: 1150 }))
    const row = buildCompare(HASH)!
    expect(row.csfloat).toBeNull()
    expect(row.best).toEqual({ venue: 'steam', net_cents: 1000, runnerUp: null, deltaPercent: null })
  })

  it('shows error rows as errors and leaves them out of the best net', () => {
    withSnapshots(snap({ provider: 'steam', had_error: 1, note: 'HTTP error 429' }), snap({ provider: 'csfloat', had_error: 1, stickers: 'not json' }))
    const row = buildCompare(HASH)!
    expect(row.steam).toMatchObject({ lowest_cents: null, net_cents: null, error: 'HTTP error 429' })
    expect(row.csfloat).toMatchObject({ error: 'no data', stickers: null })
    expect(row.best).toBeNull()
  })

  it('reports an empty Steam side with no data at all', () => {
    expect(buildCompare(HASH)).toMatchObject({ steam: { lowest_cents: null, fetched_at: null }, csfloat: null, best: null, listed: false })
  })

  it('picks our cheapest listing', () => {
    dbMock.listMyListings.mockReturnValue([
      { listingid: '1', market_hash_name: HASH, price_cents: 900 },
      { listingid: '2', market_hash_name: HASH, price_cents: 800 },
      { listingid: '3', market_hash_name: 'Other', price_cents: 1 },
    ] as MyListingRow[])
    expect(buildCompare(HASH)).toMatchObject({ listed: true, listing_price_cents: 800 })
  })
})
