// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { beforeEach, describe, expect, it, vi } from 'vitest'

process.env.SKINHQ_RELIST_GAP_MS = '0'

const dbMock = vi.hoisted(() => ({ getItem: vi.fn(), listMyListings: vi.fn(), getCsfloatListing: vi.fn() }))
const listingsMock = vi.hoisted(() => ({
  clearPendingSell: vi.fn(),
  forgetListing: vi.fn(),
  markPendingSell: vi.fn(),
  pendingByAssetId: vi.fn(),
  refreshListings: vi.fn(async () => ({ ok: true })),
}))
const steamMock = vi.hoisted(() => ({ marketOrderSpread: vi.fn(), sellItem: vi.fn(), refreshInventoryContexts: vi.fn(), cancelListing: vi.fn() }))
const syncMock = vi.hoisted(() => ({ sync: { status: vi.fn(() => ({ running: false })) } }))

vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/listings', () => listingsMock)
vi.mock('../src/server/steam', () => steamMock)
vi.mock('../src/server/sync', () => syncMock)

const { belowMarket, dump, DUMP_MAX, dumpRunning, fillPrice, parseDumpBody, quote, staleRefusal } = await import('../src/server/dump')
const { steamNetFromBuyerPrice } = await import('../src/server/fees')

const CASE = 'Revolution Case'
const items: Record<string, { assetid: string; contextid: string; market_hash_name: string; marketable: number }> = {
  A1: { assetid: 'A1', contextid: '2', market_hash_name: CASE, marketable: 1 },
  A2: { assetid: 'A2', contextid: '16', market_hash_name: CASE, marketable: 1 },
  A3: { assetid: 'A3', contextid: '2', market_hash_name: CASE, marketable: 1 },
  LOCKED: { assetid: 'LOCKED', contextid: '2', market_hash_name: CASE, marketable: 0 },
  LISTED: { assetid: 'LISTED', contextid: '2', market_hash_name: CASE, marketable: 1 },
  AK: { assetid: 'AK', contextid: '2', market_hash_name: 'AK-47 | Redline (Field-Tested)', marketable: 1 },
}
// 1 bid at 11, 2 at 10, 100 at 9; lowest sell listing 12.
const spread = (levels: Array<[number, number]> = [[11, 1], [10, 2], [9, 100]], lowest: number | null = 12) => ({
  lowest_sell_cents: lowest, sell_count: 5, highest_buy_cents: levels[0]?.[0] ?? null, buy_count: 103, buy_levels: levels,
})
const accepted = { success: true, needs_mobile_confirmation: true, is_pending: true }
const refused = { success: false, needs_mobile_confirmation: false, is_pending: false, message: 'no' }

beforeEach(() => {
  vi.clearAllMocks()
  dbMock.getItem.mockImplementation((id: string) => items[id])
  dbMock.getCsfloatListing.mockReturnValue(undefined)
  dbMock.listMyListings.mockReturnValue([{ listingid: 'L', assetid: 'LISTED' }])
  listingsMock.pendingByAssetId.mockReturnValue(new Map())
  syncMock.sync.status.mockReturnValue({ running: false })
  steamMock.marketOrderSpread.mockResolvedValue(spread())
  steamMock.sellItem.mockResolvedValue(accepted)
})

describe('fillPrice', () => {
  const book: Array<[number, number]> = [[11, 1], [10, 2], [9, 3]]
  it('is the level the last copy needs', () => {
    expect(fillPrice(book, 1)).toBe(11)
    expect(fillPrice(book, 2)).toBe(10)
    expect(fillPrice(book, 3)).toBe(10)
    expect(fillPrice(book, 6)).toBe(9)
  })
  it('is null for a thin or empty book, and skips empty levels', () => {
    expect(fillPrice(book, 7)).toBeNull()
    expect(fillPrice([], 1)).toBeNull()
    expect(fillPrice(book, 0)).toBeNull()
    expect(fillPrice([[11, 0], [10, 1]], 1)).toBe(10)
  })
})

describe('staleRefusal', () => {
  it('allows a drop within 2% and a rise, refuses past it', () => {
    expect(staleRefusal(1000, 1000)).toBe(false)
    expect(staleRefusal(1000, 980)).toBe(false)
    expect(staleRefusal(1000, 979)).toBe(true)
    expect(staleRefusal(1000, 1200)).toBe(false)
  })
  it('refuses any drop on a cheap item', () => {
    expect(staleRefusal(40, 39)).toBe(true)
    expect(staleRefusal(40, 40)).toBe(false)
  })
})

describe('belowMarket', () => {
  it('is true more than 20% under the lowest listing, or with no listing', () => {
    expect(belowMarket(80, 100)).toBe(false)
    expect(belowMarket(79, 100)).toBe(true)
    expect(belowMarket(80, null)).toBe(true)
  })
})

describe('parseDumpBody', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1))
  it.each([
    [{}, /assetids/],
    [{ assetids: '1' }, /assetids/],
    [{ assetids: [] }, /assetids/],
    [{ assetids: ids(DUMP_MAX + 1) }, /assetids/],
    [{ assetids: ['1a'] }, /assetids/],
    [{ assetids: ['1', '1'] }, /repeat/],
    [{ assetids: ['1'], expected_cents: 2 }, /expected_cents/],
    [{ assetids: ['1'], expected_cents: 10.5 }, /expected_cents/],
    [{ assetids: ['1'], expected_cents: -5 }, /expected_cents/],
    [{ assetids: ['1'], expected_cents: '100' }, /expected_cents/],
    [{ assetids: ['1'], expected_cents: 10_000_001 }, /expected_cents/],
    [{ assetids: ['1'], expected_cents: 100, accept_below_market_cents: true }, /accept_below_market_cents/],
    [{ assetids: ['1'], expected_cents: 100, accept_below_market_cents: 2 }, /accept_below_market_cents/],
  ])('refuses %j', (body, msg) => {
    expect(parseDumpBody(body, true)).toMatch(msg)
  })
  it('passes a valid body', () => {
    expect(parseDumpBody({ assetids: ids(DUMP_MAX), expected_cents: 3, accept_below_market_cents: 3 }, true)).toEqual({
      assetids: ids(DUMP_MAX), expected_cents: 3, accept_below_market_cents: 3,
    })
    expect(parseDumpBody({ assetids: ['1'] }, false)).toEqual({ assetids: ['1'], expected_cents: 0, accept_below_market_cents: null })
    expect(parseDumpBody(null, false)).toMatch(/assetids/)
  })
})

describe('quote', () => {
  it('prices every dumpable copy at the level the last one needs, and lists the skips', async () => {
    const q = await quote(['A1', 'A2', 'A3', 'LOCKED', 'LISTED', '999'])
    expect(q).toMatchObject({
      market_hash_name: CASE, count: 3, fill_cents: 10, net_cents: steamNetFromBuyerPrice(10), top_bid_cents: 11,
      lowest_sell_cents: 12, below_market: false, problem: null,
    })
    expect('skipped' in q && q.skipped).toEqual([
      { assetid: 'LOCKED', message: 'not marketable' },
      { assetid: 'LISTED', message: 'already listed' },
      { assetid: '999', message: 'not in your inventory' },
    ])
  })

  it('leaves CSFloat copies out of the fill count and skips them, so they are no Steam refusals', async () => {
    dbMock.getCsfloatListing.mockImplementation((id: string) =>
      id === 'A2' ? { state: 'listed' } : id === 'A3' ? { state: 'sold' } : undefined,
    )
    const q = await quote(['A1', 'A2', 'A3'])
    expect(q).toMatchObject({ count: 1, fill_cents: 11 })
    expect('skipped' in q && q.skipped).toEqual([
      { assetid: 'A2', message: 'listed on CSFloat: delist it there first' },
      { assetid: 'A3', message: 'sold on CSFloat: deliver it first' },
    ])
    const r = await dump({ assetids: ['A1', 'A2', 'A3'], expected_cents: 11, accept_below_market_cents: null })
    expect('results' in r && r.results.map((x) => x.status)).toEqual(['skipped', 'skipped', 'listed'])
    expect(steamMock.sellItem).toHaveBeenCalledTimes(1)
  })
  it('flags a thin book, a too cheap bid and a bid far under the market', async () => {
    steamMock.marketOrderSpread.mockResolvedValue(spread([[11, 1]]))
    expect(await quote(['A1', 'A2'])).toMatchObject({ fill_cents: null, problem: 'thin' })
    steamMock.marketOrderSpread.mockResolvedValue(spread([[2, 5]]))
    expect(await quote(['A1'])).toMatchObject({ fill_cents: 2, net_cents: 0, problem: 'too_cheap' })
    steamMock.marketOrderSpread.mockResolvedValue(spread([[11, 5]], 20))
    expect(await quote(['A1'])).toMatchObject({ below_market: true })
  })
  it('reads no book when nothing is dumpable', async () => {
    expect(await quote(['LOCKED'])).toMatchObject({ count: 0, fill_cents: null })
    expect(steamMock.marketOrderSpread).not.toHaveBeenCalled()
  })
  it('refuses mixed or unknown items, earlier awaiting sells and a running sync', async () => {
    expect(await quote(['A1', 'AK'])).toEqual({ status: 400, error: expect.stringMatching(/one item/) })
    expect(await quote(['999'])).toEqual({ status: 400, error: expect.stringMatching(/inventory/) })
    listingsMock.pendingByAssetId.mockReturnValue(new Map([['X', { assetid: 'X', market_hash_name: CASE, state: 'awaiting' }]]))
    expect(await quote(['A1'])).toEqual({ status: 409, error: expect.stringMatching(/earlier sells/) })
    // A declined sell of the same name does not block.
    listingsMock.pendingByAssetId.mockReturnValue(new Map([['A1', { assetid: 'A1', market_hash_name: CASE, state: 'declined' }]]))
    expect(await quote(['A1'])).toMatchObject({ count: 1 })
    syncMock.sync.status.mockReturnValue({ running: true })
    expect(await quote(['A1'])).toEqual({ status: 409, error: expect.stringMatching(/sync/) })
  })
})

describe('dump', () => {
  const body = (assetids: string[], expected_cents: number, accept_below_market_cents: number | null = null) => ({ assetids, expected_cents, accept_below_market_cents })

  it('sells every copy at one price, from each copy’s context', async () => {
    const r = await dump(body(['A1', 'A2', 'A3', 'LISTED'], 10))
    const net = steamNetFromBuyerPrice(10)
    expect(steamMock.sellItem.mock.calls).toEqual([['A1', net, undefined], ['A2', net, '16'], ['A3', net, undefined]])
    expect('results' in r && r.results).toEqual([
      { assetid: 'LISTED', status: 'skipped', message: 'already listed' },
      ...['A1', 'A2', 'A3'].map((assetid) => ({ assetid, status: 'listed', bid_cents: 10, net_cents: net, needs_mobile_confirmation: true })),
    ])
    expect(listingsMock.markPendingSell).toHaveBeenCalledTimes(3)
  })

  it('sells at a risen bid and within the 2% tolerance', async () => {
    steamMock.marketOrderSpread.mockResolvedValue(spread([[500, 5]], 520))
    expect(await dump(body(['A1'], 400))).toMatchObject({ results: [{ status: 'listed', bid_cents: 500 }] })
    steamMock.marketOrderSpread.mockResolvedValue(spread([[490, 5]], 520))
    expect(await dump(body(['A1'], 500))).toMatchObject({ results: [{ status: 'listed', bid_cents: 490 }] })
  })

  it('sells nothing when the bid dropped, the book thinned out or the bid is too cheap', async () => {
    steamMock.marketOrderSpread.mockResolvedValue(spread([[10, 5]]))
    expect(await dump(body(['A1', 'A2'], 11))).toMatchObject({
      results: [
        { assetid: 'A1', status: 'stale', reason: 'dropped', expected_cents: 11, fresh_bid_cents: 10, fresh_net_cents: steamNetFromBuyerPrice(10) },
        { assetid: 'A2', status: 'stale', reason: 'dropped' },
      ],
    })
    steamMock.marketOrderSpread.mockResolvedValue(spread([[11, 1]]))
    expect(await dump(body(['A1', 'A2'], 11))).toMatchObject({ results: [{ reason: 'thin', fresh_bid_cents: null }, { reason: 'thin' }] })
    steamMock.marketOrderSpread.mockResolvedValue(spread([[2, 9]]))
    expect(await dump(body(['A1'], 3))).toMatchObject({ results: [{ reason: 'too_cheap' }] })
    expect(steamMock.sellItem).not.toHaveBeenCalled()
  })

  it('needs consent at this price or lower more than 20% under the fresh lowest listing', async () => {
    steamMock.marketOrderSpread.mockResolvedValue(spread([[50, 5]], 100))
    expect(await dump(body(['A1'], 50))).toMatchObject({ results: [{ status: 'stale', reason: 'below_market' }] })
    // Ticked at 51, but the book now fills at 50 (within the 2% drop): that is not what you agreed to.
    expect(await dump(body(['A1'], 50, 51))).toMatchObject({ results: [{ status: 'stale', reason: 'below_market', fresh_bid_cents: 50 }] })
    expect(steamMock.sellItem).not.toHaveBeenCalled()
    expect(await dump(body(['A1'], 50, 50))).toMatchObject({ results: [{ status: 'listed', bid_cents: 50 }] })
    expect(await dump(body(['A1'], 50, 45))).toMatchObject({ results: [{ status: 'listed' }] })
  })

  it('goes on after one refusal, and stops after two in a row', async () => {
    steamMock.sellItem.mockResolvedValueOnce(refused).mockResolvedValueOnce(accepted).mockResolvedValueOnce(refused)
    const one = await dump(body(['A1', 'A2', 'A3'], 10))
    expect('results' in one && one.results.map((x) => x.status)).toEqual(['failed', 'listed', 'failed'])

    steamMock.marketOrderSpread.mockResolvedValue(spread([[11, 50]], 12))
    steamMock.sellItem.mockResolvedValue(refused)
    const two = await dump(body(['A1', 'A2', 'A3'], 11))
    expect('results' in two && two.results.map((x) => x.status)).toEqual(['failed', 'failed', 'aborted'])
    expect(steamMock.sellItem).toHaveBeenCalledTimes(5)
  })

  it('keeps watching a sell whose answer was lost, and calls it unknown', async () => {
    steamMock.sellItem.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(accepted)
    const r = await dump(body(['A1', 'A2'], 10))
    expect('results' in r && r.results).toEqual([
      { assetid: 'A1', status: 'unknown', message: 'timeout: check Steam Mobile before dumping again' },
      expect.objectContaining({ assetid: 'A2', status: 'listed' }),
    ])
    expect(listingsMock.markPendingSell).toHaveBeenCalledWith({ assetid: 'A1', market_hash_name: CASE, price_cents: steamNetFromBuyerPrice(10) })

    steamMock.sellItem.mockRejectedValue(new Error('HTTP 502'))
    const two = await dump(body(['A1', 'A2', 'A3'], 10))
    expect('results' in two && two.results.map((x) => x.status)).toEqual(['unknown', 'unknown', 'aborted'])
  })

  it('stops when the session is gone', async () => {
    steamMock.sellItem.mockRejectedValue(new Error('Not logged in to Steam'))
    const r = await dump(body(['A1', 'A2'], 10))
    expect('results' in r && r.results).toEqual([
      { assetid: 'A1', status: 'failed', message: 'Not logged in to Steam' },
      { assetid: 'A2', status: 'aborted', message: 'stopped: Not logged in to Steam' },
    ])
  })

  it('fails the copies when the book cannot be read, and returns skips alone', async () => {
    steamMock.marketOrderSpread.mockRejectedValue(new Error('HTTP error 429'))
    expect(await dump(body(['A1'], 11))).toMatchObject({ results: [{ status: 'failed', message: /429/ }] })
    expect(await dump(body(['LOCKED'], 11))).toEqual({ market_hash_name: CASE, results: [{ assetid: 'LOCKED', status: 'skipped', message: 'not marketable' }] })
  })

  it('refuses a second dump while one runs, and a dump during a sync', async () => {
    let release: (v: unknown) => void = () => undefined
    steamMock.sellItem.mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
    const first = dump(body(['A1'], 11))
    await vi.waitFor(() => expect(steamMock.sellItem).toHaveBeenCalled())
    expect(await dump(body(['A2'], 11))).toEqual({ status: 409, error: 'a dump is already running' })
    expect(dumpRunning()).toBe(true)
    release(accepted)
    expect(await first).toMatchObject({ results: [{ status: 'listed' }] })
    expect(dumpRunning()).toBe(false)
    syncMock.sync.status.mockReturnValue({ running: true })
    expect(await dump(body(['A2'], 11))).toMatchObject({ status: 409 })
  })
})
