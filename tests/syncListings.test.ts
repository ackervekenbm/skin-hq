// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ListingsRefresh } from '../src/server/listings'

// syncAll end to end, with Steam, SQLite and the listings refresh stubbed out:
// what happens to `last.listings` when a refresh fails (issue #41).
const steamMock = vi.hoisted(() => ({
  authStatus: vi.fn(() => ({ loggedIn: true })),
  probeSessionNow: vi.fn(async () => 'valid'),
  getInventory: vi.fn(async () => ({ items: [], total: 0 })),
}))
const listingsMock = vi.hoisted(() => ({
  refreshListings: vi.fn<() => Promise<ListingsRefresh>>(),
  pendingByAssetId: vi.fn(() => new Map()),
}))

vi.mock('../src/server/steam', () => steamMock)
vi.mock('../src/server/listings', () => listingsMock)
vi.mock('../src/server/price', () => ({ providers: [] }))
vi.mock('../src/server/db', () => ({
  insertPriceSnapshot: vi.fn(),
  latestPriceSnapshots: vi.fn(() => ({ byItem: new Map(), latestAt: null })),
  listItems: vi.fn(() => []),
  listMyListings: vi.fn(() => []),
}))

const { sync } = await import('../src/server/sync')

const failure = (error = 'HTTP error 500'): ListingsRefresh => ({ ok: false, error })

async function syncWith(result: ListingsRefresh) {
  listingsMock.refreshListings.mockResolvedValueOnce(result)
  expect(await sync.syncAll()).toBe(true)
  return sync.status()
}

describe('sync: last listings timestamp', () => {
  beforeEach(() => {
    steamMock.probeSessionNow.mockClear()
    listingsMock.refreshListings.mockClear()
  })

  it('keeps the last good timestamp and re-checks the session when the request failed', async () => {
    const good = (await syncWith({ ok: true, total: 1, confirmed: [] })).last.listings
    expect(good).not.toBeNull()
    steamMock.probeSessionNow.mockClear()
    steamMock.probeSessionNow.mockResolvedValueOnce('valid').mockResolvedValueOnce('unknown')

    const after = await syncWith(failure('HTTP error 401'))
    expect(after.last.listings).toBe(good)
    expect(after.errors).toContain('listings: HTTP error 401')
    expect(steamMock.probeSessionNow).toHaveBeenCalledTimes(2) // pre-sync probe + re-check
    expect(listingsMock.refreshListings).toHaveBeenCalledTimes(2) // no retry on an unconfirmed session
  })

  it('tries once more when the re-check finds the session valid (renewed or just issued)', async () => {
    listingsMock.refreshListings.mockResolvedValueOnce(failure())
    const after = await syncWith({ ok: true, total: 2, confirmed: [] })
    expect(after.errors).toEqual([])
    expect(after.last.listings).not.toBeNull()
  })
})

describe('starting a sync', () => {
  it('runs once when two calls arrive together', async () => {
    listingsMock.refreshListings.mockResolvedValue({ ok: true, total: 0, confirmed: [] })
    steamMock.getInventory.mockClear()
    expect(await Promise.all([sync.syncAll(), sync.syncAll()])).toEqual([true, false])
    expect(steamMock.getInventory).toHaveBeenCalledTimes(1)
  })

  it('answers once it runs, not when it is done', async () => {
    let finish: (v: { items: never[]; total: number }) => void = () => {}
    steamMock.getInventory.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const run = await sync.start()
    expect(run).not.toBeNull()
    expect(sync.status()).toMatchObject({ running: true, phase: 'inventory' })
    finish({ items: [], total: 0 })
    await run!.done
    expect(sync.status().running).toBe(false)
  })

  it.each([
    ['a dead session', async () => 'dead'],
    ['a probe that throws', async () => Promise.reject(new Error('boom'))],
  ])('is free again after %s, without counting a run', async (_what, probe) => {
    const runs = sync.status().completedRuns
    steamMock.probeSessionNow.mockImplementationOnce(probe)
    await sync.start().catch(() => null)
    expect(sync.status()).toMatchObject({ running: false, phase: 'idle', startedAt: null, completedRuns: runs })
    expect(await sync.syncAll()).toBe(true)
    expect(sync.status().blockMessage).toBeNull()
  })

  it('reports a crash in a phase as a sync error', async () => {
    listingsMock.refreshListings.mockRejectedValueOnce(new Error('disk full'))
    expect(await sync.syncAll()).toBe(true)
    expect(sync.status()).toMatchObject({ running: false, errors: ['sync: disk full'] })
  })
})
