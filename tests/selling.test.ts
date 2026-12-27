// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest'

process.env.SKINHQ_RELIST_GAP_MS = '0'

const dbMock = vi.hoisted(() => ({
  getItem: vi.fn(),
  listMyListings: vi.fn(),
  getCsfloatListing: vi.fn(),
  setListingCancelled: vi.fn(),
}))
const listingsMock = vi.hoisted(() => ({
  forgetListing: vi.fn(),
  markPendingSell: vi.fn(),
  pendingByAssetId: vi.fn(() => new Map()),
  recheckListings: vi.fn(async () => ({ ok: true })),
  refreshListings: vi.fn(async () => ({ ok: true })),
}))
const steamMock = vi.hoisted(() => ({
  cancelListing: vi.fn(),
  refreshInventoryContexts: vi.fn(async () => ({ total: 1 })),
  sellItem: vi.fn(),
}))

vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/listings', () => listingsMock)
vi.mock('../src/server/steam', () => steamMock)

const { cancel, relist, sellAndTrack, whenIdle } = await import('../src/server/selling')

const accepted = { success: true, needs_mobile_confirmation: true, is_pending: true }

beforeEach(() => {
  vi.clearAllMocks()
  dbMock.listMyListings.mockReturnValue([{ listingid: 'L1', assetid: 'A1', market_hash_name: 'AK', price_cents: 1000, updated_at: '' }])
  dbMock.getItem.mockReturnValue({ assetid: 'A1', contextid: '2', market_hash_name: 'AK' })
  steamMock.cancelListing.mockResolvedValue({ success: true })
  steamMock.sellItem.mockResolvedValue(accepted)
})

describe('whenIdle', () => {
  it('waits for a sell on its way to Steam to be recorded before it lets the app stop', async () => {
    let answer: (v: unknown) => void = () => {}
    steamMock.sellItem.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const stop = vi.fn(() => expect(listingsMock.markPendingSell).toHaveBeenCalledTimes(1))
    const selling = sellAndTrack('A1', '2', 900)
    whenIdle(stop)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(stop).not.toHaveBeenCalled()
    answer(accepted)
    await selling
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
  })

  it('runs at once when nothing is being sold', () => {
    const stop = vi.fn()
    whenIdle(stop)
    expect(stop).toHaveBeenCalledTimes(1)
  })
})

describe('cancel', () => {
  it('forgets a cancelled listing', async () => {
    expect(await cancel('L1')).toEqual({ success: true })
    expect(listingsMock.forgetListing).toHaveBeenCalledWith('L1')
    expect(listingsMock.recheckListings).not.toHaveBeenCalled()
  })

  it.each([
    ['its answer was lost', () => steamMock.cancelListing.mockRejectedValue(new Error('timed out')), 'timed out'],
    ['Steam refused it', () => steamMock.cancelListing.mockResolvedValue({ success: false }), 'Steam refused to cancel the listing'],
  ])('asks Steam again when %s, and says what it found', async (_case, answer, why) => {
    answer()
    expect(await cancel('L1')).toEqual({ success: false, message: `${why}; it still showed as listed just now` })
    expect(steamMock.refreshInventoryContexts).not.toHaveBeenCalled()

    listingsMock.recheckListings.mockResolvedValueOnce({ ok: false })
    expect(await cancel('L1')).toEqual({ success: false, message: `${why}; it may still be listed, sync to check` })

    dbMock.listMyListings.mockReturnValue([])
    expect(await cancel('L1')).toEqual({ success: false, message: `${why}, but the listing is gone: cancelled or sold` })
    expect(steamMock.refreshInventoryContexts).toHaveBeenCalledTimes(1)
  })

  it('throws without a session: nothing was cancelled', async () => {
    steamMock.cancelListing.mockRejectedValue(new Error('Not logged in to Steam'))
    await expect(cancel('L1')).rejects.toThrow('Not logged in')
    expect(listingsMock.recheckListings).not.toHaveBeenCalled()
  })
})

describe('sellAndTrack', () => {
  it('marks an accepted sell as pending, and leaves a refused one alone', async () => {
    expect(await sellAndTrack('A1', '2', 900)).toEqual(accepted)
    expect(listingsMock.markPendingSell).toHaveBeenCalledWith({ assetid: 'A1', market_hash_name: 'AK', price_cents: 900 })

    vi.clearAllMocks()
    steamMock.sellItem.mockResolvedValue({ success: false, needs_mobile_confirmation: false, is_pending: false, message: 'no' })
    expect((await sellAndTrack('A1', '2', 900)).success).toBe(false)
    expect(listingsMock.markPendingSell).not.toHaveBeenCalled()
  })

  it('watches a sell whose answer was lost like an accepted one, and says so', async () => {
    steamMock.sellItem.mockRejectedValue(new Error('timed out'))
    expect(await sellAndTrack('A1', '2', 900)).toMatchObject({ success: false, unknown: true, message: 'timed out: check Steam Mobile before selling it again' })
    expect(listingsMock.markPendingSell).toHaveBeenCalledWith({ assetid: 'A1', market_hash_name: 'AK', price_cents: 900 })
  })

  it('keeps the item waiting, at its first price, when Steam says an earlier sell still awaits approval', async () => {
    steamMock.sellItem.mockResolvedValue({ success: false, needs_mobile_confirmation: false, is_pending: true, message: 'You already have a listing for this item pending confirmation.' })
    listingsMock.pendingByAssetId.mockReturnValueOnce(new Map([['A1', { price_cents: 700 }]]))
    expect((await sellAndTrack('A1', '2', 900)).success).toBe(false)
    expect(listingsMock.markPendingSell).toHaveBeenLastCalledWith({ assetid: 'A1', market_hash_name: 'AK', price_cents: 700 })
    await sellAndTrack('A1', '2', 900)
    expect(listingsMock.markPendingSell).toHaveBeenLastCalledWith({ assetid: 'A1', market_hash_name: 'AK', price_cents: null })
  })

  it('throws without a session: nothing was sold, so nothing is watched', async () => {
    for (const message of ['Not logged in to Steam', 'Not Logged In']) {
      steamMock.sellItem.mockRejectedValue(new Error(message))
      await expect(sellAndTrack('A1', '2', 900)).rejects.toThrow(message)
    }
    expect(listingsMock.markPendingSell).not.toHaveBeenCalled()
  })

  it('passes a non-default context on to Steam', async () => {
    await sellAndTrack('A1', '16', 900)
    expect(steamMock.sellItem).toHaveBeenCalledWith('A1', 900, '16')
    await sellAndTrack('A1', '2', 900)
    expect(steamMock.sellItem).toHaveBeenLastCalledWith('A1', 900, undefined)
  })
})

describe('relist', () => {
  it('cancels, re-reads the contexts, then sells from the context the item is in now', async () => {
    dbMock.getItem.mockReturnValue({ assetid: 'A1', contextid: '16', market_hash_name: 'AK' })
    const r = await relist('L1', 'A1', 1100)
    expect(r).toEqual({ step: 'sell', ...accepted })
    expect(steamMock.cancelListing).toHaveBeenCalledWith('L1')
    expect(listingsMock.forgetListing).toHaveBeenCalledWith('L1')
    expect(steamMock.refreshInventoryContexts).toHaveBeenCalled()
    expect(steamMock.sellItem).toHaveBeenCalledWith('A1', 1100, '16')
    // Order matters: the sell only after the cancel.
    expect(steamMock.cancelListing.mock.invocationCallOrder[0]).toBeLessThan(steamMock.sellItem.mock.invocationCallOrder[0])
  })

  it('refuses a listing that is not this asset, without touching Steam', async () => {
    const r = await relist('L1', 'OTHER', 1100)
    expect(r).toMatchObject({ step: 'cancel', success: false })
    expect(steamMock.cancelListing).not.toHaveBeenCalled()
  })

  it('stops when Steam refuses the cancel, so nothing is sold', async () => {
    steamMock.cancelListing.mockResolvedValue({ success: false })
    expect(await relist('L1', 'A1', 1100)).toMatchObject({ step: 'cancel', success: false })
    expect(steamMock.sellItem).not.toHaveBeenCalled()
    expect(listingsMock.forgetListing).not.toHaveBeenCalled()
  })

  it('sells nothing when the answer to the cancel was lost, even if the listing is gone', async () => {
    steamMock.cancelListing.mockImplementation(async () => {
      dbMock.listMyListings.mockReturnValue([])
      throw new Error('timed out')
    })
    expect(await relist('L1', 'A1', 1100)).toEqual({ step: 'cancel', success: false, message: 'timed out, but the listing is gone: cancelled or sold' })
    expect(steamMock.sellItem).not.toHaveBeenCalled()
  })

  it('says the item is now unlisted when the new sell fails or throws', async () => {
    steamMock.sellItem.mockResolvedValue({ success: false, needs_mobile_confirmation: false, is_pending: false, message: 'price too low' })
    const refused = await relist('L1', 'A1', 1100)
    expect(refused).toMatchObject({ step: 'sell', success: false })
    expect('message' in refused && refused.message).toMatch(/cancelled.*price too low.*not listed now/)

    steamMock.sellItem.mockRejectedValue(new Error('Not Logged In'))
    const thrown = await relist('L1', 'A1', 1100)
    expect('message' in thrown && thrown.message).toMatch(/cancelled.*Not Logged In.*not listed now/)
  })

  it("doesn't claim the item is unlisted when the new sell's answer was lost", async () => {
    steamMock.sellItem.mockRejectedValue(new Error('timed out'))
    const r = await relist('L1', 'A1', 1100)
    expect(r).toMatchObject({ step: 'sell', success: false, unknown: true })
    expect('message' in r && r.message).toMatch(/cancelled.*timed out.*check Steam Mobile/)
    expect('message' in r && r.message).not.toMatch(/not listed now/)
  })

  it('still sells when the context refresh fails, from the stored context', async () => {
    steamMock.refreshInventoryContexts.mockRejectedValue(new Error('429'))
    expect((await relist('L1', 'A1', 1100)).success).toBe(true)
    expect(steamMock.sellItem).toHaveBeenCalledWith('A1', 1100, undefined)
  })
})
