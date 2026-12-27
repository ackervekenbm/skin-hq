// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  listMyListings: vi.fn(() => [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'Skin', price_cents: 100, updated_at: '' }]),
  listPendingListings: vi.fn(() => []),
  deletePendingListings: vi.fn(),
  replaceMyListings: vi.fn(),
  deleteMyListing: vi.fn(),
}))
const steam = vi.hoisted(() => ({ getMyListings: vi.fn() }))
vi.mock('../src/server/db', () => db)
vi.mock('../src/server/steam', () => steam)

const { forgetListing, recheckListings, refreshListings } = await import('../src/server/listings')

describe('refreshListings', () => {
  it('takes an empty answer as the truth: your last listing sold or was cancelled on Steam', async () => {
    steam.getMyListings.mockResolvedValueOnce({ total: 0, listings: [] })
    await expect(refreshListings()).resolves.toEqual({ ok: true, total: 0, confirmed: [] })
    expect(db.replaceMyListings).toHaveBeenCalledWith([], null, true)
  })

  it('keeps the cached listings when the request fails', async () => {
    db.replaceMyListings.mockClear()
    steam.getMyListings.mockRejectedValueOnce(new Error('Steam did not return your market listings (eResult 21)'))
    await expect(refreshListings()).resolves.toEqual({ ok: false, error: 'Steam did not return your market listings (eResult 21)' })
    expect(db.replaceMyListings).not.toHaveBeenCalled()
  })

  it('never stores an answer from before a cancel, and gives everyone waiting the fresh one', async () => {
    db.replaceMyListings.mockClear()
    db.deletePendingListings.mockClear()
    const row = (n: number) => ({ listingid: `L${n}`, assetid: `A${n}`, market_hash_name: 'Skin', price_cents: 100 })
    let answer: (v: unknown) => void = () => {}
    steam.getMyListings.mockReturnValueOnce(new Promise((resolve) => (answer = resolve))).mockResolvedValueOnce({ total: 1, listings: [row(2)] })
    const running = refreshListings()
    forgetListing('L1')
    const after = refreshListings()
    answer({ total: 2, listings: [row(1), row(2)] })
    await expect(running).resolves.toMatchObject({ ok: true, total: 1 })
    await expect(after).resolves.toMatchObject({ ok: true, total: 1 })
    expect(db.replaceMyListings).toHaveBeenCalledTimes(1)
    expect(db.replaceMyListings).toHaveBeenCalledWith([expect.objectContaining({ listingid: 'L2' })], null, true)
    expect(db.deletePendingListings).toHaveBeenCalledTimes(1)
  })

  it('rechecks with a read that starts now, not one already on its way', async () => {
    db.replaceMyListings.mockClear()
    db.deleteMyListing.mockClear()
    let answer: (v: unknown) => void = () => {}
    steam.getMyListings.mockReturnValueOnce(new Promise((resolve) => (answer = resolve))).mockResolvedValueOnce({ total: 0, listings: [] })
    const running = refreshListings()
    const checked = recheckListings()
    answer({ total: 1, listings: [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'Skin', price_cents: 100 }] })
    await expect(checked).resolves.toMatchObject({ ok: true, total: 0 })
    await running
    expect(db.replaceMyListings.mock.calls).toEqual([[[], null, true]])
    expect(db.deleteMyListing).not.toHaveBeenCalled()
  })
})
