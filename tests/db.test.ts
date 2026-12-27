// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { SaleInput } from '../src/server/db'

// db.ts resolves DATA_DIR (and mkdirs it) at module load, so the throwaway
// directory has to exist in the environment before the import runs. vi.hoisted
// runs ahead of module imports but also ahead of our own `node:fs` import, so
// build the path from plain globals and let db.ts create the directory.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-db-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-db-tests'

const db = await import('../src/server/db')

const item = (over: Partial<Parameters<typeof db.upsertItems>[0][number]> = {}): Parameters<typeof db.upsertItems>[0][number] => ({
  assetid: 'A1',
  appid: 730,
  contextid: '2',
  market_hash_name: 'AK-47 | Vulcan',
  name: 'AK-47 | Vulcan',
  type: 'Rifle',
  icon_url: 'https://cdn.example/icon.jpg',
  tradable: 1,
  marketable: 1,
  raw: '{}',
  own_float: null,
  own_seed: null,
  own_stickers: null,
  updated_at: '2026-09-25T00:00:00Z',
  ...over,
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('upsertItems', () => {
  it('persists the fields it inserts', () => {
    db.upsertItems([item({ own_float: 0.0312, own_seed: 812 })])
    const row = db.getItem('A1')
    expect(row?.own_float).toBe(0.0312)
    expect(row?.own_seed).toBe(812)
    expect(row?.contextid).toBe('2')
  })

  // Regression: contextid was in the INSERT column list but missing from the
  // DO UPDATE SET, so an asset's context change was silently dropped. Listing an
  // item moves it 2 -> 16 and cancelling moves it back, which left the grid
  // reading a stale context and made cancelled items disappear.
  it('updates contextid and marketable when an asset changes hands with Steam', () => {
    db.upsertItems([item()])
    db.upsertItems([item({ contextid: '16', marketable: 0 })])

    const row = db.getItem('A1')
    expect(row?.contextid).toBe('16')
    expect(row?.marketable).toBe(0)
  })

  it('moves the context back on cancel', () => {
    db.upsertItems([item({ contextid: '16', marketable: 0 })])
    db.upsertItems([item({ contextid: '2', marketable: 1 })])

    expect(db.getItem('A1')?.contextid).toBe('2')
    expect(db.getItem('A1')?.marketable).toBe(1)
  })

  // Regression: own_float/own_seed/own_stickers come from a best-effort
  // asset_properties pass, so a sync that could not read them arrives with nulls.
  // An unconditional overwrite wiped the stored floats for the whole inventory.
  it('keeps stored floats when a later pass has none for that asset', () => {
    db.upsertItems([item({ own_float: 0.0312, own_seed: 812, own_stickers: '{"stickers":[]}' })])
    db.upsertItems([item({ own_float: null, own_seed: null, own_stickers: null, contextid: '16', marketable: 0 })])

    const row = db.getItem('A1')
    expect(row?.own_float).toBe(0.0312)
    expect(row?.own_seed).toBe(812)
    expect(row?.own_stickers).toBe('{"stickers":[]}')
  })

  it('still overwrites a float when a later pass reports a different one', () => {
    db.upsertItems([item({ own_float: 0.5 })])
    db.upsertItems([item({ own_float: 0.0312 })])

    expect(db.getItem('A1')?.own_float).toBe(0.0312)
  })

  // Stickers follow the same rule as floats: a pass that read the item's
  // certificate always sends a JSON payload (an empty list when nothing is
  // attached), so null only ever means "not read this time".
  it('replaces stickers when they change, including when they are scraped off', () => {
    const two = JSON.stringify({ stickers: [{ stickerId: 1, slot: 0 }, { stickerId: 2, slot: 1 }] })
    const one = JSON.stringify({ stickers: [{ stickerId: 2, slot: 1 }] })
    const none = JSON.stringify({ stickers: [] })
    db.upsertItems([item({ own_float: 0.2, own_stickers: two })])
    db.upsertItems([item({ own_float: 0.2, own_stickers: one })])
    expect(db.getItem('A1')?.own_stickers).toBe(one)
    db.upsertItems([item({ own_float: 0.2, own_stickers: none })])
    expect(db.getItem('A1')?.own_stickers).toBe(none)
  })

  it('keeps stickers through a pass that could not read them, and a charm added later replaces them', () => {
    const sticker = JSON.stringify({ stickers: [{ stickerId: 1, slot: 0 }] })
    db.upsertItems([item({ own_float: 0.2, own_stickers: sticker })])
    db.upsertItems([item({ own_float: null, own_stickers: null })])
    expect(db.getItem('A1')?.own_stickers).toBe(sticker)
    const withCharm = JSON.stringify({ stickers: [{ stickerId: 1, slot: 0 }], keychains: [{ stickerId: 9, slot: 0, pattern: 4 }] })
    db.upsertItems([item({ own_float: 0.2, own_stickers: withCharm })])
    expect(db.getItem('A1')?.own_stickers).toBe(withCharm)
  })

  it('treats a real float of zero as a value, not as missing', () => {
    db.upsertItems([item({ own_float: 0.1234 })])
    db.upsertItems([item({ own_float: 0 })])

    expect(db.getItem('A1')?.own_float).toBe(0)
  })
})

describe('pending_listings', () => {
  const row = (over: Partial<Parameters<typeof db.upsertPendingListing>[0]> = {}): Parameters<typeof db.upsertPendingListing>[0] => ({
    assetid: 'P1',
    market_hash_name: 'AK-47 | Vulcan',
    price_cents: 1250,
    ...over,
  })

  it('records a new sell as awaiting', () => {
    db.upsertPendingListing(row({ assetid: 'P0' }))
    const found = db.listPendingListings().filter((p) => p.assetid === 'P0')
    expect(found.map((p) => [p.assetid, p.state, p.price_cents])).toEqual([['P0', 'awaiting', 1250]])
  })

  it('lets a retry supersede the previous attempt', () => {
    db.upsertPendingListing(row({ price_cents: 1250 }))
    db.upsertPendingListing(row({ price_cents: 900 }))

    const pending = db.listPendingListings().filter((p) => p.assetid === 'P1')
    expect(pending).toHaveLength(1)
    expect(pending[0].price_cents).toBe(900)
  })

  it('starts the wait over when a retry supersedes an old attempt', () => {
    db.upsertPendingListing(row({ assetid: 'OLD' }))
    db.db.prepare("UPDATE pending_listings SET created_at = '2026-01-01T00:00:00.000Z' WHERE assetid = 'OLD'").run()
    db.upsertPendingListing(row({ assetid: 'OLD' }))
    const age = Date.now() - Date.parse(db.listPendingListings().find((p) => p.assetid === 'OLD')!.created_at)
    expect(age).toBeLessThan(60_000)
  })

  it('resets a declined row to awaiting when the item is listed again', () => {
    db.upsertPendingListing(row())
    db.setPendingListingState(['P1'], 'declined')
    expect(db.listPendingListings().find((p) => p.assetid === 'P1')?.state).toBe('declined')

    db.upsertPendingListing(row({ price_cents: 950 }))
    expect(db.listPendingListings().find((p) => p.assetid === 'P1')?.state).toBe('awaiting')
  })

  it('only flips the rows it was given', () => {
    db.upsertPendingListing(row({ assetid: 'P1' }))
    db.upsertPendingListing(row({ assetid: 'P2' }))
    db.setPendingListingState(['P1'], 'declined')

    const state = new Map(db.listPendingListings().map((p) => [p.assetid, p.state]))
    expect(state.get('P1')).toBe('declined')
    expect(state.get('P2')).toBe('awaiting')
  })

  it('clears a confirmed sell and ignores a no-op delete', () => {
    db.upsertPendingListing(row({ assetid: 'P9' }))
    db.deletePendingListings(['P9'])
    expect(db.listPendingListings().find((p) => p.assetid === 'P9')).toBeUndefined()

    expect(() => db.deletePendingListings([])).not.toThrow()
  })
})

describe('my_listings', () => {
  const at = '2026-09-25T00:00:00Z'
  const listing = (over = {}): Parameters<typeof db.replaceMyListings>[0][number] => ({
    listingid: 'L1',
    assetid: 'A1',
    market_hash_name: 'AK-47 | Vulcan',
    price_cents: 1250,
    updated_at: at,
    ...over,
  })

  it('replaces the cached set wholesale', () => {
    db.replaceMyListings([listing(), listing({ listingid: 'L2', assetid: 'A2' })])
    expect(db.listMyListings().map((l) => l.listingid).sort()).toEqual(['L1', 'L2'])

    db.replaceMyListings([listing({ listingid: 'L3' })])
    expect(db.listMyListings().map((l) => l.listingid)).toEqual(['L3'])
  })

  it('accepts a listing with no assetid, so it can still be shown by hash', () => {
    db.replaceMyListings([listing({ assetid: null })])
    expect(db.listMyListings()[0].assetid).toBeNull()
  })

  // Cancelling one of several identical items must not take its siblings with it.
  it('removes only the cancelled listing', () => {
    db.replaceMyListings([
      listing({ listingid: 'L1', assetid: 'A1', price_cents: 100 }),
      listing({ listingid: 'L2', assetid: 'A2', price_cents: 200 }),
    ])
    db.deleteMyListing('L1')

    const left = db.listMyListings()
    expect(left.map((l) => l.listingid)).toEqual(['L2'])
    expect(left[0].price_cents).toBe(200)
  })

  it('tolerates deleting an unknown listing', () => {
    expect(() => db.deleteMyListing('nope')).not.toThrow()
  })
})

describe('pruneItemsExcept', () => {
  it('drops items that left the inventory, but keeps pending sells and listed items', () => {
    db.upsertItems(['KEEP', 'GONE', 'PENDING', 'LISTED'].map((assetid) => item({ assetid })))
    db.upsertPendingListing({ assetid: 'PENDING', market_hash_name: null, price_cents: 100 })
    db.replaceMyListings([{ listingid: '9', assetid: 'LISTED', market_hash_name: 'x', price_cents: 100, updated_at: 'now' }])

    expect(db.pruneItemsExcept(['KEEP'])).toBeGreaterThanOrEqual(1)
    for (const id of ['KEEP', 'PENDING', 'LISTED']) expect(db.getItem(id)).toBeDefined()
    expect(db.getItem('GONE')).toBeUndefined()
  })
})

describe('latestPriceSnapshots', () => {
  it('finds each item through the index, never by rescanning the table per row', () => {
    const plan = (db.db.prepare(`EXPLAIN QUERY PLAN ${db.LATEST_SNAPSHOTS_SQL}`).all() as Array<{ detail: string }>).map((p) => p.detail)
    // Every read of price_snapshots goes through the index or the primary key.
    for (const step of plan.filter((d) => /price_snapshots|\bs\b/.test(d))) expect(step).toMatch(/USING (COVERING )?INDEX|PRIMARY KEY/)
  })

  it('shows the last good price when newer fetches failed, and the error when none ever succeeded', () => {
    vi.useFakeTimers()
    try {
      const snap = (iso: string, hash: string, over: Partial<Parameters<typeof db.insertPriceSnapshot>[0]> = {}) => {
        vi.setSystemTime(new Date(iso))
        db.insertPriceSnapshot({ market_hash_name: hash, provider: 'steam', lowest_cents: 1250, ...over })
      }
      snap('2026-11-20T08:00:00Z', 'L1')
      snap('2026-11-20T09:00:00Z', 'L1', { lowest_cents: null, had_error: 1, note: 'HTTP 429' })
      snap('2026-11-20T09:00:00Z', 'L2', { lowest_cents: null, had_error: 1, note: 'no listing data' })
      snap('2026-11-19T08:00:00Z', 'L3', { lowest_cents: 900 })
      snap('2026-11-20T09:00:00Z', 'L3', { lowest_cents: 950 })

      const { byItem } = db.latestPriceSnapshots()
      expect(byItem.get('L1')?.get('steam')).toMatchObject({ lowest_cents: 1250, had_error: 0, fetched_at: '2026-11-20T08:00:00.000Z' })
      expect(byItem.get('L2')?.get('steam')).toMatchObject({ lowest_cents: null, had_error: 1, note: 'no listing data' })
      expect(byItem.get('L3')?.get('steam')?.lowest_cents).toBe(950)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('prunePriceSnapshots', () => {
  const at = (iso: string, hash: string, provider = 'steam', lowest = 100) => {
    vi.setSystemTime(new Date(iso))
    db.insertPriceSnapshot({ market_hash_name: hash, provider, lowest_cents: lowest })
  }
  const rows = (hash: string) =>
    db.db
      .prepare('SELECT provider, fetched_at FROM price_snapshots WHERE market_hash_name = ? ORDER BY fetched_at')
      .all(hash) as Array<{ provider: string; fetched_at: string }>

  it('keeps the newest per item and provider plus the last of each day within 90 days', () => {
    vi.useFakeTimers()
    try {
      // Older than 90 days: only survives if it is the newest of its provider.
      at('2026-01-01T08:00:00Z', 'P1')
      at('2026-01-01T09:00:00Z', 'P1', 'csfloat')
      // Within the window: two on one day, one on the next.
      at('2026-11-01T06:00:00Z', 'P1')
      at('2026-11-01T18:00:00Z', 'P1')
      at('2026-11-02T06:00:00Z', 'P1')
      // Another item, many fetches today.
      for (const h of ['00', '06', '12', '18']) at(`2026-11-20T${h}:00:00Z`, 'P2')

      expect(db.prunePriceSnapshots(new Date('2026-11-20T20:00:00Z'))).toBe(5)
      expect(rows('P1')).toEqual([
        { provider: 'csfloat', fetched_at: '2026-01-01T09:00:00.000Z' },
        { provider: 'steam', fetched_at: '2026-11-01T18:00:00.000Z' },
        { provider: 'steam', fetched_at: '2026-11-02T06:00:00.000Z' },
      ])
      expect(rows('P2')).toEqual([{ provider: 'steam', fetched_at: '2026-11-20T18:00:00.000Z' }])
      // Running it again changes nothing.
      expect(db.prunePriceSnapshots(new Date('2026-11-20T20:00:00Z'))).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps good prices over failed fetches, for history and for the grid', () => {
    vi.useFakeTimers()
    const failed = (iso: string, hash: string) => {
      vi.setSystemTime(new Date(iso))
      db.insertPriceSnapshot({ market_hash_name: hash, provider: 'steam', lowest_cents: null, had_error: 1, note: 'HTTP 429' })
    }
    try {
      // A day whose last fetch failed keeps its last good one.
      at('2026-11-10T06:00:00Z', 'E1')
      failed('2026-11-10T18:00:00Z', 'E1')
      // The newest good price is older than 90 days and only failures came after.
      at('2026-01-01T06:00:00Z', 'E2')
      failed('2026-11-20T06:00:00Z', 'E2')
      failed('2026-11-20T07:00:00Z', 'E2')

      db.prunePriceSnapshots(new Date('2026-11-20T20:00:00Z'))
      expect(rows('E1').map((r) => r.fetched_at)).toEqual(['2026-11-10T06:00:00.000Z', '2026-11-10T18:00:00.000Z'])
      expect(rows('E2').map((r) => r.fetched_at)).toEqual(['2026-01-01T06:00:00.000Z', '2026-11-20T07:00:00.000Z'])
      expect(db.latestPriceSnapshots().byItem.get('E2')?.get('steam')?.lowest_cents).toBe(100)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the day's last Steam median when a later row of that day has none", () => {
    vi.useFakeTimers()
    const steamRow = (iso: string, median_cents: number | null, volume: number | null) => {
      vi.setSystemTime(new Date(iso))
      db.insertPriceSnapshot({ market_hash_name: 'M1', provider: 'steam', lowest_cents: 100, median_cents, volume })
    }
    try {
      // priceoverview answered in the morning; at night only the order book did.
      steamRow('2026-11-18T06:00:00Z', 950, 12)
      steamRow('2026-11-18T18:00:00Z', null, null)
      steamRow('2026-11-19T06:00:00Z', 1000, 3)
      vi.setSystemTime(new Date('2026-11-19T07:00:00Z'))
      db.insertPriceSnapshot({ market_hash_name: 'M1', provider: 'steam', lowest_cents: null, had_error: 1 })
      // The order book was rate-limited (an error), but this median is real.
      vi.setSystemTime(new Date('2026-11-20T06:00:00Z'))
      db.insertPriceSnapshot({ market_hash_name: 'M1', provider: 'steam', lowest_cents: 100, median_cents: 1100, volume: 4, had_error: 1 })
      vi.setSystemTime(new Date('2026-11-20T07:00:00Z'))
      db.insertPriceSnapshot({ market_hash_name: 'M1', provider: 'steam', lowest_cents: null, had_error: 1 })
      db.prunePriceSnapshots(new Date('2026-11-20T20:00:00Z'))
      expect(rows('M1').map((r) => r.fetched_at)).toEqual([
        '2026-11-18T06:00:00.000Z', '2026-11-18T18:00:00.000Z', '2026-11-19T06:00:00.000Z',
        '2026-11-20T06:00:00.000Z', '2026-11-20T07:00:00.000Z',
      ])
      // Rows without a median are not days of sales.
      expect(db.steamDailyMedians('2026-11-01T00:00:00Z').get('M1')).toEqual([
        { day: '2026-11-18', median_cents: 950, volume: 12 },
        { day: '2026-11-19', median_cents: 1000, volume: 3 },
        { day: '2026-11-20', median_cents: 1100, volume: 4 },
      ])
      expect(db.steamDailyMedians('2026-11-19T00:00:00Z').get('M1')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('sales', () => {
  const sale = (id: string, sold_at: string, price_cents = 1000): SaleInput => ({ sale_id: id, sold_at, price_cents, float_value: 0.2, paint_seed: 7 })
  const count = (hash: string) => (db.db.prepare('SELECT COUNT(*) AS n FROM sales WHERE market_hash_name = ?').get(hash) as { n: number }).n

  it('adds only new sales, keeping the first price, and records every fetch', () => {
    db.storeSales('csfloat', 'S1', [sale('a', '2026-12-01T00:00:00.000Z'), sale('b', '2026-12-02T00:00:00.000Z')], new Date('2026-12-03T00:00:00Z'))
    db.storeSales('csfloat', 'S1', [sale('b', '2026-12-02T00:00:00.000Z', 9999), sale('c', '2026-12-04T00:00:00.000Z')], new Date('2026-12-05T00:00:00Z'))
    db.storeSales('csfloat', 'EMPTY', [], new Date('2026-12-05T00:00:00Z'))
    expect(db.listSales('csfloat', '2026-01-01T00:00:00Z').filter((s) => s.market_hash_name === 'S1')).toEqual([
      { provider: 'csfloat', sale_id: 'c', market_hash_name: 'S1', sold_at: '2026-12-04T00:00:00.000Z', price_cents: 1000, float_value: 0.2, paint_seed: 7 },
      { provider: 'csfloat', sale_id: 'b', market_hash_name: 'S1', sold_at: '2026-12-02T00:00:00.000Z', price_cents: 1000, float_value: 0.2, paint_seed: 7 },
      { provider: 'csfloat', sale_id: 'a', market_hash_name: 'S1', sold_at: '2026-12-01T00:00:00.000Z', price_cents: 1000, float_value: 0.2, paint_seed: 7 },
    ])
    expect(db.listSales('csfloat', '2026-12-02T00:00:00.000Z').filter((s) => s.market_hash_name === 'S1')).toHaveLength(2)
    expect(db.salesFetchedAt('csfloat')).toEqual(
      new Map([['S1', '2026-12-05T00:00:00.000Z'], ['EMPTY', '2026-12-05T00:00:00.000Z']]),
    )
    expect(db.salesFetchedAt('other').size).toBe(0)
  })

  it('keeps the 100 newest sales of an item', () => {
    const many = Array.from({ length: 120 }, (_, i) => sale(`m${i}`, new Date(Date.UTC(2026, 10, 1) + i * 3_600_000).toISOString()))
    db.storeSales('csfloat', 'CAP', many)
    expect(count('CAP')).toBe(100)
    expect(db.listSales('csfloat', '2026-01-01T00:00:00Z').filter((s) => s.market_hash_name === 'CAP').at(-1)?.sale_id).toBe('m20')
  })

  it('prunes sales older than 90 days', () => {
    db.storeSales('csfloat', 'OLD', [sale('o1', '2026-08-01T00:00:00.000Z'), sale('o2', '2026-11-01T00:00:00.000Z')])
    expect(db.pruneSales(new Date('2026-12-01T00:00:00Z'))).toBeGreaterThanOrEqual(1)
    expect(count('OLD')).toBe(1)
  })
})

describe('loadSession', () => {
  it('keeps the refresh token encrypted next to the cookies', () => {
    db.saveSession({ accountName: 'me', steamid: '76561198000000000', cookies: ['a=b'], refreshToken: 'rt-secret' })
    expect(db.loadSession()?.refreshToken).toBe('rt-secret')
    expect(JSON.stringify(db.db.prepare('SELECT * FROM sessions').get())).not.toContain('rt-secret')
    db.saveSession({ accountName: 'me', steamid: '76561198000000000', cookies: ['a=b'] })
    expect(db.loadSession()?.refreshToken).toBeNull()
  })

  it('clears a session stored under another key instead of throwing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    db.saveSession({ accountName: 'me', steamid: '76561198000000000', cookies: ['a=b'] })
    expect(db.loadSession()?.cookies).toEqual(['a=b'])
    process.env.SKINHQ_SESSION_KEY = 'a-different-key'
    try {
      expect(db.loadSession()).toBeNull()
      expect(db.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
      expect(warn).toHaveBeenCalled()
    } finally {
      process.env.SKINHQ_SESSION_KEY = 'test-key-for-db-tests'
      warn.mockRestore()
    }
  })
})

describe('purchases', () => {
  const bought = (over: Partial<Parameters<typeof db.upsertPurchases>[0][number]> = {}): Parameters<typeof db.upsertPurchases>[0][number] => ({
    assetid: 'P1',
    market_hash_name: 'AK-47 | Vulcan',
    float_value: 0.2,
    paid_cents: 1250,
    paid_at: '2026-03-04',
    source: 'Skinport',
    notes: null,
    origin: 'import',
    ...over,
  })

  it('inserts, updates and deletes', () => {
    db.upsertPurchases([bought()])
    expect(db.getPurchase('P1')).toMatchObject({ paid_cents: 1250, origin: 'import', source: 'Skinport' })
    db.upsertPurchases([bought({ paid_cents: 0, origin: 'manual', source: null })])
    expect(db.getPurchase('P1')).toMatchObject({ paid_cents: 0, origin: 'manual', source: null })
    expect(db.listPurchases().map((p) => p.assetid)).toContain('P1')
    db.deletePurchase('P1')
    expect(db.getPurchase('P1')).toBeUndefined()
  })

  it('rejects a negative amount or an unknown origin', () => {
    expect(() => db.upsertPurchases([bought({ paid_cents: -1 })])).toThrow(/CHECK/)
    expect(() => db.upsertPurchases([bought({ origin: 'guess' as never })])).toThrow(/CHECK/)
  })

  it('outlives its item when the inventory prunes it', () => {
    db.upsertItems([item({ assetid: 'GONE' })])
    db.upsertPurchases([bought({ assetid: 'GONE' })])
    db.pruneItemsExcept([])
    expect(db.getItem('GONE')).toBeUndefined()
    expect(db.getPurchase('GONE')?.paid_cents).toBe(1250)
  })
})
