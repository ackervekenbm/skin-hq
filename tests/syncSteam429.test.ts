// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, expect, it, vi } from 'vitest'
import type { ItemRow } from '../src/server/db'

// The real Steam price provider inside the real price phase, with only the
// steam.ts calls stubbed: the error text the provider reports for Steam's 429s
// has to keep tripping the sync's abort.
vi.hoisted(() => {
  process.env.SYNC_PRICE_DELAY_MS = '0'
  delete process.env.CSFLOAT_API_KEY
})
const steamMock = vi.hoisted(() => ({
  authStatus: vi.fn(() => ({ loggedIn: true })),
  probeSessionNow: vi.fn(async () => 'valid'),
  getInventory: vi.fn(async () => ({ items: [], total: 0 })),
  priceOverview: vi.fn(async () => {
    throw new Error('HTTP error 429')
  }),
  marketOrderSpread: vi.fn(async () => {
    throw new Error('HTTP error 429')
  }),
}))
vi.mock('../src/server/steam', () => steamMock)
vi.mock('../src/server/db', () => ({
  insertPriceSnapshot: vi.fn(),
  prunePriceSnapshots: vi.fn(() => 0),
  latestPriceSnapshots: vi.fn(() => ({ byItem: new Map(), latestAt: null })),
  listItems: vi.fn(() =>
    ['A', 'B', 'C', 'D', 'E'].map((h) => ({ assetid: h, market_hash_name: h, marketable: 1, raw: '{}', own_stickers: null }) as unknown as ItemRow),
  ),
  listMyListings: vi.fn(() => []),
}))
vi.mock('../src/server/listings', () => ({
  refreshListings: vi.fn(async () => ({ ok: true, total: 0, confirmed: [] })),
  pendingByAssetId: vi.fn(() => new Map()),
}))

// Skinport (keyless, always registered) gets an empty list instead of the network.
const fetchMock = vi.fn(async () => new Response('[]'))
vi.stubGlobal('fetch', fetchMock)
afterAll(() => vi.unstubAllGlobals())

const { sync } = await import('../src/server/sync')

it("aborts the price phase on Steam's 429s, as the real Steam provider reports them", async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  expect(await sync.syncAll()).toBe(true)
  expect(steamMock.priceOverview).toHaveBeenCalledTimes(3)
  expect(sync.status().errors).toContain('prices: Steam rate-limited after 3 straight 429s — price refresh aborted')
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
