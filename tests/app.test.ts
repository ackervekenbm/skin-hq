// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The real app on a random port, against a throwaway database and no Steam session.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-app-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-app-tests'

const { createApp } = await import('../src/server/app')
const { sync } = await import('../src/server/sync')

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

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })

describe('createApp', () => {
  it('answers the health check', async () => {
    const res = await fetch(`${base}/api/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true })
  })

  it('tells browsers never to show it inside another page, also when it refuses the request', async () => {
    for (const res of [await fetch(`${base}/api/health`), await post('/api/sell', {}, { 'Sec-Fetch-Site': 'cross-site' })]) {
      expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    }
  })

  it('answers any other path with the app, also when installed under a dot folder', async () => {
    const home = `${dir}/.local/skin-hq`
    mkdirSync(`${home}/dist`, { recursive: true })
    writeFileSync(`${home}/dist/index.html`, 'the app')
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(home)
    const other = createApp().listen(0, '127.0.0.1')
    cwd.mockRestore()
    try {
      await new Promise((resolve) => other.once('listening', resolve))
      const res = await fetch(`http://127.0.0.1:${(other.address() as AddressInfo).port}/some/page`)
      expect([res.status, await res.text()]).toEqual([200, 'the app'])
    } finally {
      other.close()
    }
  })

  it.each(['/api/inventory', '/api/items', '/api/mylistings'])('has no raw data route %s', async (path) => {
    expect((await fetch(base + path)).status).toBe(404)
  })

  it('refuses an unknown host name', async () => {
    // fetch won't let us set Host, so go through node:http.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/health`, { headers: { Host: 'evil.example' } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(421)
  })

  it('refuses a non-JSON or cross-site write', async () => {
    const plain = await fetch(`${base}/api/sell`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })
    expect(plain.status).toBe(403)
    expect((await post('/api/sell', {}, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
  })

  it('validates a sell before it reaches Steam', async () => {
    expect((await post('/api/sell', { assetid: 'abc', price: 100 })).status).toBe(400)
  })

  it('answers 409 to the CSFloat routes without a key, after validating them', async () => {
    expect((await post('/api/csfloat/list', { assetid: '1', price_usd_cents: 100 })).status).toBe(409)
    expect(await (await post('/api/csfloat/delist', { assetid: '1' })).json()).toEqual({ error: 'CSFloat is off: set CSFLOAT_API_KEY' })
    expect((await post('/api/csfloat/list', { assetid: '1', price_usd_cents: 2 })).status).toBe(400)
  })

  it('answers a sync once it runs, without waiting for it to finish', async () => {
    const start = vi.spyOn(sync, 'start').mockResolvedValue({ done: new Promise(() => {}) })
    expect(await (await post('/api/sync', {})).json()).toMatchObject({ started: true })
    start.mockResolvedValue(null)
    expect(await (await post('/api/sync', {})).json()).toMatchObject({ started: false })
    start.mockRestore()
  })

  it('serves the grid from the cache', async () => {
    const res = await fetch(`${base}/api/grid`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ items: [], counts: { inventory: 0 } })
  })
})

describe('purchase routes', () => {
  const REDLINE = 'AK-47 | Redline (Field-Tested)'
  const row = (assetid: string, market_hash_name: string, own_float: number | null = null) => ({
    assetid, appid: 730, contextid: '2', market_hash_name, name: market_hash_name, type: null, icon_url: null,
    tradable: 1, marketable: 1, raw: '{}', own_float, own_seed: null, own_stickers: null, updated_at: '2026-12-01T00:00:00Z',
  })
  beforeAll(async () => {
    const db = await import('../src/server/db')
    db.upsertItems([row('101', REDLINE, 0.2), row('102', 'Kilowatt Case')])
  })

  it.each([
    [{ assetid: 'x', paid_cents: 1 }, 400],
    [{ assetid: '999', paid_cents: 1 }, 404],
    [{ assetid: '101', paid_cents: 1.5 }, 400],
    [{ assetid: '101', paid_cents: -1 }, 400],
    [{ assetid: '101', paid_cents: 10_000_001 }, 400],
    [{ assetid: '101', paid_cents: 1, paid_at: '2026-02-30' }, 400],
    [{ assetid: '101', paid_cents: 1, paid_at: '2999-01-01' }, 400],
    [{ assetid: '101', paid_cents: 1, notes: 'n'.repeat(501) }, 400],
    [{ assetid: '101', paid_cents: 1, source: 5 }, 400],
  ])('validates %j', async (body, status) => {
    expect((await post('/api/purchase', body)).status).toBe(status)
  })

  it('saves, shows in the grid and clears a purchase', async () => {
    const res = await post('/api/purchase', { assetid: '101', paid_cents: 0, paid_at: '2026-03-04', source: '  Drop ', notes: '' })
    expect(await res.json()).toMatchObject({ purchase: { paid_cents: 0, paid_at: '2026-03-04', source: 'Drop', notes: null, origin: 'manual', float_value: 0.2 } })
    const grid = await (await fetch(`${base}/api/grid`)).json()
    expect(grid.items.find((i: { assetid: string }) => i.assetid === '101').purchase).toEqual({ paid_cents: 0, paid_at: '2026-03-04', source: 'Drop', notes: null, updated_at: expect.any(String) })
    expect(grid.portfolio).toMatchObject({ withPurchase: 1, costCents: 0 })
    expect(await (await post('/api/purchase', { assetid: '101', paid_cents: null })).json()).toEqual({ purchase: null })
  })

  it('refuses a non-JSON write and an oversized body', async () => {
    const plain = await fetch(`${base}/api/purchases/import`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'name,price' })
    expect(plain.status).toBe(403)
    const big = await post('/api/purchase', { assetid: '101', paid_cents: 1, pad: 'x'.repeat(150_000) })
    expect(big.status).toBe(413)
    expect(await big.json()).toEqual({ error: expect.any(String) })
  })

  it('takes a larger body on the import route, up to 1 MB of CSV', async () => {
    expect((await post('/api/purchases/import', { csv: `name,price,pad\nKilowatt Case,1,${'x'.repeat(150_000)}` })).status).toBe(200)
    expect((await post('/api/purchases/import', { csv: 'x'.repeat(1024 * 1024 + 1) })).status).toBe(413)
    expect((await post('/api/purchases/import', { csv: 5 })).status).toBe(400)
    expect(await (await post('/api/purchases/import', { csv: 'name,date\nA,1' })).json()).toEqual({ error: expect.stringMatching(/price/) })
  })

  it('previews, commits once, and is unchanged on a re-import', async () => {
    const csv = `name,float,price,date\n${REDLINE},0.2,"12,50",3/4/2026\nKilowatt Case,,"0,80",\nAWP | Nope (FN),,1,`
    const preview = await (await post('/api/purchases/import', { csv })).json()
    expect(preview.summary).toEqual({ new: 2, update: 0, override: 0, unchanged: 0, ambiguous: 0, unmatched: 1, invalid: 0 })
    expect(preview.committed).toBe(0)
    expect(preview.rows[0]).toMatchObject({ status: 'new', assetid: '101', paid_cents: 1250, paid_at: '2026-04-03' })

    const commit = await (await post('/api/purchases/import', { csv, commit: true, expect: preview.check })).json()
    expect(commit.committed).toBe(2)
    const again = await (await post('/api/purchases/import', { csv })).json()
    expect(again.summary).toMatchObject({ new: 0, unchanged: 2 })
  })

  it('answers 409 and writes nothing when the inventory changed since the preview', async () => {
    const csv = 'name,price\nM4A1-S | Nitro (Minimal Wear),3'
    const preview = await (await post('/api/purchases/import', { csv })).json()
    expect(preview.summary.unmatched).toBe(1)
    const db = await import('../src/server/db')
    db.upsertItems([row('103', 'M4A1-S | Nitro (Minimal Wear)')])
    const res = await post('/api/purchases/import', { csv, commit: true, expect: preview.check })
    expect(res.status).toBe(409)
    expect(db.getPurchase('103')).toBeUndefined()
  })

  it('answers 409 when the same summary would now land on another asset', async () => {
    const db = await import('../src/server/db')
    db.upsertItems([row('201', 'Revolution Case')])
    const csv = 'name,price\nRevolution Case,2'
    const preview = await (await post('/api/purchases/import', { csv })).json()
    expect(preview.rows[0]).toMatchObject({ status: 'new', assetid: '201' })
    // The case left and came back under a new asset id: still "1 new", but not the asset you saw.
    db.db.prepare("DELETE FROM items WHERE assetid = '201'").run()
    db.upsertItems([row('202', 'Revolution Case')])
    const res = await post('/api/purchases/import', { csv, commit: true, expect: preview.check })
    expect(res.status).toBe(409)
    expect(db.getPurchase('202')).toBeUndefined()
  })
})

describe('sold route', () => {
  it('answers what an owned item sold for, null for an unknown one, 400 for a bad id', async () => {
    const db = await import('../src/server/db')
    const hash = 'M4A4 | Howl (Field-Tested)'
    db.upsertItems([
      { assetid: '301', appid: 730, contextid: '2', market_hash_name: hash, name: hash, type: null, icon_url: null, tradable: 1, marketable: 1, raw: '{}', own_float: 0.2, own_seed: null, own_stickers: null, updated_at: '2026-12-01T00:00:00Z' },
    ])
    db.insertPriceSnapshot({ market_hash_name: hash, provider: 'steam', lowest_cents: 5000, median_cents: 4800, volume: 6 })
    expect((await fetch(`${base}/api/sold?assetid=abc`)).status).toBe(400)
    expect((await fetch(`${base}/api/sold`)).status).toBe(400)
    expect(await (await fetch(`${base}/api/sold?assetid=999`)).json()).toEqual({ sold: null })
    // No CSFloat key in tests: Steam's aggregate only.
    expect(await (await fetch(`${base}/api/sold?assetid=301`)).json()).toMatchObject({
      sold: { csfloat: null, steam: { source: 'steam', reference_cents: 4800, n: 6, confidence: 'medium' }, primary: { source: 'steam' }, recent: [] },
    })
  })
})
