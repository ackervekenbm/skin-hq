// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ItemRow, MyListingRow } from '../src/server/db'
import type { ItemPrice } from '../src/server/price'

// The price phase of syncAll, with Steam, SQLite, listings and the providers stubbed.
vi.hoisted(() => {
  process.env.SYNC_PRICE_DELAY_MS = '7'
})
const steamMock = vi.hoisted(() => ({
  authStatus: vi.fn(() => ({ loggedIn: true })),
  probeSessionNow: vi.fn(async () => 'valid'),
  getInventory: vi.fn(async () => ({ items: [], total: 0 })),
}))
const dbMock = vi.hoisted(() => ({
  insertPriceSnapshot: vi.fn(),
  prunePriceSnapshots: vi.fn(() => 0),
  latestPriceSnapshots: vi.fn(() => ({ byItem: new Map(), latestAt: null })),
  listItems: vi.fn((): ItemRow[] => []),
  listMyListings: vi.fn((): MyListingRow[] => []),
}))
const priceMock = vi.hoisted(() => ({
  providers: [
    { name: 'steam', getItem: vi.fn() },
    { name: 'csfloat', getItem: vi.fn() },
  ],
}))
vi.mock('../src/server/steam', () => steamMock)
vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/price', () => priceMock)
vi.mock('../src/server/listings', () => ({
  refreshListings: vi.fn(async () => ({ ok: true, total: 0, confirmed: [] })),
  pendingByAssetId: vi.fn(() => new Map()),
}))

const { sync } = await import('../src/server/sync')
const [steam, csfloat] = priceMock.providers

const item = (hash: string): ItemRow =>
  ({ assetid: hash, appid: 730, contextid: '2', market_hash_name: hash, marketable: 1, tradable: 1, raw: '{}', own_stickers: null }) as unknown as ItemRow
const ok = (provider: string, cents = 100): ItemPrice => ({ provider, currency: 'EUR', lowest_cents: cents })
const err = (provider: string, error: string, fatal?: boolean): ItemPrice => ({ provider, currency: 'EUR', lowest_cents: null, error, fatal })
const hashes = ['A', 'B', 'C', 'D', 'E']
const stored = (provider: string) => dbMock.insertPriceSnapshot.mock.calls.filter(([row]) => row.provider === provider).map(([row]) => row)

async function run() {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  expect(await sync.syncAll()).toBe(true)
  return sync.status()
}

beforeEach(() => {
  vi.clearAllMocks()
  dbMock.listItems.mockReturnValue(hashes.map(item))
  dbMock.listMyListings.mockReturnValue([])
  dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map(), latestAt: null })
  steam.getItem.mockImplementation(async (h: string) => ok('steam', h.charCodeAt(0)))
  csfloat.getItem.mockImplementation(async () => ok('csfloat'))
})

describe('sync price phase', () => {
  it('aborts on three Steam 429s in a row even while CSFloat answers', async () => {
    steam.getItem.mockResolvedValue(err('steam', 'HTTP error 429'))
    const status = await run()
    expect(steam.getItem).toHaveBeenCalledTimes(3)
    expect(status.errors).toContain('prices: Steam rate-limited after 3 straight 429s — price refresh aborted')
    expect(dbMock.prunePriceSnapshots).toHaveBeenCalled()
  })

  it.each(['The operation was aborted due to timeout', 'fetch failed'])('aborts when Steam cannot be reached three times in a row (%s)', async (message) => {
    steam.getItem.mockResolvedValue(err('steam', message))
    const status = await run()
    expect(steam.getItem).toHaveBeenCalledTimes(3)
    expect(status.errors).toContain('prices: Steam could not be reached 3 times in a row — price refresh aborted')
  })

  it('goes on when Steam has no data for three items in a row', async () => {
    steam.getItem.mockResolvedValue(err('steam', 'no listing data'))
    await run()
    expect(steam.getItem).toHaveBeenCalledTimes(5)
  })

  it('pauses only after a request to a rate-limited source', async () => {
    const fresh = { had_error: 0, fetched_at: new Date().toISOString() }
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map(hashes.map((h) => [h, new Map([['steam', fresh]])])), latestAt: null })
    csfloat.getItem.mockResolvedValue(err('csfloat', 'bad key', true))
    const timers = vi.spyOn(globalThis, 'setTimeout')
    await run()
    expect(timers.mock.calls.filter(([, ms]) => ms === 7)).toHaveLength(1)

    timers.mockClear()
    csfloat.name = 'skinport'
    try {
      csfloat.getItem.mockResolvedValue(ok('skinport'))
      await run()
    } finally {
      csfloat.name = 'csfloat'
    }
    expect(csfloat.getItem).toHaveBeenCalledTimes(1 + hashes.length)
    expect(timers.mock.calls.filter(([, ms]) => ms === 7)).toHaveLength(0)
    timers.mockRestore()
  })

  it('resets the Steam 429 count on a Steam answer', async () => {
    steam.getItem
      .mockResolvedValueOnce(err('steam', 'HTTP error 429'))
      .mockResolvedValueOnce(err('steam', 'HTTP error 429'))
      .mockResolvedValueOnce(ok('steam'))
      .mockResolvedValueOnce(err('steam', 'HTTP error 429'))
      .mockResolvedValueOnce(err('steam', 'HTTP error 429'))
    const status = await run()
    expect(steam.getItem).toHaveBeenCalledTimes(5)
    expect(status.errors.some((e) => e.includes('aborted'))).toBe(false)
  })

  it("never aborts on CSFloat's 429s", async () => {
    csfloat.getItem.mockResolvedValue(err('csfloat', 'HTTP 429'))
    const status = await run()
    expect(steam.getItem).toHaveBeenCalledTimes(5)
    expect(csfloat.getItem).toHaveBeenCalledTimes(5)
    expect(status.errors).toContain('csfloat A: HTTP 429')
    expect(status.errors.some((e) => e.includes('aborted'))).toBe(false)
  })

  it('skips a provider that went fatal for the rest of the pass, with one error', async () => {
    csfloat.getItem.mockResolvedValue(err('csfloat', 'CSFloat rejected the API key (HTTP 401)', true))
    const status = await run()
    expect(csfloat.getItem).toHaveBeenCalledTimes(1)
    expect(steam.getItem).toHaveBeenCalledTimes(5)
    expect(status.errors).toEqual(['csfloat: CSFloat rejected the API key (HTTP 401); skipped for the rest of this sync'])
    expect(stored('csfloat')).toEqual([expect.objectContaining({ market_hash_name: 'A', had_error: 1 })])
    expect(stored('steam')).toHaveLength(5)
  })

  it('asks the provider again on the next sync', async () => {
    csfloat.getItem.mockResolvedValueOnce(err('csfloat', 'CSFloat rate-limited (HTTP 429)', true))
    await run()
    csfloat.getItem.mockClear()
    await run()
    expect(csfloat.getItem).toHaveBeenCalledTimes(5)
  })

  it('stores a thrown provider error as an errored EUR row', async () => {
    csfloat.getItem.mockRejectedValueOnce(new Error('boom'))
    const status = await run()
    expect(status.errors).toContain('csfloat A: boom')
    expect(stored('csfloat')[0]).toMatchObject({ market_hash_name: 'A', lowest_cents: null, had_error: 1, note: 'boom' })
  })

  it('skips fresh hashes and prices listed ones first, without the detail extras', async () => {
    const row = { fetched_at: new Date().toISOString(), had_error: 0 }
    const fresh = new Map([['steam', row], ['csfloat', row]])
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map([['B', fresh]]), latestAt: null })
    dbMock.listMyListings.mockReturnValue([{ listingid: '1', market_hash_name: 'D' } as MyListingRow])
    await run()
    expect(steam.getItem.mock.calls.map(([h]) => h)).toEqual(['D', 'A', 'C', 'E'])
    expect(steam.getItem.mock.calls.every((args) => args[1] === undefined)).toBe(true)
  })

  it('tries again on the next sync when the only answer so far was an error', async () => {
    const failed = new Map([['steam', { fetched_at: new Date().toISOString(), had_error: 1 }]])
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: new Map([['B', failed]]), latestAt: null })
    await run()
    expect(steam.getItem.mock.calls.map(([h]) => h)).toContain('B')
  })

  it('asks only the price sources whose price is old', async () => {
    const now = new Date().toISOString()
    const good = { fetched_at: now, had_error: 0 }
    dbMock.latestPriceSnapshots.mockReturnValue({
      byItem: new Map(hashes.map((h) => [h, new Map([['steam', good], ['csfloat', { fetched_at: now, had_error: h === 'C' ? 1 : 0 }]])])),
      latestAt: null,
    })
    await run()
    expect(steam.getItem).not.toHaveBeenCalled()
    expect(csfloat.getItem.mock.calls.map(([h]) => h)).toEqual(['C'])
  })
})
