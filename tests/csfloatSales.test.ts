// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ItemRow } from '../src/server/db'
import type { LedgerRow } from '../src/shared/ledger'

// CSFloat sales on the list, on the real app and database. Trades and rates are
// made up; 1 EUR = 2 USD, so a 1000 ¢ sale nets 980 US cents and 490 euro cents.
const dir = vi.hoisted(() => {
  const d = `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-sales-${process.pid}-${Math.random().toString(36).slice(2)}`
  process.env.DATA_DIR = d
  process.env.CSFLOAT_API_KEY = 'test-key'
  process.env.SKINHQ_SESSION_KEY = 'test-key-for-sales-tests'
  return d
})
const fx = vi.hoisted(() => ({ down: false, asked: [] as string[][], hold: null as Promise<void> | null }))
vi.mock('../src/server/price', async (original) => ({
  ...(await original<typeof import('../src/server/price')>()),
  eurUsdRate: async () => 2,
  cachedEurUsd: () => ({ rate: 2, date: null, fallback: false }),
  eurUsdHistory: async (dates: string[]) => {
    fx.asked.push(dates)
    const hold = fx.hold
    fx.hold = null
    await hold
    return new Map(fx.down ? [] : dates.map((d) => [d, 2]))
  },
}))
vi.mock('../src/server/steamWeb', async (original) => ({ ...(await original<typeof import('../src/server/steamWeb')>()), steamId: () => '765' }))

const { createApp } = await import('../src/server/app')
const db = await import('../src/server/db')
const { recordCsfloatSales } = await import('../src/server/csfloatSales')
const { refreshCsfloat } = await import('../src/server/csfloatSelling')

const realFetch = globalThis.fetch
let server: Server
let base: string
beforeAll(async () => {
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.close()
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  db.db.exec('DELETE FROM ledger; DELETE FROM items; DELETE FROM csfloat_listings')
  fx.down = false
  fx.asked = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

const AK = 'AK-47 | Invented (Field-Tested)'
const trade = (id: unknown, asset: unknown, state = 'queued', over: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => ({
  id,
  state,
  created_at: '2026-12-08T10:00:00Z',
  contract: { price: 1000, item: { asset_id: asset, market_hash_name: AK, float_value: 0.2, ...item } },
  ...over,
})
const run = (...trades: unknown[]) => recordCsfloatSales(trades, false)
const item = (assetid: string): ItemRow => ({
  assetid, appid: 730, contextid: '2', market_hash_name: AK, name: AK, type: null, icon_url: null, tradable: 1, marketable: 1,
  raw: '{}', own_float: 0.2, own_seed: null, own_stickers: null, updated_at: '2026-12-01T00:00:00Z',
})
const post = (path: string, body: unknown) =>
  realFetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
/** A row added on the page. */
const add = async (over: Record<string, unknown> = {}): Promise<number> => {
  const res = await post('/api/ledger', { kind: 'item', name: AK, qty: 1, ...over })
  expect(res.status).toBe(200)
  return ((await res.json()) as { id: number }).id
}
/** An unsold buy of this asset. */
const bought = (assetid: string, cents = 300) =>
  db.upsertPurchases([{ assetid, market_hash_name: AK, float_value: null, paid_cents: cents, paid_at: '2026-01-01', source: 'Shop', notes: null, origin: 'manual' }])
const rows = () => db.listLedger()
const only = (): LedgerRow => {
  expect(rows()).toHaveLength(1)
  return rows()[0]
}
const writes = () => (db.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
const sold = { sold_cents: 490, sold_usd_cents: 980, sold_at: '2026-12-08', sold_on: 'CSFloat' }

describe('recording a sale', () => {
  it('fills the sale of the buy of that asset, and leaves the buy alone', async () => {
    bought('1')
    await run(trade('T1', '1'))
    expect(only()).toMatchObject({ ...sold, sold_ref: 'T1', sold_state: 'open', bought_cents: 300, source: 'Shop', float_value: 0.2, origin: 'manual' })
  })

  it('adds a row without a buy price for an asset the list does not know', async () => {
    await run(trade(77, 5, 'verified'))
    expect(only()).toMatchObject({ ...sold, sold_ref: '77', sold_state: 'done', assetid: '5', name: AK, bought_cents: null, origin: 'auto', qty: 1 })
  })

  it('asks no rate and writes nothing when nothing changed', async () => {
    await run(trade('T1', '1'))
    fx.asked = []
    const before = writes()
    await run(trade('T1', '1'))
    await run(trade('T1', '1'))
    expect([fx.asked, writes()]).toEqual([[], before])
  })

  it('keeps a price or date you changed, and only follows the delivery', async () => {
    await run(trade('T1', '1'))
    const id = only().id
    const body = { kind: 'item', name: AK, qty: 1, id, updated_at: only().updated_at, sold_cents: 500, sold_at: '2026-12-09', sold_on: 'CSFloat' }
    expect((await post('/api/ledger', body)).status).toBe(200)
    await run(trade('T1', '1', 'verified'))
    expect(only()).toMatchObject({ sold_cents: 500, sold_usd_cents: null, sold_at: '2026-12-09', sold_ref: 'T1', sold_state: 'done' })
  })

  it('attaches the trade to a sale you typed, keeping your euros and date', async () => {
    bought('1')
    db.db.prepare("UPDATE ledger SET sold_cents = 111, sold_at = '2026-12-01', sold_state = 'done'").run()
    await run(trade('T1', '1'))
    expect(only()).toMatchObject({ sold_cents: 111, sold_at: '2026-12-01', sold_usd_cents: 980, sold_ref: 'T1', sold_on: 'CSFloat', sold_state: 'open' })
  })

  it.each(['cancelled', 'failed'])('takes a %s sale off again, before and after it was done', async (end) => {
    bought('1')
    await run(trade('T1', '1'), trade('T2', '2'))
    await run(trade('T1', '1', end), trade('T2', '2', 'verified'))
    expect(rows()).toMatchObject([{ assetid: '1', bought_cents: 300, sold_cents: null, sold_ref: null, sold_state: null, sold_on: null }, { sold_ref: 'T2' }])
    await run(trade('T2', '2', end))
    expect(rows()).toMatchObject([{ assetid: '1' }])
    expect(rows()).toHaveLength(1)
  })

  it('keeps a cancelled row that has your notes', async () => {
    await run(trade('T1', '1'))
    db.db.prepare("UPDATE ledger SET notes = 'keep'").run()
    await run(trade('T1', '1', 'cancelled'))
    expect(only()).toMatchObject({ notes: 'keep', sold_cents: null, sold_ref: null })
  })

  it('handles a cancelled and a new trade of one asset in one read, and two open ones claim one row', async () => {
    bought('1')
    await run(trade('T1', '1'))
    await run(trade('T2', '1'), trade('T1', '1', 'cancelled'))
    expect(only()).toMatchObject({ sold_ref: 'T2', bought_cents: 300 })
    await run(trade('T3', '1'), trade('T2', '1'))
    expect(only().sold_ref).toBe('T2')
    fx.asked = []
    await run(trade('T3', '1'), trade('T2', '1'))
    expect(fx.asked).toEqual([])
  })

  it('finds the buy of a copy that came back under a new asset id by its float', async () => {
    await add({ float_value: 0.2000001, bought_cents: 300 })
    await run(trade('T1', '9'))
    expect(only()).toMatchObject({ assetid: '9', sold_ref: 'T1', bought_cents: 300 })
  })

  it.each([
    ['another float', { float_value: 0.21, bought_cents: 300 }],
    ['a used one', { float_value: 0.2, bought_cents: 300, used: true }],
  ])('does not re-key onto %s', async (_what, over) => {
    await add(over)
    await run(trade('T1', '9'))
    expect(rows()).toHaveLength(2)
  })

  it('does not re-key onto a copy you still have, or when two match', async () => {
    db.upsertItems([item('3')])
    bought('3')
    db.db.prepare('UPDATE ledger SET float_value = 0.2').run()
    await run(trade('T1', '9'))
    expect(rows()).toHaveLength(2)
    db.db.exec('DELETE FROM ledger')
    await add({ float_value: 0.2, bought_cents: 1 })
    await add({ float_value: 0.2, bought_cents: 2 })
    await run(trade('T1', '9'))
    expect(rows()).toHaveLength(3)
  })

  it.each(['queued', 'verified'])('asks about a %s sale that may be on the list already, without counting it', async (state) => {
    await add({ sold_cents: 500 })
    await add({ sold_cents: 450 })
    await add({ sold_cents: 600 }) // over 10% more
    await add({ sold_cents: 490, float_value: 0.5 }) // another copy
    await add({ sold_cents: 490, name: 'Other | Thing (Field-Tested)' })
    await run(trade('T1', '1', state))
    const auto = rows().at(-1)!
    expect(auto).toMatchObject({ sold_state: 'probable', sold_ref: 'T1', sold_cents: 490 })
    const list = (await (await realFetch(`${base}/api/ledger`)).json()) as { rows: Array<{ id: number; link_ids?: number[] }>; totals: { received_cents: number } }
    expect(list.rows.at(-1)!.link_ids).toEqual(rows().slice(0, 2).map((r) => r.id))
    expect(list.totals.received_cents).toBe(2530)
    // Probable stays probable until you say, whatever the trade does.
    await run(trade('T1', '1', 'verified'))
    expect(rows().at(-1)!.sold_state).toBe('probable')
    await run(trade('T1', '1', 'cancelled'))
    expect(rows()).toHaveLength(5)
  })

  it.each([
    ['the same float, whatever the amount', { sold_cents: 9000, float_value: 0.2 }, 'probable'],
    ['a float typed with fewer digits', { sold_cents: 490, float_value: 0.2001 }, 'probable'],
    ['a float typed with fewer digits and another amount', { sold_cents: 9000, float_value: 0.2001 }, 'open'],
    ['another float', { sold_cents: 490, float_value: 0.25 }, 'open'],
    ['a quantity row by its amount per copy', { sold_cents: 3430, qty: 7 }, 'probable'],
    ['a quantity row with another amount per copy', { sold_cents: 490, qty: 7 }, 'open'],
  ])('matches %s', async (_what, over, state) => {
    await add(over)
    await run(trade('T1', '1'))
    expect(rows()[1].sold_state).toBe(state)
  })

  it('is not the confirmed Steam sale of another item', async () => {
    await add({ sold_cents: 490 })
    db.db.prepare("UPDATE ledger SET assetid = '77', origin = 'auto', sold_on = 'Steam', float_value = 0.2").run()
    await run(trade('T1', '1'))
    expect(db.listLedger().map((r) => r.sold_state)).toEqual(['done', 'open'])
  })

  it('takes 2 cents as near on cheap items', async () => {
    await add({ sold_cents: 5 })
    await run(trade('T1', '1', 'queued', { contract: { price: 7, item: { asset_id: '1', market_hash_name: AK } } }))
    expect(rows()[1]).toMatchObject({ sold_cents: 3, sold_state: 'probable' })
  })

  it('names a quantity row the sale may be part of, and does not link onto it', async () => {
    const many = await add({ sold_cents: 3430, qty: 7 })
    await run(trade('T1', '1'))
    const list = (await (await realFetch(`${base}/api/ledger`)).json()) as { rows: Array<{ link_ids?: number[]; hint_ids?: number[] }> }
    expect(list.rows[1]).toMatchObject({ link_ids: [], hint_ids: [many] })
    expect((await post('/api/ledger/link', { from: rows()[1].id, to: many })).status).toBe(409)
  })

  it('does not re-key onto a buy made after the sale', async () => {
    await add({ float_value: 0.2, bought_cents: 300, bought_at: '2026-12-09' })
    await run(trade('T1', '9'))
    expect(rows()).toHaveLength(2)
  })

  it.each([
    ['no id', trade(undefined, '1')],
    ['an object id', trade({}, '1')],
    ['a rounded id', trade(2 ** 60, '1')],
    ['no asset', trade('B', undefined)],
    ['no price', trade('B', '1', 'queued', { contract: { item: { asset_id: '1' } } })],
    ['a price as text', trade('B', '1', 'queued', { contract: { price: '1000', item: { asset_id: '1' } } })],
    ['no date', trade('B', '1', 'queued', { created_at: undefined })],
    ['a date that is none', trade('B', '1', 'queued', { created_at: '2026-99-99' })],
    ['a date to come', trade('B', '1', 'queued', { created_at: '2999-01-01T00:00:00Z' })],
    ['no name', trade('B', '1', 'queued', {}, { market_hash_name: 7 })],
    ['nothing at all', null],
  ])('skips a trade with %s and records the others', async (_what, bad) => {
    await run(bad, trade('OK', '2', 'queued', {}, { float_value: '0.2' }))
    expect(only()).toMatchObject({ sold_ref: 'OK', float_value: null })
  })

  it('records nothing without a rate, and does on the next poll', async () => {
    fx.down = true
    await run(trade('T1', '1'))
    expect(rows()).toEqual([])
    fx.down = false
    await run(trade('T1', '1'))
    expect(only().sold_ref).toBe('T1')
  })

  it('says it when older sales were not read', async () => {
    await recordCsfloatSales([], true)
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/older ones are not on your list/))
  })
})

describe('the listings pass', () => {
  const stub = (trades: unknown[]) =>
    vi.stubGlobal('fetch', async (url: string | URL) => {
      const path = new URL(String(url)).pathname
      const body = path === '/api/v1/me' ? { user: { steam_id: '765' } } : path.endsWith('/trades') ? { trades } : { data: [] }
      return new Response(JSON.stringify(body))
    })

  it('records the sale and blocks the item; a failing write, list or rate leaves the pass and the block', async () => {
    const warned = (text: RegExp) => vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(text)))
    db.db.exec("CREATE TRIGGER boom BEFORE INSERT ON ledger WHEN new.sold_ref = 'T2' BEGIN SELECT RAISE(ABORT, 'boom'); END")
    stub([trade('T1', '1'), trade('T2', '2'), trade('T3', '3')])
    expect(await refreshCsfloat()).toEqual({ ok: true, notes: [] })
    await vi.waitFor(() => expect(rows().map((r) => r.sold_ref)).toEqual(['T1', 'T3']))
    db.db.exec('DROP TRIGGER boom')
    await warned(/could not record sale T2 on your list: boom/)
    expect(db.listCsfloatListings().map((r) => [r.assetid, r.state])).toEqual([['1', 'sold'], ['2', 'sold'], ['3', 'sold']])

    db.db.exec('ALTER TABLE ledger RENAME TO hidden')
    expect(await refreshCsfloat()).toEqual({ ok: true, notes: [] })
    await warned(/could not record your CSFloat sales/)
    db.db.exec('ALTER TABLE hidden RENAME TO ledger')

    fx.down = true
    fx.asked = []
    expect(await refreshCsfloat()).toEqual({ ok: true, notes: [] })
    expect(fx.asked).toHaveLength(1)
    expect(db.listCsfloatListings()).toHaveLength(3)
    vi.unstubAllGlobals()
  })

  it('does not wait for the rates, and runs once more with the newest trades', async () => {
    let answer = () => {}
    fx.hold = new Promise<void>((resolve) => (answer = resolve))
    stub([trade('T1', '1')])
    expect((await refreshCsfloat()).ok).toBe(true)
    expect(rows()).toEqual([])
    const first = run(trade('T2', '2'))
    const last = run(trade('T1', '1', 'cancelled'), trade('T3', '3'))
    expect(last).toBe(first)
    answer()
    await last
    // T1 was recorded by the first run and taken off by the second; T2 was superseded.
    expect(rows().map((r) => r.sold_ref)).toEqual(['T3'])
    vi.unstubAllGlobals()
  })
})

describe('POST /api/ledger/link', () => {
  const link = async (from: unknown, to: unknown) => (await post('/api/ledger/link', { from, to })).status

  it('moves an unconfirmed sale onto the sale it is, keeping your euros, key and buy', async () => {
    const id = await add({ sold_cents: 500, bought_cents: 300, sold_at: '2026-12-01' })
    db.setImportKey(id, 'k')
    await run(trade('T1', '1'))
    expect(await link(rows()[1].id, id)).toBe(200)
    expect(only()).toMatchObject({
      id, assetid: '1', float_value: 0.2, sold_cents: 500, sold_usd_cents: 980, sold_at: '2026-12-08', sold_on: 'CSFloat', sold_ref: 'T1', sold_state: 'open', bought_cents: 300, import_key: 'k',
    })
    // It is that row now: the next poll adds nothing.
    await run(trade('T1', '1', 'verified'))
    expect(only().sold_state).toBe('done')
  })

  it.each([['queued', 'open'], ['verified', 'done']])('keeps a %s sale as a separate one', async (state, expected) => {
    await add({ sold_cents: 500 })
    await run(trade('T1', '1', state))
    expect(await link(rows()[1].id, null)).toBe(200)
    expect(rows()[1].sold_state).toBe(expected)
  })

  it('moves a sale without a buy price onto the unsold buy it belongs to', async () => {
    await run(trade('T1', '1', 'verified'))
    const buy = await add({ bought_cents: 300 })
    expect(await link(rows()[0].id, buy)).toBe(200)
    expect(only()).toMatchObject({ id: buy, ...sold, assetid: '1', sold_ref: 'T1', sold_state: 'done', bought_cents: 300 })
  })

  it('refuses what cannot be linked and writes nothing', async () => {
    db.upsertItems([item('3')])
    bought('3') // a copy you still have
    const unpriced = await add()
    const many = await add({ qty: 2, bought_cents: 1 })
    const other = await add({ name: 'Other | Thing (Field-Tested)', bought_cents: 1 })
    const manual = await add({ sold_cents: 490 })
    await run(trade('T1', '1'), trade('T2', '2', 'queued', {}, { float_value: 0.3 }))
    const [a, b] = rows().slice(-2)
    const before = writes()
    for (const to of [unpriced, many, other, b.id, a.id, rows()[0].id]) expect(await link(a.id, to)).toBe(409)
    expect(await link(manual, a.id)).toBe(409)
    expect(await link(manual, null)).toBe(409)
    expect(await link(a.id, 999)).toBe(404)
    expect(await link(999, null)).toBe(404)
    for (const [from, to] of [['1', null], [a.id, undefined], [a.id, 'x'], [0, 1]]) expect(await link(from, to)).toBe(400)
    expect(writes()).toBe(before)
    // Notes on both rows: one of them would be lost.
    db.db.prepare("UPDATE ledger SET notes = 'x' WHERE id = ?").run(a.id)
    db.db.prepare("UPDATE ledger SET notes = 'y' WHERE id = ?").run(manual)
    expect(await link(a.id, manual)).toBe(409)
    // "Count it" is always possible.
    expect(await link(a.id, null)).toBe(200)
  })

  it('merges a buy the import put on an unconfirmed sale', async () => {
    const id = await add({ sold_cents: 500 })
    await run(trade('T1', '1'))
    const auto = rows()[1].id
    db.db.prepare("UPDATE ledger SET bought_cents = 300, bought_usd_cents = 600, bought_rate_source = 'ecb', bought_at = '2026-10-01', import_key = 'k', notes = 'n' WHERE id = ?").run(auto)
    expect(await link(auto, id)).toBe(200)
    expect(only()).toMatchObject({ id, sold_cents: 500, sold_ref: 'T1', bought_cents: 300, bought_usd_cents: 600, bought_rate_source: 'ecb', bought_at: '2026-10-01', import_key: 'k', notes: 'n' })
  })

  it('merges two rows that both came from the file, keeping the key of the moved one', async () => {
    const id = await add({ sold_cents: 500 })
    await run(trade('T1', '1'))
    db.setImportKey(id, 'old')
    db.setImportKey(rows()[1].id, 'new')
    expect(await link(rows()[1].id, id)).toBe(200)
    expect(only()).toMatchObject({ id, sold_ref: 'T1', import_key: 'new' })
  })

  it('hints at a look-alike with other details instead of offering it', async () => {
    const id = await add({ sold_cents: 500, notes: 'yours' })
    await run(trade('T1', '1'))
    db.db.prepare("UPDATE ledger SET notes = 'other' WHERE sold_ref = 'T1'").run()
    const list = (await (await realFetch(`${base}/api/ledger`)).json()) as { rows: Array<{ link_ids?: number[]; hint_ids?: number[] }> }
    expect(list.rows[1]).toMatchObject({ link_ids: [], hint_ids: [id] })
  })

  it('does not merge two different buys, or give a row with a buy a second one', async () => {
    const id = await add({ sold_cents: 500, bought_cents: 200 })
    const unsold = await add({ bought_cents: 300 })
    await run(trade('T1', '1'))
    const auto = rows()[2].id
    db.db.prepare('UPDATE ledger SET bought_cents = 300 WHERE id = ?').run(auto)
    expect(await link(auto, id)).toBe(409)
    expect(await link(auto, unsold)).toBe(409)
  })
})

describe('import after CSFloat', () => {
  it('offers the automatic row as the same sale, and filling keeps what CSFloat said', async () => {
    await run(trade('T1', '1', 'verified'))
    const id = only().id
    const csv = 'name,price,sold\nAK-47 | Invented,3.00,5.00'
    type Preview = { check: string; choices: Array<{ line: number; same?: Array<{ id: number }> }> }
    const preview = (await (await post('/api/purchases/import', { csv })).json()) as Preview
    expect(preview.choices).toMatchObject([{ line: 2, same: [{ id }] }])
    expect(rows()).toHaveLength(1)
    expect((await post('/api/purchases/import', { csv, commit: true, expect: preview.check, choices: { 2: { row: id } } })).status).toBe(200)
    expect(only()).toMatchObject({ id, ...sold, sold_ref: 'T1', sold_state: 'done', bought_cents: 300 })
    await run(trade('T1', '1', 'verified'))
    expect(rows()).toHaveLength(1)
  })
})
