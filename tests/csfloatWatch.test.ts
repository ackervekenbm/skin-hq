// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The one CSFloat cooldown (prices, sales, the poller) and the watch loop.
const dbMock = vi.hoisted(() => ({
  db: { transaction: (fn: () => void) => fn },
  latestPriceSnapshots: vi.fn(),
  listCsfloatListings: vi.fn(() => []),
  listMyListings: vi.fn(() => []),
  listPendingListings: vi.fn(() => []),
  getItem: vi.fn(),
  getCsfloatListing: vi.fn(),
  upsertCsfloatListing: vi.fn(),
  deleteCsfloatListings: vi.fn(),
}))
vi.mock('../src/server/db', () => dbMock)
vi.mock('../src/server/steam', () => ({ lastFullInventoryRead: () => null, priceOverview: vi.fn(), marketOrderSpread: vi.fn() }))
vi.mock('../src/server/steamWeb', () => ({ steamId: () => null }))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const fetchMock = vi.fn()
const csfloatCalls = () => fetchMock.mock.calls.filter(([u]) => new URL(String(u)).host === 'csfloat.com').length

async function load() {
  vi.resetModules()
  process.env.CSFLOAT_API_KEY = 'k'
  process.env.SKINHQ_CSFLOAT_POLL_MIN = '5'
  const price = await import('../src/server/price')
  const cs = await import('../src/server/csfloatSelling')
  return { csfloat: price.providers.find((p) => p.name === 'csfloat')!, cs }
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.CSFLOAT_API_KEY
  delete process.env.SKINHQ_CSFLOAT_POLL_MIN
})

describe('the shared CSFloat cooldown', () => {
  it('a 429 in a price lookup pauses the sales, the other prices and the poller', async () => {
    const { csfloat, cs } = await load()
    fetchMock.mockImplementation(async (u: string) => (new URL(u).host === 'csfloat.com' ? json({}, 429) : new Response('')))
    expect(await csfloat.getItem('X', { detail: true })).toMatchObject({ error: 'CSFloat rate-limited (HTTP 429)', fatal: true })
    expect(csfloatCalls()).toBe(1)
    expect(await csfloat.getSales!('X', { detail: true })).toMatchObject({ fatal: true, error: expect.stringMatching(/paused/) })
    expect(await csfloat.getItem('Y')).toMatchObject({ fatal: true, error: expect.stringMatching(/paused/) })
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, fatal: true })
    expect(csfloatCalls()).toBe(1)
  })

  it("a rejected key on the poller's read pauses the prices", async () => {
    const { csfloat, cs } = await load()
    fetchMock.mockImplementation(async () => json({}, 401))
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, fatal: true })
    expect(await csfloat.getItem('X', { detail: true })).toMatchObject({ error: expect.stringMatching(/paused/) })
    expect(csfloatCalls()).toBe(1)
    // The next poll is skipped as paused and waits out the rest of the 1 h pause.
    const paused = await cs.refreshCsfloat()
    expect(paused).toMatchObject({ ok: false, paused: true })
    expect(cs.nextDelay(paused, 300_000, 300_000)).toBeGreaterThan(3_500_000)
  })
})

describe('nextDelay', () => {
  it('resets after a success, doubles on a 429 up to an hour, and waits the hour after a rejected key', async () => {
    const { cs } = await load()
    const base = 300_000
    expect(cs.nextDelay({ ok: true, notes: [] }, 1_200_000, base)).toBe(base)
    expect(cs.nextDelay({ ok: false, error: 'CSFloat rate-limited (HTTP 429)', fatal: true, notes: [] }, base, base)).toBe(600_000)
    expect(cs.nextDelay({ ok: false, error: 'CSFloat rate-limited (HTTP 429)', fatal: true, notes: [] }, 3_000_000, base)).toBe(3_600_000)
    expect(cs.nextDelay({ ok: false, error: 'CSFloat rejected the API key (HTTP 401)', fatal: true, notes: [] }, base, base)).toBe(3_600_000)
    expect(cs.nextDelay({ ok: false, error: 'CSFloat unavailable (HTTP 503)', notes: [] }, base, base)).toBe(base)
    // A skip during a short shared pause waits the base, not the hour.
    expect(cs.nextDelay({ ok: false, error: 'CSFloat paused', fatal: true, paused: true, notes: [] }, 1_200_000, base)).toBe(base)
  })
})

describe('startCsfloatWatch', () => {
  it('polls with zero rows, skips while a sync runs, and does nothing without a key', async () => {
    vi.useFakeTimers()
    const { cs } = await load()
    fetchMock.mockImplementation(async (u: string) => {
      const { host, pathname } = new URL(u)
      if (host !== 'csfloat.com') return new Response('')
      return pathname === '/api/v1/me' ? json({ user: { steam_id: '765' } }) : json([])
    })
    let busy = true
    cs.startCsfloatWatch(() => busy)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(csfloatCalls()).toBe(0) // a sync was running
    busy = false
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(csfloatCalls()).toBe(3) // /me, stall, trades
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(csfloatCalls()).toBe(5) // /me is cached
  })

  it('stays off without a key or with SKINHQ_CSFLOAT_POLL_MIN=0', async () => {
    vi.useFakeTimers()
    vi.resetModules()
    delete process.env.CSFLOAT_API_KEY
    const off = await import('../src/server/csfloatSelling')
    off.startCsfloatWatch(() => false)
    expect(await off.refreshCsfloat()).toEqual({ ok: true, notes: [] })
    expect(off.csfloatGrid([])).toBeNull()
    expect(await off.listOnCsfloat('1', 100)).toEqual({ status: 409, body: { error: 'CSFloat is off: set CSFLOAT_API_KEY' } })
    expect(await off.delistOnCsfloat('1')).toMatchObject({ status: 409 })
    vi.resetModules()
    process.env.CSFLOAT_API_KEY = 'k'
    process.env.SKINHQ_CSFLOAT_POLL_MIN = '0'
    const sync = await import('../src/server/csfloatSelling')
    sync.startCsfloatWatch(() => false)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
