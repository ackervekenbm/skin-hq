// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  listMyListings: vi.fn(() => [{ listingid: 'L1', assetid: 'A1', market_hash_name: 'Skin', price_cents: 100, updated_at: '' }]),
  listPendingListings: vi.fn(() => []),
  deletePendingListings: vi.fn(),
  replaceMyListings: vi.fn(),
}))
const steam = vi.hoisted(() => ({ getMyListings: vi.fn() }))
vi.mock('../src/server/db', () => db)
vi.mock('../src/server/steam', () => steam)

const { refreshListings } = await import('../src/server/listings')

describe('refreshListings', () => {
  it('takes an empty answer as the truth: your last listing sold or was cancelled on Steam', async () => {
    steam.getMyListings.mockResolvedValueOnce({ total: 0, listings: [] })
    await expect(refreshListings()).resolves.toEqual({ ok: true, total: 0, confirmed: [] })
    expect(db.replaceMyListings).toHaveBeenCalledWith([])
  })

  it('keeps the cached listings when the request fails', async () => {
    db.replaceMyListings.mockClear()
    steam.getMyListings.mockRejectedValueOnce(new Error('Steam did not return your market listings (eResult 21)'))
    await expect(refreshListings()).resolves.toEqual({ ok: false, error: 'Steam did not return your market listings (eResult 21)' })
    expect(db.replaceMyListings).not.toHaveBeenCalled()
  })
})
