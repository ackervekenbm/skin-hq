// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LedgerRow } from '../src/shared/ledger'

// The ledger routes on the real app and database; only the exchange rates are made up.
const dir = vi.hoisted(
  () => `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-ledger-${process.pid}-${Math.random().toString(36).slice(2)}`,
)
process.env.DATA_DIR = dir
process.env.SKINHQ_SESSION_KEY = 'test-key-for-ledger-tests'

// USD per EUR by date; a date that is not listed has no rate (the ECB is unreachable).
const fx = vi.hoisted(() => ({ history: {} as Record<string, number>, today: 2, during: null as null | (() => void) }))
vi.mock('../src/server/price', async (original) => ({
  ...(await original<typeof import('../src/server/price')>()),
  eurUsdRate: async () => fx.today,
  cachedEurUsd: () => ({ rate: fx.today, date: null, fallback: false }),
  eurUsdHistory: async (dates: string[]) => {
    const during = fx.during
    fx.during = null
    during?.()
    return new Map(dates.filter((d) => fx.history[d]).map((d) => [d, fx.history[d]]))
  },
}))

const { createApp } = await import('../src/server/app')
const db = await import('../src/server/db')
const { resolveUsd, statusOf, totalsOf } = await import('../src/server/ledger')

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
  db.db.exec('DELETE FROM ledger; DELETE FROM deposits; DELETE FROM items')
  fx.history = {}
  fx.today = 2
  fx.during = null
})

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const buy = { kind: 'item', name: 'Invented Knife', qty: 1 }
/** A save as the page sends it: with the row's updated_at. */
const edit = (id: number, body: Record<string, unknown>) =>
  post('/api/ledger', { ...buy, ...body, id, updated_at: db.getLedger(id)?.updated_at ?? '' })
const add = async (over: Record<string, unknown> = {}): Promise<number> => {
  const res = await post('/api/ledger', { ...buy, ...over })
  expect(res.status).toBe(200)
  return ((await res.json()) as { id: number }).id
}
const deposit = (deposited_at: string, eur_cents: number, usd_cents: number, id?: number) =>
  post('/api/deposits', { id, deposited_at, eur_cents, usd_cents })
const euros = (id: number) => {
  const r = db.getLedger(id)!
  return [r.bought_cents, r.bought_rate_source]
}
const item = (assetid: string) => ({
  assetid, appid: 730, contextid: '2', market_hash_name: 'Invented Knife', name: 'Invented Knife', type: null, icon_url: null,
  tradable: 1, marketable: 1, raw: '{}', own_float: 0.5, own_seed: null, own_stickers: null, updated_at: '2026-12-01T00:00:00Z',
})

describe('rate source order', () => {
  const dep = { id: 1, deposited_at: '2026-03-01', eur_cents: 900, usd_cents: 1000 }

  it('takes the deposit, else the ECB, else today', () => {
    expect(resolveUsd(1000, '2026-03-02', [dep], 1.25, 2)).toEqual({ cents: 900, source: 'deposit' })
    expect(resolveUsd(1000, '2026-02-28', [dep], 1.25, 2)).toEqual({ cents: 800, source: 'ecb' })
    expect(resolveUsd(1000, '2026-02-28', [dep], null, 2)).toEqual({ cents: 500, source: 'estimate' })
    expect(resolveUsd(1000, '2026-02-28', [dep], null, null)).toBeNull()
  })

  it('stores typed euros first, then follows the same order over the routes', async () => {
    fx.history = { '2026-02-10': 1.25 }
    await deposit('2026-03-01', 900, 1000)
    const typed = await add({ bought_usd_cents: 1000, bought_cents: 950, bought_at: '2026-03-05' })
    const byDeposit = await add({ bought_usd_cents: 1000, bought_at: '2026-03-05' })
    const byEcb = await add({ bought_usd_cents: 1000, bought_at: '2026-02-10' })
    const estimated = await add({ bought_usd_cents: 1000, bought_at: '2026-02-11' })
    expect([euros(typed), euros(byDeposit), euros(byEcb), euros(estimated)]).toEqual([
      [950, 'manual'],
      [900, 'deposit'],
      [800, 'ecb'],
      [500, 'estimate'],
    ])
  })

  it('dates an undated buy by the day it was entered, and a later deposit leaves older buys alone', async () => {
    const today = new Date().toISOString().slice(0, 10)
    fx.history = { '2026-01-10': 1.25, [today]: 1.6 }
    const older = await add({ bought_usd_cents: 1000, bought_at: '2026-01-10' })
    const undated = await add({ bought_usd_cents: 1000 })
    expect(euros(undated)).toEqual([625, 'ecb'])
    await deposit('2026-02-01', 900, 1000)
    expect(euros(older)).toEqual([800, 'ecb'])
    expect(euros(undated)).toEqual([900, 'deposit'])
    // A past deposit entered late does reprice.
    await deposit('2026-01-01', 700, 1000)
    expect(euros(older)).toEqual([700, 'deposit'])
  })

  it('recomputes on edit and delete of a deposit, never over typed euros', async () => {
    fx.history = { '2026-03-05': 1.25 }
    const auto = await add({ bought_usd_cents: 1000, bought_at: '2026-03-05' })
    const typed = await add({ bought_usd_cents: 1000, bought_cents: 950, bought_at: '2026-03-05' })
    await deposit('2026-03-01', 900, 1000)
    const [{ id }] = db.listDeposits()
    await deposit('2026-03-01', 850, 1000, id)
    expect(euros(auto)).toEqual([850, 'deposit'])
    expect((await post('/api/deposits/delete', { id })).status).toBe(200)
    expect(euros(auto)).toEqual([800, 'ecb'])
    expect(euros(typed)).toEqual([950, 'manual'])
  })

  it('keeps the stored euros when the lookup fails', async () => {
    await deposit('2026-03-01', 900, 1000)
    const row = await add({ bought_usd_cents: 1000, bought_at: '2026-03-05' })
    await post('/api/deposits/delete', { id: db.listDeposits()[0].id })
    expect(euros(row)).toEqual([900, 'deposit'])
    // Saving the row again with a note must not downgrade it to an estimate.
    await edit(row, { bought_usd_cents: 1000, bought_at: '2026-03-05', notes: 'note' })
    expect(euros(row)).toEqual([900, 'deposit'])
    // Other dollars are a new amount.
    await edit(row, { bought_usd_cents: 2000, bought_at: '2026-03-05' })
    expect(euros(row)).toEqual([1000, 'estimate'])
  })
})

describe('/api/purchase in dollars', () => {
  it('keeps the dollars when a note is edited, drops them when the euros change', async () => {
    db.upsertItems([item('11')])
    await deposit('2026-03-01', 900, 1000)
    const save = async (body: Record<string, unknown>) =>
      ((await (await post('/api/purchase', { assetid: '11', paid_at: '2026-03-05', ...body })).json()) as { purchase: object }).purchase
    expect(await save({ paid_usd_cents: 1000 })).toMatchObject({ paid_cents: 900, paid_usd_cents: 1000, rate_source: 'deposit', float_value: 0.5 })
    expect(await save({ paid_cents: 900, notes: 'edited' })).toMatchObject({ paid_usd_cents: 1000, rate_source: 'deposit', notes: 'edited' })
    const grid = (await (await fetch(`${base}/api/grid`)).json()) as { items: Array<{ purchase: object }> }
    expect(grid.items[0].purchase).toMatchObject({ paid_usd_cents: 1000, rate_source: 'deposit' })
    expect(await save({ paid_usd_cents: 1000, paid_cents: 910 })).toMatchObject({ paid_cents: 910, rate_source: 'manual' })
    expect(await save({ paid_cents: 500 })).toMatchObject({ paid_cents: 500, paid_usd_cents: null, rate_source: null })
    expect((await post('/api/purchase', { assetid: '11', paid_usd_cents: 1.5 })).status).toBe(400)
    expect((await post('/api/purchase', { assetid: '11' })).status).toBe(400)
  })

  it('refuses a save or a clear from a form that was opened on an older price', async () => {
    db.upsertItems([item('11')])
    const save = (body: Record<string, unknown>) => post('/api/purchase', { assetid: '11', paid_cents: 100, ...body })
    // Opened before there was a price, on two devices: the second save must not win unseen.
    expect((await save({ seen: null, notes: 'from the desktop', source: 'Shop' })).status).toBe(200)
    expect((await save({ seen: null, paid_cents: 200 })).status).toBe(409)
    expect((await save({ seen: null, paid_cents: null })).status).toBe(409)
    const now = db.getPurchase('11')!
    expect(now).toMatchObject({ paid_cents: 100, notes: 'from the desktop', source: 'Shop' })
    expect((await save({ seen: now.updated_at, paid_cents: 200, notes: 'from the desktop', source: 'Shop' })).status).toBe(200)
    expect(db.getPurchase('11')).toMatchObject({ paid_cents: 200, source: 'Shop' })
  })

  it('takes the same save again after a lost answer, but not over a newer one', async () => {
    db.upsertItems([item('14')])
    const mine = { assetid: '14', paid_cents: 100, seen: null }
    await post('/api/purchase', mine)
    expect((await post('/api/purchase', mine)).status).toBe(200)
    await post('/api/purchase', { ...mine, paid_cents: 200, seen: db.getPurchase('14')!.updated_at })
    expect((await post('/api/purchase', mine)).status).toBe(409)
    const clear = { assetid: '14', paid_cents: null, seen: db.getPurchase('14')!.updated_at }
    expect((await post('/api/purchase', clear)).status).toBe(200)
    expect((await post('/api/purchase', clear)).status).toBe(200)
  })

  it('refuses a dollar price when another one was saved while it waited for the rate', async () => {
    db.upsertItems([item('15')])
    fx.history = { '2026-03-05': 1.25 }
    const save = { assetid: '15', paid_usd_cents: 1000, paid_at: '2026-03-05', seen: null }
    fx.during = () => {
      db.upsertPurchases([{ assetid: '15', market_hash_name: 'x', float_value: null, paid_cents: 777, paid_at: null, source: null, notes: 'newer', origin: 'manual' }])
    }
    expect((await post('/api/purchase', save)).status).toBe(409)
    expect(db.getPurchase('15')).toMatchObject({ paid_cents: 777, notes: 'newer' })
  })

  it('protects newer notes on a row without a price too', async () => {
    db.upsertItems([item('16')])
    await post('/api/purchase', { assetid: '16', paid_cents: 100, notes: 'old' })
    await post('/api/purchase', { assetid: '16', paid_cents: null })
    const row = db.listLedger().find((r) => r.assetid === '16')!
    expect((await post('/api/purchase', { assetid: '16', paid_cents: 5, notes: 'old', seen: null })).status).toBe(409)
    expect((await post('/api/purchase', { assetid: '16', paid_cents: 5, notes: 'old', seen: row.updated_at })).status).toBe(200)
  })

  it('clearing keeps a row that still has a sale or notes', async () => {
    db.upsertItems([item('12'), item('13')])
    await post('/api/purchase', { assetid: '12', paid_cents: 100 })
    await post('/api/purchase', { assetid: '13', paid_cents: 100, notes: 'keep' })
    db.db.prepare("UPDATE ledger SET sold_cents = 200 WHERE assetid = '12'").run()
    for (const assetid of ['12', '13']) await post('/api/purchase', { assetid, paid_cents: null })
    expect(db.listPurchases()).toEqual([])
    expect(db.listLedger()).toMatchObject([
      { assetid: '12', bought_cents: null, sold_cents: 200 },
      { assetid: '13', bought_cents: null, notes: 'keep' },
    ])
  })
})

describe('list, status and totals', () => {
  const row = (over: Partial<LedgerRow>): LedgerRow =>
    ({ kind: 'item', assetid: null, bought_cents: null, sold_cents: null, sold_state: null, used: 0, ...over }) as LedgerRow

  it('leaves probable sales and unknown buys out', () => {
    const t = totalsOf([
      row({ bought_cents: 100, sold_cents: 150, sold_state: 'done' }),
      row({ sold_cents: 40, sold_state: 'open' }),
      row({ sold_cents: 999, sold_state: 'probable' }),
      row({ bought_cents: 30, kind: 'consumable' }),
      row({ bought_cents: 20, used: 1 }),
    ])
    expect(t).toEqual({
      spent_cents: 150,
      received_cents: 190,
      net_cents: 40,
      profit_cents: 50,
      unpriced_received_cents: 40,
      consumables_cents: 30,
      used_cents: 20,
    })
  })

  it('derives the status', () => {
    const owned = new Set(['1'])
    expect(
      [
        row({ sold_cents: 0, assetid: '1' }),
        row({ used: 1, kind: 'consumable' }),
        row({ kind: 'consumable' }),
        row({ assetid: '1' }),
        row({ assetid: '2' }),
      ].map((r) => statusOf(r, owned)),
    ).toEqual(['sold', 'used', 'consumable', 'owned', 'check'])
  })

  it('answers rows, totals, deposits and the rate', async () => {
    await add({ bought_cents: 100, sold_cents: 250, sold_at: '2026-03-05', sold_on: 'Market' })
    await deposit('2026-03-01', 900, 1000)
    expect(await (await fetch(`${base}/api/ledger`)).json()).toMatchObject({
      rows: [{ name: 'Invented Knife', status: 'sold', sold_state: 'done', origin: 'manual' }],
      totals: { profit_cents: 150 },
      deposits: [{ deposited_at: '2026-03-01' }],
      eur_usd: 2,
    })
  })
})

describe('writes are validated', () => {
  it.each([
    [{ id: 0 }],
    [{ id: 'x' }],
    [{ kind: 'gift' }],
    [{ name: '  ' }],
    [{ name: 'n'.repeat(201) }],
    [{ qty: 0 }],
    [{ qty: 1.5 }],
    [{ float_value: 2 }],
    [{ float_value: '0.1' }],
    [{ used: 1 }],
    [{ bought_cents: -1 }],
    [{ bought_usd_cents: 10_000_001 }],
    [{ sold_cents: 1.5 }],
    [{ bought_at: '2026-02-30' }],
    [{ sold_at: '2999-01-01', sold_cents: 1 }],
    [{ sold_at: '2026-01-01' }],
    [{ sold_on: 'Market' }],
    [{ sold_cents: 1, used: true }],
    [{ source: 'n'.repeat(101) }],
    [{ notes: 5 }],
  ])('refuses %j without writing', async (over) => {
    expect((await post('/api/ledger', { ...buy, ...over })).status).toBe(400)
    expect(db.listLedger()).toEqual([])
  })

  it('refuses bad deposits and ids without writing', async () => {
    for (const body of [{ eur_cents: 0 }, { usd_cents: 1.5 }, { deposited_at: '2999-01-01' }, { deposited_at: undefined }, { id: -1 }]) {
      expect((await post('/api/deposits', { deposited_at: '2026-01-01', eur_cents: 1, usd_cents: 1, ...body })).status).toBe(400)
    }
    expect(db.listDeposits()).toEqual([])
    expect((await deposit('2026-01-01', 1, 1, 99)).status).toBe(404)
    expect((await post('/api/deposits/delete', { id: 'x' })).status).toBe(400)
    expect((await post('/api/deposits/delete', { id: 99 })).status).toBe(404)
    expect((await post('/api/ledger/delete', { id: 'x' })).status).toBe(400)
    expect((await post('/api/ledger/delete', { id: 99 })).status).toBe(404)
    expect((await edit(99, {})).status).toBe(404)
  })

  it('keeps an inventory row at quantity 1', async () => {
    db.upsertItems([item('21')])
    await post('/api/purchase', { assetid: '21', paid_cents: 100 })
    const [{ id }] = db.listLedger()
    expect((await edit(id, { qty: 2 })).status).toBe(400)
    expect(db.getLedger(id)).toMatchObject({ qty: 1, bought_cents: 100, assetid: '21' })
  })

  it('refuses a save over a row that changed since the page loaded it', async () => {
    const id = await add({ bought_cents: 100 })
    const loaded = db.getLedger(id)!.updated_at
    db.db.prepare("UPDATE ledger SET sold_cents = 500, sold_state = 'done', sold_ref = 'T1' WHERE id = ?").run(id)
    const save = (updated_at?: string) => post('/api/ledger', { ...buy, id, bought_cents: 100, updated_at })
    const stale = await save(loaded)
    expect([stale.status, await stale.json()]).toEqual([409, { error: 'this row changed meanwhile: close it and open it again' }])
    expect((await save()).status).toBe(400)
    expect(db.getLedger(id)).toMatchObject({ sold_cents: 500, sold_ref: 'T1' })
    expect((await save(db.getLedger(id)!.updated_at)).status).toBe(200)
  })

  it('changes updated_at on every write, within one millisecond too', async () => {
    const id = await add({ bought_usd_cents: 2, bought_cents: 2 })
    const at = () => db.getLedger(id)!.updated_at
    db.db.prepare("UPDATE ledger SET updated_at = '2999-01-01T00:00:00.999Z' WHERE id = ?").run(id)
    db.setImportKey(id, 'k')
    expect(at()).toBe('2999-01-01T00:00:01.000Z')
    db.setBoughtEur(id, 1, 'manual')
    expect(at() > '2000').toBe(true)
  })

  it('deletes a row, but not one with a CSFloat sale', async () => {
    const plain = await add()
    const fromMarket = await add({ sold_cents: 100 })
    db.db.prepare("UPDATE ledger SET sold_ref = 'T1', sold_usd_cents = 120, sold_state = 'open' WHERE id = ?").run(fromMarket)
    expect((await post('/api/ledger/delete', { id: fromMarket })).status).toBe(409)
    expect((await post('/api/ledger/delete', { id: plain })).status).toBe(200)
    expect(db.listLedger().map((r) => r.id)).toEqual([fromMarket])
    // Editing it keeps what the market said while the euros stay.
    await edit(fromMarket, { sold_cents: 100, notes: 'x' })
    expect(db.getLedger(fromMarket)).toMatchObject({ sold_ref: 'T1', sold_usd_cents: 120, sold_state: 'open' })
    await edit(fromMarket, { sold_cents: 90 })
    expect(db.getLedger(fromMarket)).toMatchObject({ sold_usd_cents: null, sold_state: 'open' })
  })
})

describe('regressions', () => {
  it('rates a buy whose date was cleared by the day it was entered', async () => {
    const today = new Date().toISOString().slice(0, 10)
    fx.history = { '2026-01-10': 1.25, [today]: 1.6 }
    const id = await add({ bought_usd_cents: 1000, bought_at: '2026-01-10' })
    await edit(id, { bought_usd_cents: 1000, bought_at: null })
    expect(euros(id)).toEqual([625, 'ecb'])
  })

  it('keeps the date, source and notes of a row without a price', async () => {
    db.upsertItems([item('31')])
    await post('/api/purchase', { assetid: '31', paid_cents: 100 })
    const [{ id }] = db.listLedger()
    await edit(id, { bought_at: '2026-01-10', source: 'Trade', notes: 'keep' })
    const grid = async () => ((await (await fetch(`${base}/api/grid`)).json()) as { items: object[] }).items[0]
    expect(await grid()).toMatchObject({ purchase: null, purchase_notes: 'keep' })
    fx.history = { '2026-01-10': 1.25 }
    await post('/api/purchase', { assetid: '31', paid_usd_cents: 1000 })
    expect(db.getLedger(id)).toMatchObject({ bought_cents: 800, bought_at: '2026-01-10', source: 'Trade', notes: 'keep' })
    // Once it has a price, a blank clears as before.
    await post('/api/purchase', { assetid: '31', paid_cents: 800 })
    expect(db.getLedger(id)).toMatchObject({ bought_at: null, source: null, notes: null })
  })

  it('takes imported euros as typed when the import changes the date of a dollar buy', async () => {
    db.upsertItems([item('32')])
    fx.history = { '2026-01-10': 1.25 }
    await post('/api/purchase', { assetid: '32', paid_usd_cents: 1000, paid_at: '2026-01-10' })
    const csv = 'assetid,price,date\n32,8.00,2026-02-10'
    const preview = (await (await post('/api/purchases/import', { csv })).json()) as { check: string }
    await post('/api/purchases/import', { csv, commit: true, expect: preview.check })
    expect(db.getPurchase('32')).toMatchObject({ paid_cents: 800, paid_usd_cents: 1000, rate_source: 'manual', paid_at: '2026-02-10' })
  })

  it('looks up the date of a buy saved while a deposit change was waiting on rates', async () => {
    fx.history = { '2026-03-05': 1.25, '2026-03-06': 1.6 }
    await add({ bought_usd_cents: 1000, bought_at: '2026-03-05' })
    let late = 0
    fx.during = () => {
      late = db.insertLedger({ ...db.listLedger()[0], bought_at: '2026-03-06', bought_cents: 1, bought_rate_source: 'estimate' })
    }
    await deposit('2026-04-01', 900, 1000)
    expect(euros(late)).toEqual([625, 'ecb'])
  })

  it('keeps an earlier estimate while there is still no real rate', async () => {
    const id = await add({ bought_usd_cents: 1000, bought_at: '2026-02-11' })
    fx.today = 4
    await edit(id, { bought_usd_cents: 1000, bought_at: '2026-02-11', notes: 'x' })
    expect(euros(id)).toEqual([500, 'estimate'])
  })
})

describe('import route', () => {
  const csv = 'name,type,qty,price,total,currency,sold\nInvented Knife,item,1,10.00,,USD,\nInvented Pass,consumable,2,,5.00,EUR,\nGone Skin,item,1,1.00,,,'
  const send = (body: Record<string, unknown>) => post('/api/purchases/import', body)
  type Preview = { check: string; choices: Array<{ line: number }>; totals: unknown; committed: number; saved: unknown[] }

  it('previews dollars in euros, writes the choices in one go and adds nothing twice', async () => {
    fx.history = { [new Date().toISOString().slice(0, 10)]: 1.25 }
    db.upsertItems([item('41')])
    const preview = (await (await send({ csv })).json()) as Preview
    expect(preview.totals).toEqual({ rows: 3, spent_cents: 1400, received_cents: 0 })
    expect(preview.choices.map((c) => c.line)).toEqual([4])

    for (const [body, status] of [
      [{ choices: { 4: { assetid: '41' } }, expect: preview.check }, 400],
      [{ choices: { 9: 'used' }, expect: preview.check }, 400],
      [{ choices: ['used'], expect: preview.check }, 400],
      [{ choices: { 4: 'used' }, expect: 'stale' }, 409],
    ] as const) {
      expect((await send({ csv, commit: true, ...body })).status).toBe(status)
    }
    expect(db.listLedger()).toEqual([])

    const done = (await (await send({ csv, commit: true, expect: preview.check, choices: { 4: 'used' } })).json()) as Preview
    expect(done.committed).toBe(3)
    expect(done.saved).toContainEqual({ name: 'Gone Skin', updated: false })
    expect(db.listLedger()).toMatchObject([
      { kind: 'consumable', qty: 2, bought_cents: 500, assetid: null },
      { assetid: '41', bought_cents: 800, bought_usd_cents: 1000, bought_rate_source: 'ecb', origin: 'import' },
      { name: 'Gone Skin', used: 1, bought_cents: 100, sold_state: null },
    ])

    // Another day's rate leaves the stored euros of the same dollars alone.
    fx.history = {}
    fx.today = 4
    const again = (await (await send({ csv })).json()) as Preview
    expect(again.choices).toEqual([])
    expect(((await (await send({ csv, commit: true, expect: again.check })).json()) as Preview).committed).toBe(0)
    expect(db.listLedger()).toHaveLength(3)
  })
})

describe('linking a row to the inventory', () => {
  type Listed = { rows: Array<{ id: number; link_options?: Array<{ assetid: string }> }> }
  const options = async (id: number) =>
    ((await (await fetch(`${base}/api/ledger`)).json()) as Listed).rows.find((r) => r.id === id)!.link_options?.map((o) => o.assetid)
  const worn = (assetid: string, wear: string) => ({ ...item(assetid), market_hash_name: `Invented Knife (${wear})` })

  it('offers free items of the name in any wear, links, refuses a taken one and unlinks', async () => {
    db.upsertItems([worn('61', 'Field-Tested'), worn('62', 'Minimal Wear'), { ...item('63'), market_hash_name: 'Other Knife' }])
    const id = await add()
    const other = await add()
    expect(await options(id)).toEqual(['61', '62'])
    const save = edit

    expect((await save(id, { assetid: '999' })).status).toBe(400)
    expect((await save(id, { assetid: '61', used: true })).status).toBe(400)
    expect((await save(id, { assetid: '61', qty: 2 })).status).toBe(400)
    expect((await post('/api/ledger', { ...buy, assetid: '61' })).status).toBe(400)
    expect((await save(id, { assetid: '61' })).status).toBe(200)
    expect(db.getLedger(id)).toMatchObject({ assetid: '61', name: 'Invented Knife (Field-Tested)', float_value: 0.5 })

    const taken = await save(other, { assetid: '61' })
    expect([taken.status, await taken.json()]).toEqual([409, { error: 'another row on your list already has that item' }])
    expect(await options(other)).toEqual(['62'])
    expect(await options(id)).toEqual(['61', '62'])

    // Saved without an assetid: the link stays.
    await save(id, { notes: 'x' })
    expect(db.getLedger(id)!.assetid).toBe('61')
    await save(id, { assetid: null })
    expect(db.getLedger(id)!.assetid).toBeNull()
  })

  it('offers nothing for a sold, used, consumable or quantity row', async () => {
    db.upsertItems([item('64')])
    for (const over of [{ sold_cents: 1 }, { used: true }, { kind: 'consumable' }, { qty: 2 }]) {
      expect(await options(await add(over))).toBeUndefined()
    }
  })
})

describe('import rates', () => {
  it('sees a deposit added while it was waiting on the rates', async () => {
    const today = new Date().toISOString().slice(0, 10)
    fx.history = { [today]: 1.25 }
    fx.during = () => db.saveDeposit({ deposited_at: '2026-01-01', eur_cents: 900, usd_cents: 1000 })
    const res = await post('/api/purchases/import', { csv: 'name,price,currency,sold\nInvented Knife,10.00,USD,1' })
    expect(((await res.json()) as { totals: unknown }).totals).toMatchObject({ spent_cents: 900 })
  })
})

describe('import keys', () => {
  it('moves a key to the row you said is the same, and swaps two without tripping over UNIQUE', async () => {
    const csv = (sold: string) => `name,price,sold\nGone Skin,1.00,${sold}`
    const send = async (body: Record<string, unknown>) =>
      (await (await post('/api/purchases/import', body)).json()) as { check: string; choices: Array<{ line: number }>; committed: number }
    const commit = async (file: string, choices: Record<number, unknown>) =>
      send({ csv: file, commit: true, choices, expect: (await send({ csv: file })).check })
    await commit(csv(''), { 2: 'check' })
    const id = db.listLedger()[0].id
    await commit(csv('3.00'), { 2: { row: id } })
    expect(db.listLedger()).toMatchObject([{ id, sold_cents: 300, import_key: expect.stringContaining('300') }])
    expect((await send({ csv: csv('3.00') })).choices).toEqual([])

    const other = db.insertLedger({ ...db.listLedger()[0], assetid: null, import_key: 'b' })
    db.setImportKey(id, 'a')
    const { saveImport } = await import('../src/server/ledger')
    saveImport([], [{ id, import_key: 'b' }, { id: other, import_key: 'a' }])
    expect([db.getLedger(id)!.import_key, db.getLedger(other)!.import_key]).toEqual(['b', 'a'])
  })
})

describe('an add form sent twice', () => {
  const buy = { kind: 'item', name: 'Invented Knife', qty: 1, bought_cents: 100 }

  it('adds one row, keeps what happened to it since, and adds another when the form changed', async () => {
    const first = await (await post('/api/ledger', { ...buy, form: 'a' })).json()
    expect((await edit(first.id, { bought_cents: 100, sold_cents: 5000, sold_at: '2026-03-09', sold_on: 'Shop', notes: 'sold it' })).status).toBe(200)
    expect(await (await post('/api/ledger', { ...buy, form: 'a' })).json()).toEqual(first)
    expect(db.listLedger()).toMatchObject([{ sold_cents: 5000, notes: 'sold it' }])
    await post('/api/ledger', { ...buy, bought_cents: 150, form: 'a' })
    await post('/api/ledger', { ...buy, form: 'b' })
    await post('/api/ledger', buy)
    await post('/api/ledger', buy)
    expect(db.listLedger()).toHaveLength(5)
  })

  it('adds one row when the retry overtakes a first request that waits for the rate', async () => {
    fx.history = { '2026-03-05': 1.25 }
    const usd = { ...buy, bought_cents: undefined, bought_usd_cents: 1000, bought_at: '2026-03-05', form: 'slow' }
    let retry: Promise<Response> | undefined
    fx.during = () => {
      retry = post('/api/ledger', usd)
    }
    await post('/api/ledger', usd)
    expect((await retry!).status).toBe(200)
    expect(db.listLedger()).toHaveLength(1)
  })

  it('adds one deposit, and a new one after that one was deleted', async () => {
    const sent = () => post('/api/deposits', { deposited_at: '2026-03-01', eur_cents: 900, usd_cents: 1000, form: 'd' })
    await sent()
    await sent()
    expect(db.listDeposits()).toHaveLength(1)
    await post('/api/deposits/delete', { id: db.listDeposits()[0].id })
    await sent()
    expect(db.listDeposits()).toHaveLength(1)
  })
})
