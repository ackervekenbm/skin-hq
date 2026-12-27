// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The CSFloat routes on the real app, with a key and CSFloat stubbed; requests
// to our own server go through to the real fetch.
const dir = vi.hoisted(() => {
  const d = `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-csfr-${process.pid}-${Math.random().toString(36).slice(2)}`
  process.env.DATA_DIR = d
  process.env.SKINHQ_SESSION_KEY = 'test-key-for-app-tests'
  process.env.CSFLOAT_API_KEY = 'test-key'
  return d
})

const LID = '900000000000000001'
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
let create: () => Response | Promise<Response>
let del: () => Response
const realFetch = globalThis.fetch
const csfloat: string[] = []
vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  if (url.hostname === '127.0.0.1') return realFetch(input, init)
  if (url.host === 'www.ecb.europa.eu') return new Response("<Cube currency='USD' rate='1.1'/>")
  csfloat.push(`${init?.method ?? 'GET'} ${url.pathname}`)
  if (url.pathname === '/api/v1/listings' && init?.method === 'POST') return create()
  if (url.pathname.startsWith('/api/v1/listings/')) return del()
  if (url.pathname === '/api/v1/me') return json({ user: { steam_id: '765' } })
  return json([])
})

const { createApp } = await import('../src/server/app')
const db = await import('../src/server/db')

let server: Server
let base: string
beforeAll(async () => {
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  db.db.exec('DELETE FROM csfloat_listings; DELETE FROM items;')
  db.upsertItems([
    { assetid: '1', appid: 730, contextid: '2', market_hash_name: 'AK', name: 'AK', type: null, icon_url: null, tradable: 1, marketable: 1, raw: '{}', own_float: null, own_seed: null, own_stickers: null, updated_at: '2026-12-01T00:00:00Z' },
  ])
  create = () => json({ id: LID, price: 1234 })
  del = () => json({})
  csfloat.length = 0
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })

describe('CSFloat routes', () => {
  it.each([
    [{ assetid: 'abc', price_usd_cents: 100 }],
    [{ assetid: '1', price_usd_cents: 1.5 }],
    [{ assetid: '1', price_usd_cents: 0 }],
    [{ assetid: '1', price_usd_cents: 10_000_001 }],
    [{ assetid: '1', price_usd_cents: '100' }],
    [{ assetid: 1, price_usd_cents: 100 }],
  ])('rejects %j with 400', async (body) => {
    expect((await post('/api/csfloat/list', body)).status).toBe(400)
    expect(csfloat).toEqual([])
  })

  it('rejects a bad delist id with 400 and a cross-site write with 403', async () => {
    expect((await post('/api/csfloat/delist', { assetid: '../me' })).status).toBe(400)
    expect((await post('/api/csfloat/list', { assetid: '1', price_usd_cents: 100 }, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect(csfloat).toEqual([])
  })

  it('lists (200), refuses a second list (409), shows it in the grid and delists (200)', async () => {
    const listed = await post('/api/csfloat/list', { assetid: '1', price_usd_cents: 1234 })
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({ success: true, listing_id: LID, price_usd_cents: 1234 })
    expect((await post('/api/csfloat/list', { assetid: '1', price_usd_cents: 1234 })).status).toBe(409)
    const grid = await (await fetch(`${base}/api/grid`)).json()
    expect(grid.items[0].csfloat).toEqual({ state: 'listed', price_usd_cents: 1234, listing_id: LID, external: false })
    expect(grid.counts.csfloat_listed).toBe(1)
    expect(grid.csfloat).toMatchObject({ eur_usd: expect.any(Number), todo: [] })
    expect((await post('/api/sell', { assetid: '1', price: 100 })).status).toBe(200) // refused by the guard, in the body
    const delisted = await post('/api/csfloat/delist', { assetid: '1' })
    expect(delisted.status).toBe(200)
    expect(csfloat).toContain(`DELETE /api/v1/listings/${LID}`)
  })

  it('answers 202 when CSFloat does not answer the create', async () => {
    create = () => json({}, 502)
    const res = await post('/api/csfloat/list', { assetid: '1', price_usd_cents: 1234 })
    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ uncertain: true })
  })

  it("passes CSFloat's message through verbatim", async () => {
    create = () => json({ message: 'Item is not tradable <b>yet</b>' }, 400)
    const res = await post('/api/csfloat/list', { assetid: '1', price_usd_cents: 1234 })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Item is not tradable <b>yet</b>' })
  })

  it('refuses a Steam sell of a CSFloat item', async () => {
    db.upsertCsfloatListing({ assetid: '1', listing_id: LID, market_hash_name: 'AK', price_usd_cents: 1, state: 'listed' })
    const res = await post('/api/sell', { assetid: '1', price: 100 })
    expect(await res.json()).toMatchObject({ success: false, message: 'listed on CSFloat: delist it there first' })
  })
})
