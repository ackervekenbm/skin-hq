// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The approval watcher on a real database: what a waiting sell becomes when it
// is approved, declined, still held by Steam, or never answered.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-watcher-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-watcher-tests'
process.env.SKINHQ_DECLINE_GRACE_MS = '90000'
process.env.SKINHQ_PENDING_TTL_MS = '1800000'

const steam = vi.hoisted(() => ({ getMyListings: vi.fn(), activeSellability: vi.fn() }))
vi.mock('../src/server/steam', () => steam)

const db = await import('../src/server/db')
const { ensureReconciler, markPendingSell } = await import('../src/server/listings')

// Once for the file: installing them again would drop the running loop's timer.
vi.useFakeTimers()

const states = () => db.listPendingListings().map((p) => [p.assetid, p.state])

afterAll(() => {
  db.db.close()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  steam.getMyListings.mockReset().mockResolvedValue({ total: 0, listings: [] })
  steam.activeSellability.mockReset().mockResolvedValue(new Map())
  // Let the previous test's loop see an empty table and end.
  db.db.prepare('DELETE FROM pending_listings').run()
  await vi.advanceTimersByTimeAsync(60_000)
  markPendingSell({ assetid: 'A1', market_hash_name: 'AK', price_cents: 100 })
})

describe('the approval watcher', () => {
  it('drops the pending sell once the asset is listed, and only that asset', async () => {
    markPendingSell({ assetid: 'A2', market_hash_name: 'AK', price_cents: 100 })
    steam.getMyListings.mockResolvedValue({ total: 1, listings: [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'AK', price_cents: 100 }] })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(states()).toEqual([['A2', 'awaiting']])
    expect(db.listMyListings()).toMatchObject([{ listingid: 'L1', assetid: 'A1' }])
  })

  it('marks it declined when Steam still offers the asset after the grace window, not before', async () => {
    steam.activeSellability.mockResolvedValue(new Map([['A1', true]]))
    await vi.advanceTimersByTimeAsync(85_000)
    expect(states()).toEqual([['A1', 'awaiting']])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(states()).toEqual([['A1', 'declined']])
  })

  it('hardly asks Steam once the sell is declined, but still sees a late approval and a new sell', async () => {
    steam.activeSellability.mockResolvedValue(new Map([['A1', true]]))
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(states()).toEqual([['A1', 'declined']])
    steam.getMyListings.mockClear()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(steam.getMyListings.mock.calls.length).toBeGreaterThan(0)
    expect(steam.getMyListings.mock.calls.length).toBeLessThanOrEqual(4)

    markPendingSell({ assetid: 'A2', market_hash_name: 'AK', price_cents: 100 })
    steam.getMyListings.mockResolvedValue({ total: 1, listings: [{ listingid: 'L2', assetid: 'A2', market_hash_name: 'AK', price_cents: 100 }] })
    await vi.advanceTimersByTimeAsync(21_000)
    expect(states()).toEqual([['A1', 'declined']])
    steam.getMyListings.mockResolvedValue({ total: 1, listings: [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'AK', price_cents: 100 }] })
    await vi.advanceTimersByTimeAsync(5.5 * 60_000)
    expect(states()).toEqual([])
  })

  it('looks once more before it forgets a declined sell', async () => {
    steam.activeSellability.mockResolvedValue(new Map([['A1', true]]))
    await vi.advanceTimersByTimeAsync(29 * 60_000)
    expect(states()).toEqual([['A1', 'declined']])
    steam.getMyListings.mockResolvedValue({ total: 1, listings: [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'AK', price_cents: 100 }] })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(states()).toEqual([])
    expect(db.listMyListings()).toMatchObject([{ listingid: 'L1', assetid: 'A1' }])
  })

  it('keeps a close watch on a declined sell that is now on CSFloat: a late approval would sell it twice', async () => {
    steam.activeSellability.mockResolvedValue(new Map([['A1', true]]))
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    db.upsertCsfloatListing({ assetid: 'A1', listing_id: '1', market_hash_name: 'AK', price_usd_cents: 100, state: 'listed' })
    try {
      steam.getMyListings.mockResolvedValue({ total: 1, listings: [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'AK', price_cents: 100 }] })
      await vi.advanceTimersByTimeAsync(21_000)
      expect(db.listMyListings()).toMatchObject([{ listingid: 'L1', assetid: 'A1' }])
    } finally {
      db.deleteCsfloatListings(['A1'])
    }
  })

  it('forgets a declined sell after 30 minutes', async () => {
    steam.activeSellability.mockResolvedValue(new Map([['A1', true]]))
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(states()).toEqual([])
  })

  it('keeps waiting while Steam holds the asset, then gives up after 30 minutes', async () => {
    steam.activeSellability.mockResolvedValue(new Map([['A1', false]]))
    await vi.advanceTimersByTimeAsync(29 * 60_000)
    expect(states()).toEqual([['A1', 'awaiting']])
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(states()).toEqual([])
  })

  it('keeps waiting when Steam does not answer', async () => {
    steam.getMyListings.mockRejectedValue(new Error('HTTP error 429'))
    steam.activeSellability.mockRejectedValue(new Error('HTTP error 429'))
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(states()).toEqual([['A1', 'awaiting']])
  })

  it('never forgets a sell while Steam does not answer, asks less often, and settles it with the first answer', async () => {
    steam.getMyListings.mockRejectedValue(new Error('HTTP error 429'))
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(states()).toEqual([['A1', 'awaiting']])
    steam.getMyListings.mockClear()
    steam.activeSellability.mockClear()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(states()).toEqual([['A1', 'awaiting']])
    expect(steam.getMyListings.mock.calls.length).toBeLessThanOrEqual(13)
    expect(steam.activeSellability.mock.calls.length).toBeLessThanOrEqual(13)
    steam.getMyListings.mockResolvedValue({ total: 1, listings: [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'AK', price_cents: 100 }] })
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect(states()).toEqual([])
    expect(db.listMyListings()).toMatchObject([{ listingid: 'L1', assetid: 'A1' }])
  })

  it('asks Steam about a sell from before a long stop, before it gives up on it', async () => {
    db.db.prepare("UPDATE pending_listings SET created_at = '2026-01-01T00:00:00.000Z'").run()
    await vi.advanceTimersByTimeAsync(60_000) // ends the loop beforeEach started
    steam.getMyListings.mockResolvedValue({ total: 1, listings: [{ listingid: 'L9', assetid: 'OLD', market_hash_name: 'AK', price_cents: 100 }] })
    const add = db.db.prepare("INSERT INTO pending_listings (assetid, market_hash_name, price_cents, state, created_at, updated_at) VALUES (?, 'AK', 100, 'awaiting', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')")
    add.run('OLD')
    add.run('GONE')
    ensureReconciler()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(db.listMyListings()).toMatchObject([{ listingid: 'L9', assetid: 'OLD' }])
    expect(states()).toEqual([])
  })
})
