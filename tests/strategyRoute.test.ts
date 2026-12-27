// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// POST /api/strategy and the strategy fields of /api/grid, on the real app and a throwaway database.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-strategy-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-strategy-route-tests'

const { createApp } = await import('../src/server/app')
const db = await import('../src/server/db')
const { steamBuyerPriceFromSeller } = await import('../src/shared/fees')

const AK = 'AK-47 | Redline (Field-Tested)'
const CASE = 'Revolution Case'
let server: Server
let base: string
beforeAll(async () => {
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const row = (assetid: string, market_hash_name: string) => ({
    assetid,
    appid: 730,
    contextid: '2',
    market_hash_name,
    name: market_hash_name,
    type: null,
    icon_url: null,
    tradable: 1,
    marketable: 1,
    raw: '{}',
    own_float: null,
    own_seed: null,
    own_stickers: null,
    updated_at: '2026-12-01T00:00:00Z',
  })
  db.upsertItems([row('11', AK), row('12', AK), row('13', AK), row('21', CASE), row('22', CASE), row('31', 'Fracture Case')])
  // Today's Steam snapshot is also the 7-day median: €10.00 over 34 sales.
  db.insertPriceSnapshot({
    market_hash_name: AK,
    provider: 'steam',
    lowest_cents: 1100,
    median_cents: 1000,
    volume: 34,
    highest_buy_cents: 800,
    had_error: 0,
  })
  db.insertPriceSnapshot({
    market_hash_name: CASE,
    provider: 'steam',
    lowest_cents: 150,
    median_cents: 148,
    volume: 500,
    highest_buy_cents: 140,
    had_error: 0,
  })
  db.upsertPurchases([
    {
      assetid: '12',
      market_hash_name: AK,
      float_value: null,
      paid_cents: 1000,
      paid_at: null,
      source: null,
      notes: null,
      origin: 'manual',
    },
  ])
})
afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  db.db.prepare('DELETE FROM strategies').run()
  db.replaceMyListings([])
})

const post = (body: unknown) =>
  fetch(`${base}/api/strategy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
const set = async (body: unknown) => {
  const res = await post(body)
  expect(res.status).toBe(200)
  return res.json()
}
const grid = async () => {
  const body = (await (await fetch(`${base}/api/grid`)).json()) as {
    items: Array<Record<string, unknown> & { assetid: string }>
  }
  return new Map(body.items.map((i) => [i.assetid, i]))
}

describe('POST /api/strategy', () => {
  it('refuses bad fields, unknown assets and non-JSON writes', async () => {
    expect((await post({ assetid: 'x', strategy: 'dump' })).status).toBe(400)
    expect((await post({ assetid: '11', strategy: 'hodl' })).status).toBe(400)
    expect((await post({ assetid: '11' })).status).toBe(400)
    expect((await post({ assetid: '11', strategy: 'dump', all_copies: 'yes' })).status).toBe(400)
    const missing = await post({ assetid: '999', strategy: 'dump' })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'not in your inventory' })
    const text = await fetch(`${base}/api/strategy`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    })
    expect(text.status).toBe(403)
    expect(db.listStrategies()).toEqual([])
  })

  it('sets one copy, then all copies replace the per-copy picks', async () => {
    expect(await set({ assetid: '11', strategy: 'premium' })).toEqual({
      strategy: 'premium',
      scope: 'asset',
    })
    expect(await set({ assetid: '12', strategy: 'trader', all_copies: true })).toEqual({ strategy: 'trader', scope: 'name' })
    expect(db.listStrategies()).toMatchObject([{ market_hash_name: AK, assetid: '', strategy: 'trader' }])
    const g = await grid()
    expect([g.get('11')?.strategy, g.get('11')?.strategy_scope]).toEqual(['trader', 'name'])
  })

  it('clears a skin-wide pick on the only copy left (the picker sends all_copies for one copy)', async () => {
    await set({ assetid: '31', strategy: 'trader', all_copies: true })
    expect(await set({ assetid: '31', strategy: null, all_copies: true })).toEqual({ strategy: null, scope: null })
    expect(db.listStrategies()).toEqual([])
  })

  it('clears one copy back to the skin, and all copies to none', async () => {
    await set({ assetid: '11', strategy: 'dump', all_copies: true })
    await set({ assetid: '12', strategy: 'premium' })
    expect(await set({ assetid: '12', strategy: null })).toEqual({
      strategy: 'dump',
      scope: 'name',
    })
    expect(await set({ assetid: '13', strategy: null, all_copies: true })).toEqual({ strategy: null, scope: null })
    expect(db.listStrategies()).toEqual([])
  })
})

describe('/api/grid strategy fields', () => {
  it('suggests a Trader price that gets back what you paid, per copy', async () => {
    await set({ assetid: '11', strategy: 'trader', all_copies: true })
    const g = await grid()
    // No purchase: 2% over the €10.00 median.
    expect(g.get('11')?.suggestion).toMatchObject({
      kind: 'list',
      buyer_cents: 1020,
      clamped: null,
      confidence: 'high',
    })
    // Paid €10.00: buyers must pay €11.50 for that, over the lowest listing (€11.00).
    expect(g.get('12')?.suggestion).toMatchObject({
      kind: 'hold',
      floor_buyer_cents: 1150,
    })
    expect(g.get('11')?.dump_candidate).toBe(false)
  })

  it("doesn't treat your own cheapest listing as the competition", async () => {
    await set({ assetid: '11', strategy: 'trader', all_copies: true })
    // Copy 13 is listed at the lowest price (seller €9.58 = buyers €11.00).
    expect(steamBuyerPriceFromSeller(958)).toBe(1100)
    db.replaceMyListings([
      {
        listingid: '5',
        assetid: '13',
        market_hash_name: AK,
        price_cents: 958,
        updated_at: '',
      },
    ])
    const g = await grid()
    expect(g.get('11')?.suggestion).toMatchObject({
      kind: 'list',
      buyer_cents: 1020,
    })
    expect((g.get('11')?.suggestion as { reason: string }).reason).toContain('your listing is the lowest')
  })

  it('reads the Premium gap on a listed Premium copy only', async () => {
    await set({ assetid: '13', strategy: 'premium' })
    db.replaceMyListings([
      {
        listingid: '5',
        assetid: '13',
        market_hash_name: AK,
        price_cents: 1026,
        updated_at: '',
      },
    ])
    const g = await grid()
    const gap = g.get('13')?.premium_gap as {
      pct: number
      vs: string
      ref_cents: number
    }
    expect(gap).toMatchObject({ vs: 'sold', ref_cents: 1000 })
    expect(gap.pct).toBeCloseTo(((steamBuyerPriceFromSeller(1026) - 1000) / 1000) * 100)
    expect(g.get('11')?.premium_gap).toBeNull()
    expect(g.get('11')?.suggestion).toBeNull()
  })

  it('flags cheap, liquid, sellable items without a strategy as Dump candidates', async () => {
    db.replaceMyListings([
      {
        listingid: '6',
        assetid: '22',
        market_hash_name: CASE,
        price_cents: 120,
        updated_at: '',
      },
    ])
    let g = await grid()
    expect(g.get('21')?.dump_candidate).toBe(true)
    // Listed: not sellable, so not a candidate.
    expect(g.get('22')?.dump_candidate).toBe(false)
    await set({ assetid: '21', strategy: 'premium' })
    g = await grid()
    expect(g.get('21')?.dump_candidate).toBe(false)
    // On CSFloat: can't be sold on Steam now, so not a candidate either.
    await set({ assetid: '21', strategy: null })
    db.upsertCsfloatListing({ assetid: '21', listing_id: '77', market_hash_name: CASE, price_usd_cents: 160, state: 'listed', seen_in_inventory: 1 })
    g = await grid()
    expect(g.get('21')?.dump_candidate).toBe(false)
    db.deleteCsfloatListings(['21'])
  })
})
