// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ItemRow, MyListingRow } from '../src/server/db'
import type { ItemPrice, SalesResult } from '../src/server/price'

// The sales phase of syncAll and the manual refresh, with Steam, SQLite, listings and the providers stubbed.
vi.hoisted(() => {
  process.env.SYNC_PRICE_DELAY_MS = '0'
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
  salesFetchedAt: vi.fn(() => new Map<string, string>()),
  storeSales: vi.fn(),
  pruneSales: vi.fn(() => 0),
}))
const priceMock = vi.hoisted(() => ({
  providers: [
    { name: 'steam', getItem: vi.fn() },
    { name: 'csfloat', getItem: vi.fn(), getSales: vi.fn() as ReturnType<typeof vi.fn> | undefined },
  ],
}))
vi.mock('../src/server/steam', () => steamMock)
vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/price', () => priceMock)
vi.mock('../src/server/listings', () => ({
  refreshListings: vi.fn(async () => ({ ok: true, total: 0, confirmed: [] })),
  pendingByAssetId: vi.fn(() => new Map()),
}))

const { refreshItemPrices, sync } = await import('../src/server/sync')
const [steam, csfloat] = priceMock.providers
const getSales = csfloat.getSales!

const skin = (n: number) => `Skin ${String(n).padStart(2, '0')} (Field-Tested)`
const item = (hash: string, own_float: number | null = 0.2): ItemRow =>
  ({ assetid: hash, appid: 730, contextid: '2', market_hash_name: hash, marketable: 1, tradable: 1, raw: '{}', own_float, own_stickers: null }) as unknown as ItemRow
const ok = (provider: string): ItemPrice => ({ provider, currency: 'EUR', lowest_cents: 100 })
const sales: SalesResult = { sales: [{ sale_id: '1', sold_at: '2026-12-01T00:00:00.000Z', price_cents: 1000, float_value: 0.2, paint_seed: 1 }] }
const asked = () => getSales.mock.calls.map(([h]) => h)

async function run() {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  expect(await sync.syncAll()).toBe(true)
  return sync.status()
}

beforeEach(() => {
  vi.clearAllMocks()
  csfloat.getSales = getSales
  dbMock.listItems.mockReturnValue([
    item(skin(1)),
    item('Kilowatt Case', null),
    // Charms and vanilla knives decode to float 0 and have no wear band.
    item("Charm | Lil' SAS", 0),
    item('★ Karambit', 0),
  ])
  dbMock.listMyListings.mockReturnValue([])
  dbMock.salesFetchedAt.mockReturnValue(new Map())
  steam.getItem.mockResolvedValue(ok('steam'))
  csfloat.getItem.mockResolvedValue(ok('csfloat'))
  getSales.mockResolvedValue(sales)
})

describe('sync sales phase', () => {
  it('runs after the prices, quick, for skins with a float only', async () => {
    let during: ReturnType<typeof sync.status> | null = null
    getSales.mockImplementation(async () => ((during = sync.status()), sales))
    const status = await run()
    expect(asked()).toEqual([skin(1)])
    expect(getSales).toHaveBeenCalledWith(skin(1), { detail: true })
    // Every price was fetched before the first sales call.
    expect(Math.max(...steam.getItem.mock.invocationCallOrder, ...csfloat.getItem.mock.invocationCallOrder)).toBeLessThan(
      getSales.mock.invocationCallOrder[0],
    )
    expect(during).toMatchObject({ phase: 'sales', current: 1, total: 1 })
    expect(dbMock.storeSales).toHaveBeenCalledWith('csfloat', skin(1), sales.sales)
    expect(status.last.sales).not.toBeNull()
    expect(status.errors).toEqual([])
    expect(dbMock.pruneSales).toHaveBeenCalled()
  })

  it('fetches each item at most once a day, oldest first', async () => {
    dbMock.listItems.mockReturnValue([item(skin(1)), item(skin(2)), item(skin(3))])
    const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
    dbMock.salesFetchedAt.mockReturnValue(new Map([[skin(1), ago(1)], [skin(2), ago(25)], [skin(3), ago(30)]]))
    await run()
    expect(asked()).toEqual([skin(3), skin(2)])
  })

  it('takes at most 40 items a sync, listed ones first', async () => {
    dbMock.listItems.mockReturnValue(Array.from({ length: 50 }, (_, i) => item(skin(i))))
    dbMock.listMyListings.mockReturnValue([{ listingid: '1', market_hash_name: skin(45) } as MyListingRow])
    await run()
    expect(asked()).toHaveLength(40)
    expect(asked()[0]).toBe(skin(45))
  })

  it('stops at the first fatal answer with one error, and stores nothing for it', async () => {
    dbMock.listItems.mockReturnValue([item(skin(1)), item(skin(2))])
    getSales.mockResolvedValue({ sales: [], error: 'CSFloat rate-limited (HTTP 429)', fatal: true })
    const status = await run()
    expect(getSales).toHaveBeenCalledTimes(1)
    expect(status.errors).toEqual(['csfloat sales: CSFloat rate-limited (HTTP 429); skipped for the rest of this sync'])
    expect(dbMock.storeSales).not.toHaveBeenCalled()
    expect(dbMock.pruneSales).toHaveBeenCalled()
    // The price phase was not touched.
    expect(dbMock.insertPriceSnapshot).toHaveBeenCalledTimes(4)
  })

  it('records a plain error as a fetch, so the item waits a day', async () => {
    dbMock.listItems.mockReturnValue([item(skin(1)), item(skin(2))])
    getSales.mockResolvedValueOnce({ sales: [], error: 'HTTP 404' }).mockRejectedValueOnce(new Error('boom'))
    const status = await run()
    // One summary line for the phase, not one per item.
    expect(status.errors).toEqual(['csfloat sales: 2/2 items failed (first: HTTP 404)'])
    expect(dbMock.storeSales).toHaveBeenCalledWith('csfloat', skin(1), [])
    expect(dbMock.storeSales).toHaveBeenCalledWith('csfloat', skin(2), [])
  })

  it('is skipped when CSFloat already went fatal in the price phase', async () => {
    csfloat.getItem.mockResolvedValue({ ...ok('csfloat'), error: 'CSFloat rejected the API key (HTTP 401)', fatal: true })
    await run()
    expect(getSales).not.toHaveBeenCalled()
    expect(dbMock.pruneSales).toHaveBeenCalled()
  })

  it('does not exist without a provider that has sales (no CSFloat key)', async () => {
    csfloat.getSales = undefined
    await run()
    expect(dbMock.salesFetchedAt).not.toHaveBeenCalled()
    expect(dbMock.pruneSales).not.toHaveBeenCalled()
  })
})

describe('CSFloat failures across syncs', () => {
  it("resets each provider's pass state when the price phase starts", async () => {
    const resetPass = vi.fn()
    Object.assign(csfloat, { resetPass })
    try {
      await run()
      expect(resetPass).toHaveBeenCalledTimes(1)
      expect(resetPass.mock.invocationCallOrder[0]).toBeLessThan(csfloat.getItem.mock.invocationCallOrder[0])
    } finally {
      delete (csfloat as { resetPass?: unknown }).resetPass
    }
  })
})

describe('refreshItemPrices sales', () => {
  it('fetches the sales of a skin quickly, not of a case', async () => {
    expect(await refreshItemPrices(skin(1))).toEqual([])
    expect(getSales).toHaveBeenCalledWith(skin(1), { detail: true })
    expect(dbMock.storeSales).toHaveBeenCalledWith('csfloat', skin(1), sales.sales)
    getSales.mockClear()
    await refreshItemPrices('Kilowatt Case')
    expect(getSales).not.toHaveBeenCalled()
  })

  it('reports a sales error, and skips sales when CSFloat prices went fatal', async () => {
    getSales.mockResolvedValue({ sales: [], error: 'CSFloat rate-limited (HTTP 429)', fatal: true })
    expect(await refreshItemPrices(skin(1))).toEqual(['csfloat sales: CSFloat rate-limited (HTTP 429)'])
    expect(dbMock.storeSales).not.toHaveBeenCalled()
    getSales.mockClear()
    csfloat.getItem.mockResolvedValue({ ...ok('csfloat'), error: 'CSFloat rejected the API key (HTTP 401)', fatal: true })
    await refreshItemPrices(skin(1))
    expect(getSales).not.toHaveBeenCalled()
  })
})
