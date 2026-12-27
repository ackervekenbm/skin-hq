// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The dump routes on the real app and a throwaway database; the Steam calls are stubbed.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-dump-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-dump-route-tests'
process.env.SKINHQ_RELIST_GAP_MS = '0'

const steamStub = vi.hoisted(() => ({
  marketOrderSpread: vi.fn(async () => ({ lowest_sell_cents: 12, sell_count: 3, highest_buy_cents: 11, buy_count: 50, buy_levels: [[11, 50]] })),
  sellItem: vi.fn(async () => ({ success: true, needs_mobile_confirmation: true, is_pending: true })),
}))
vi.mock('../src/server/steam', async (importOriginal) => ({ ...(await importOriginal<object>()), ...steamStub }))

const { createApp } = await import('../src/server/app')
const db = await import('../src/server/db')

let server: Server
let base: string
beforeAll(async () => {
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const row = (assetid: string, market_hash_name: string) => ({
    assetid, appid: 730, contextid: '2', market_hash_name, name: market_hash_name, type: null, icon_url: null,
    tradable: 1, marketable: 1, raw: '{}', own_float: null, own_seed: null, own_stickers: null, updated_at: '2026-12-01T00:00:00Z',
  })
  db.upsertItems([row('11', 'Revolution Case'), row('12', 'Revolution Case'), row('21', 'Kilowatt Case'), row('31', 'Fracture Case')])
})
afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

// Each test starts with no pending sells, so the order they run in does not matter.
beforeEach(() => {
  vi.clearAllMocks()
  db.db.prepare('DELETE FROM pending_listings').run()
})

describe('dump routes', () => {
  it('validates the body', async () => {
    const ids = Array.from({ length: 21 }, (_, i) => String(i + 1))
    expect((await post('/api/dump/quote', { assetids: ids })).status).toBe(400)
    expect((await post('/api/dump', { assetids: ['11'] })).status).toBe(400)
    expect((await post('/api/dump', { assetids: ['11'], expected_cents: 11, accept_below_market_cents: true })).status).toBe(400)
    expect((await post('/api/dump/quote', { assetids: ['11', '21'] })).status).toBe(400)
  })

  it('refuses a non-JSON write', async () => {
    const res = await fetch(`${base}/api/dump`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })
    expect(res.status).toBe(403)
  })

  it('quotes, then dumps at the quoted price', async () => {
    const q = await (await post('/api/dump/quote', { assetids: ['11', '12'] })).json()
    expect(q).toMatchObject({ market_hash_name: 'Revolution Case', count: 2, fill_cents: 11, net_cents: 9 })
    const res = await post('/api/dump', { assetids: ['11', '12'], expected_cents: q.fill_cents })
    expect(res.status).toBe(200)
    expect((await res.json()).results.map((r: { status: string }) => r.status)).toEqual(['listed', 'listed'])
    expect(steamStub.sellItem).toHaveBeenCalledWith('11', 9, undefined)
  })

  it('answers 409 while this item has an awaiting sell', async () => {
    db.upsertPendingListing({ assetid: '99', market_hash_name: 'Kilowatt Case', price_cents: 9 })
    expect((await post('/api/dump/quote', { assetids: ['21'] })).status).toBe(409)
    expect((await post('/api/dump', { assetids: ['21'], expected_cents: 11 })).status).toBe(409)
  })

  it('answers 409 to a second dump, a sell and a relist while one runs', async () => {
    let release: (v: unknown) => void = () => undefined
    steamStub.sellItem.mockReturnValueOnce(new Promise((resolve) => (release = resolve)) as never)
    const first = post('/api/dump', { assetids: ['21'], expected_cents: 11 })
    await vi.waitFor(() => expect(steamStub.sellItem).toHaveBeenCalledWith('21', 9, undefined))
    expect((await post('/api/dump', { assetids: ['31'], expected_cents: 11 })).status).toBe(409)
    expect((await post('/api/sell', { assetid: '31', price: 9 })).status).toBe(409)
    expect((await post('/api/relist', { listingid: '1', assetid: '31', price: 9 })).status).toBe(409)
    release({ success: true, needs_mobile_confirmation: true, is_pending: true })
    expect((await first).status).toBe(200)
  })

  it('answers 502 when the book cannot be read', async () => {
    steamStub.marketOrderSpread.mockRejectedValueOnce(new Error('HTTP 500'))
    expect((await post('/api/dump/quote', { assetids: ['31'] })).status).toBe(502)
  })
})
