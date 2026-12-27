// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { rmSync } from 'node:fs'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CsfloatListingRow, ItemRow } from '../src/server/db'

// Selling on CSFloat against a throwaway database, with CSFloat stubbed by URL.
const dir = vi.hoisted(() => {
  const d = `${process.env.TMPDIR?.replace(/\/$/, '') ?? '/tmp'}/skinhq-csf-${process.pid}-${Math.random().toString(36).slice(2)}`
  process.env.DATA_DIR = d
  process.env.CSFLOAT_API_KEY = 'test-key'
  process.env.SKINHQ_RELIST_GAP_MS = '0'
  return d
})
const steamMock = vi.hoisted(() => ({
  lastFullInventoryRead: vi.fn((): string | null => null),
  sellItem: vi.fn(),
  cancelListing: vi.fn(),
  refreshInventoryContexts: vi.fn(async () => ({ total: 0 })),
  getMyListings: vi.fn(async () => ({ total: 0, listings: [] })),
  activeSellability: vi.fn(async () => new Map()),
  marketOrderSpread: vi.fn(),
  priceOverview: vi.fn(),
}))
const webMock = vi.hoisted(() => ({ steamId: vi.fn((): string | null => '765') }))
vi.mock('../src/server/steam', () => steamMock)
vi.mock('../src/server/steamWeb', () => webMock)

const db = await import('../src/server/db')
const cs = await import('../src/server/csfloatSelling')
const selling = await import('../src/server/selling')

afterAll(() => rmSync(dir, { recursive: true, force: true }))

// ── CSFloat stub ───────────────────────────────────────────────────────────
type Route = 'ecb' | 'me' | 'stall' | 'trades' | 'create' | 'delete'
type Answer = Response | Error | (() => Response | Promise<Response>)
let routes: Record<Route, Answer[]>
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
function routeOf(url: string | URL, init?: RequestInit): Route {
  const { host, pathname } = new URL(String(url))
  if (host === 'www.ecb.europa.eu' || host === 'data-api.ecb.europa.eu') return 'ecb'
  if (host !== 'csfloat.com') throw new Error(`unexpected fetch ${String(url)}`)
  if (pathname === '/api/v1/me') return 'me'
  if (pathname === '/api/v1/me/trades') return 'trades'
  if (pathname === '/api/v1/users/765/stall') return 'stall'
  if (pathname === '/api/v1/listings' && init?.method === 'POST') return 'create'
  if (pathname.startsWith('/api/v1/listings/') && init?.method === 'DELETE') return 'delete'
  throw new Error(`unexpected fetch ${String(url)}`)
}
const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit): Promise<Response> => {
  const queue = routes[routeOf(url, init)]
  const next = queue.length > 1 ? queue.shift()! : queue[0]
  if (!next) throw new Error(`no answer for ${String(url)}`)
  if (next instanceof Error) throw next
  return typeof next === 'function' ? next() : next.clone()
})
vi.stubGlobal('fetch', fetchMock)
const calls = (route: Route) => fetchMock.mock.calls.filter(([u, i]) => routeOf(u, i) === route)

// ── fixtures ───────────────────────────────────────────────────────────────
const AK = 'AK-47 | Redline (Field-Tested)'
const LID = '900000000000000001'
const item = (assetid: string, over: Partial<ItemRow> = {}): ItemRow => ({
  assetid, appid: 730, contextid: '2', market_hash_name: AK, name: AK, type: null, icon_url: null, tradable: 1, marketable: 1,
  raw: '{}', own_float: null, own_seed: null, own_stickers: null, updated_at: '2026-12-01T00:00:00Z', ...over,
})
const stallRow = (asset: string, id: unknown = LID, price = 1234) => ({ id, price, item: { asset_id: asset, market_hash_name: AK } })
const trade = (asset: string, state = 'queued') => ({
  id: 'T1', state, created_at: '2026-12-08T10:00:00Z', trade_url: 'https://steamcommunity.com/tradeoffer/new/?partner=123&token=abc_D-1',
  contract: { id: LID, price: 1500, item: { asset_id: asset, market_hash_name: AK } },
})
const row = (asset: string, over: Partial<CsfloatListingRow> = {}) =>
  db.upsertCsfloatListing({ assetid: asset, listing_id: LID, market_hash_name: AK, price_usd_cents: 1234, state: 'listed', seen_in_inventory: 1, ...over })
/** Makes a row look `ms` old, so a pass that starts now may touch it. */
const age = (asset: string, ms: number) => {
  const at = new Date(Date.now() - ms).toISOString()
  db.db.prepare('UPDATE csfloat_listings SET created_at = ?, updated_at = ? WHERE assetid = ?').run(at, at, asset)
}
const get = (asset: string) => db.getCsfloatListing(asset)
const setStall = (...rows: unknown[]) => (routes.stall = [json({ data: rows })])
const setTrades = (...rows: unknown[]) => (routes.trades = [json({ trades: rows, count: rows.length })])

beforeEach(() => {
  // A pass skips assets delisted in its own millisecond, so never share one with the previous test.
  const last = Date.now()
  while (Date.now() === last);
  db.db.exec('DELETE FROM csfloat_listings; DELETE FROM items; DELETE FROM my_listings; DELETE FROM pending_listings;')
  fetchMock.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  steamMock.lastFullInventoryRead.mockReturnValue(null)
  webMock.steamId.mockReturnValue('765')
  routes = {
    ecb: [new Response("<Cube time='2026-12-07'><Cube currency='USD' rate='1.08'/></Cube>")],
    me: [json({ user: { steam_id: '765' } })],
    stall: [json({ data: [] })],
    trades: [json({ trades: [], count: 0 })],
    create: [json({ id: LID, price: 1234 })],
    delete: [json({ message: 'ok' })],
  }
})

// /me is asked once per process; this has to run first.
describe('whose stall', () => {
  it('stops the pass without /me: no stall read, rows kept', async () => {
    row('1')
    age('1', 60_000)
    routes.me = [json({}, 500)]
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, error: expect.stringMatching(/profile/) })
    expect(calls('stall')).toHaveLength(0)
    expect(get('1')).toBeDefined()
  })

  it('refuses a profile without a Steam id', async () => {
    routes.me = [json({ user: {} })]
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, fatal: true, error: 'CSFloat profile has no Steam id' })
  })

  it('stops, and refuses to list, when the key belongs to another Steam account', async () => {
    webMock.steamId.mockReturnValue('999')
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, fatal: true, error: 'the CSFloat key belongs to another Steam account' })
    expect(calls('stall')).toHaveLength(0)
    db.upsertItems([item('1')])
    expect(await cs.listOnCsfloat('1', 1000)).toEqual({ status: 409, body: { error: 'the CSFloat key belongs to another Steam account' } })
    webMock.steamId.mockReturnValue('765')
    expect((await cs.refreshCsfloat()).ok).toBe(true)
    expect(calls('me')).toHaveLength(1) // cached
  })
})

describe('refreshCsfloat', () => {
  it('reads the stall before the trades, and imports website listings as external', async () => {
    db.upsertItems([item('1')])
    setStall(stallRow('1'), stallRow('2', Number(LID)))
    expect(await cs.refreshCsfloat()).toEqual({ ok: true, notes: [] })
    const order = fetchMock.mock.calls.map(([u, i]) => routeOf(u, i)).filter((r) => r === 'stall' || r === 'trades')
    expect(order).toEqual(['stall', 'trades'])
    expect(String(calls('stall')[0][0])).toBe('https://csfloat.com/api/v1/users/765/stall?limit=500') // no type=buy_now
    expect(get('1')).toMatchObject({ state: 'listed', listing_id: LID, external: 1, seen_in_inventory: 1, price_usd_cents: 1234 })
    // A JSON-number id may be rounded already: not stored.
    expect(get('2')).toMatchObject({ state: 'listed', listing_id: null, external: 1, seen_in_inventory: 0 })
  })

  it('a sale between the two reads keeps the item blocked (stall first, then trades)', async () => {
    row('1')
    age('1', 60_000)
    setStall()
    setTrades(trade('1'))
    await cs.refreshCsfloat()
    expect(get('1')).toMatchObject({ state: 'sold', trade_state: 'queued', sold_at: '2026-12-08T10:00:00Z', price_usd_cents: 1500, external: 0 })
    expect(selling.csfloatBlock('1')).toBe('sold on CSFloat: deliver it first')
  })

  it('treats unknown trade states as open and finished ones as gone', async () => {
    setTrades(trade('1', 'in_escrow'), trade('2', 'verified'), trade('3', 'pending'))
    await cs.refreshCsfloat()
    expect(get('1')?.state).toBe('sold')
    expect(get('2')).toBeUndefined()
    expect(get('3')?.state).toBe('sold')
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/unknown trade state "in_escrow"/))
  })

  it('drops a listed or sold row only after two reads in a row miss it', async () => {
    row('1')
    row('2', { state: 'sold' })
    age('1', 60_000)
    age('2', 60_000)
    await cs.refreshCsfloat()
    expect(get('1')?.misses).toBe(1)
    expect(get('2')?.misses).toBe(1)
    age('1', 60_000)
    age('2', 60_000)
    await cs.refreshCsfloat()
    expect(get('1')).toBeUndefined()
    expect(get('2')).toBeUndefined()
  })

  it('deletes nothing when a page comes back full (it may be cut off)', async () => {
    row('1', { misses: 1 })
    age('1', 60_000)
    setStall(...Array.from({ length: 500 }, (_, n) => stallRow(String(1000 + n))))
    await cs.refreshCsfloat()
    expect(get('1')).toMatchObject({ misses: 1 })
    db.db.exec("DELETE FROM csfloat_listings WHERE assetid != '1'")
    setStall()
    setTrades(...Array.from({ length: 50 }, (_, n) => trade(String(5000 + n), 'verified')))
    age('1', 60_000)
    await cs.refreshCsfloat()
    expect(get('1')).toMatchObject({ misses: 1 })
  })

  it.each([
    ['a listing', () => setStall({ id: LID, price: 1, item: { market_hash_name: AK } })],
    ['a sale', () => setTrades({ id: 'T9', state: 'queued', contract: { item: {} } })],
  ])('refuses the whole answer when %s has no asset id: nothing dropped or freed', async (_what, arrange) => {
    row('1', { misses: 1 })
    row('2', { state: 'sold', misses: 1 })
    age('1', 60_000)
    age('2', 60_000)
    arrange()
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, error: expect.stringMatching(/without an asset id/) })
    expect([get('1')?.misses, get('2')?.state]).toEqual([1, 'sold'])
  })

  it('reads the trades page by page, and drops a sale whose own trade ended even when the pages are cut', async () => {
    row('1', { state: 'sold', trade_id: 'T7' })
    row('2', { misses: 1 })
    age('1', 60_000)
    age('2', 60_000)
    let page = 0
    const finished = (n: number) => ({ ...trade(String(5000 + n), 'verified'), id: `P${page}-${n}` })
    routes.trades = [() => json({ trades: page++ === 2 ? [...Array.from({ length: 49 }, (_, n) => finished(n)), { ...trade('1', 'verified'), id: 'T7' }] : Array.from({ length: 50 }, (_, n) => finished(n)) })]
    await cs.refreshCsfloat()
    expect(calls('trades').map(([u]) => new URL(String(u)).searchParams.get('page'))).toEqual(['0', '1', '2', '3', '4'])
    expect(get('1')).toBeUndefined()
    expect(get('2')).toMatchObject({ misses: 1 }) // cut: a miss proves nothing
  })

  it('stops paging when CSFloat ignores the page (the next page repeats), and treats the pages as cut', async () => {
    row('2', { misses: 1 })
    age('2', 60_000)
    setTrades(...Array.from({ length: 50 }, (_, n) => ({ ...trade(String(5000 + n), 'verified'), id: `X${n}` })))
    await cs.refreshCsfloat()
    expect(calls('trades')).toHaveLength(2)
    expect(get('2')).toMatchObject({ misses: 1 })
  })

  it.each([
    ['a new open trade', () => setTrades({ ...trade('1', 'cancelled'), id: 'T7' }, { ...trade('1', 'queued'), id: 'T8' }), 'sold'],
    ['a stall listing', () => {
      setTrades({ ...trade('1', 'cancelled'), id: 'T7' })
      setStall(stallRow('1'))
    }, 'listed'],
  ])('keeps a sold row whose trade ended when the asset has %s', async (_what, arrange, state) => {
    row('1', { state: 'sold', trade_id: 'T7' })
    age('1', 60_000)
    arrange()
    await cs.refreshCsfloat()
    expect(get('1')?.state).toBe(state)
  })

  it('does not import back a listing delisted while the pass ran', async () => {
    row('1')
    age('1', 60_000)
    routes.stall = [
      async () => {
        expect((await cs.delistOnCsfloat('1')).status).toBe(200)
        return json({ data: [stallRow('1')] })
      },
    ]
    await cs.refreshCsfloat()
    expect(get('1')).toBeUndefined()
  })

  it('keeps every row when a read fails', async () => {
    row('1', { misses: 1 })
    age('1', 60_000)
    routes.trades = [json({}, 500)]
    expect((await cs.refreshCsfloat()).ok).toBe(false)
    routes.trades = [json({ nope: true })]
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, error: 'CSFloat answered in an unexpected format' })
    expect(get('1')).toMatchObject({ misses: 1 })
  })

  it('leaves alone a row written during the pass (a list that landed between the stall read and the reconcile)', async () => {
    db.upsertItems([item('1')])
    routes.stall = [
      () => {
        row('1') // the list route's write, after the stall snapshot was taken
        return json({ data: [] })
      },
    ]
    await cs.refreshCsfloat()
    expect(get('1')).toMatchObject({ state: 'listed', misses: 0 })
  })

  it('leaves alone a row whose asset a sell or list holds', async () => {
    row('1', { misses: 1 })
    age('1', 60_000)
    selling.holdAsset('1')
    try {
      await cs.refreshCsfloat()
    } finally {
      selling.releaseAsset('1')
    }
    expect(get('1')).toMatchObject({ misses: 1 })
  })

  it('resolves a creating row from the stall', async () => {
    row('1', { state: 'creating', listing_id: null })
    age('1', 1000)
    setStall(stallRow('1'))
    await cs.refreshCsfloat()
    expect(get('1')).toMatchObject({ state: 'listed', listing_id: LID, external: 0 })
  })

  it('drops a creating row only after two successful misses, the later one 5 min after the create', async () => {
    row('1', { state: 'creating', listing_id: null })
    const created = Date.now() - 60_000
    const at = (iso: number) => db.db.prepare('UPDATE csfloat_listings SET created_at = ?, updated_at = ?').run(new Date(created).toISOString(), new Date(iso).toISOString())
    at(created)
    await cs.refreshCsfloat() // miss 1
    routes.stall = [json({}, 503)]
    await cs.refreshCsfloat() // a failed read never counts
    setStall()
    at(created)
    await cs.refreshCsfloat() // miss 2, but only a minute old
    expect(get('1')).toMatchObject({ state: 'creating', misses: 2 })
    db.db.prepare('UPDATE csfloat_listings SET created_at = ?, updated_at = ?').run(new Date(Date.now() - 6 * 60_000).toISOString(), new Date(created).toISOString())
    await cs.refreshCsfloat()
    expect(get('1')).toBeUndefined()
  })
})

describe('cross-venue conflicts', () => {
  const steamListing = (asset: string, hash = AK) =>
    db.replaceMyListings([{ listingid: 'S1', assetid: asset, market_hash_name: hash, price_cents: 100, updated_at: '' }])

  it('delists on CSFloat an item that got listed on Steam', async () => {
    db.upsertItems([item('1')])
    setStall(stallRow('1'))
    steamListing('1')
    expect(await cs.refreshCsfloat()).toEqual({ ok: true, notes: [`delisted ${AK}, it is listed on Steam`] })
    expect(String(calls('delete')[0][0])).toBe(`https://csfloat.com/api/v1/listings/${LID}`)
    expect(get('1')).toBeUndefined()
  })

  it('counts a Steam sell awaiting approval as listed on Steam, and matches on the asset id only', async () => {
    db.upsertItems([item('1'), item('2')])
    setStall(stallRow('1'), stallRow('2', '900000000000000002'))
    steamListing('3') // same hash, another copy
    db.upsertPendingListing({ assetid: '2', market_hash_name: AK, price_cents: 100 })
    await cs.refreshCsfloat()
    expect(calls('delete').map(([u]) => String(u))).toEqual(['https://csfloat.com/api/v1/listings/900000000000000002'])
    expect(get('1')?.state).toBe('listed')
  })

  it('keeps a row whose auto-delist failed, as a red to-do line', async () => {
    db.upsertItems([item('1')])
    setStall(stallRow('1'))
    steamListing('1')
    routes.delete = [json({ message: 'listing not found' }, 404)]
    await cs.refreshCsfloat()
    expect(get('1')?.conflict).toBe('listed on Steam and CSFloat: delist one (CSFloat delist failed: listing not found)')
    expect(cs.csfloatGrid(db.listCsfloatListings())?.todo).toEqual([
      expect.objectContaining({ assetid: '1', conflict: expect.stringMatching(/^listed on Steam and CSFloat/) }),
    ])
  })

  it('never touches a sold row; it warns instead', async () => {
    setTrades(trade('1'))
    steamListing('1')
    await cs.refreshCsfloat()
    expect(calls('delete')).toHaveLength(0)
    expect(get('1')).toMatchObject({ state: 'sold', conflict: 'sold on CSFloat and listed on Steam: cancel the Steam listing' })
  })

  it('never delists for "left the inventory" on an empty items table', async () => {
    steamMock.lastFullInventoryRead.mockReturnValue(new Date(Date.now() + 1000).toISOString())
    setStall(stallRow('1'), stallRow('2', '900000000000000002'))
    await cs.refreshCsfloat()
    await cs.refreshCsfloat()
    expect(calls('delete')).toHaveLength(0)
    expect(get('1')).toMatchObject({ external: 1, seen_in_inventory: 0, conflict: null })
  })

  it('never auto-delists a website listing that left the inventory; it warns instead', async () => {
    db.upsertItems([item('1')])
    setStall(stallRow('1'))
    await cs.refreshCsfloat() // imported, seen in the inventory
    db.db.exec('DELETE FROM items')
    steamMock.lastFullInventoryRead.mockReturnValue(new Date(Date.now() + 1000).toISOString())
    await cs.refreshCsfloat()
    expect(calls('delete')).toHaveLength(0)
    expect(get('1')?.conflict).toBe('listed on CSFloat but no longer in your inventory: delist it on CSFloat')
  })

  it('delists a SkinHQ listing whose item left the inventory, after a full read made later', async () => {
    row('1')
    age('1', 60_000)
    setStall(stallRow('1'))
    // A full read from before the row proves nothing.
    steamMock.lastFullInventoryRead.mockReturnValue(new Date(Date.now() - 120_000).toISOString())
    await cs.refreshCsfloat()
    expect(calls('delete')).toHaveLength(0)
    steamMock.lastFullInventoryRead.mockReturnValue(new Date().toISOString())
    expect((await cs.refreshCsfloat()).notes).toEqual([`delisted ${AK}, it is no longer in your inventory`])
    expect(get('1')).toBeUndefined()
  })

  it('says so when a delist of a gone item fails, or there is no listing id', async () => {
    row('1', { listing_id: null })
    age('1', 60_000)
    setStall(stallRow('1', 12345))
    steamMock.lastFullInventoryRead.mockReturnValue(new Date(Date.now() + 1000).toISOString())
    await cs.refreshCsfloat()
    expect(calls('delete')).toHaveLength(0)
    expect(get('1')?.conflict).toMatch(/^no longer in your inventory but listed on CSFloat.*no usable listing id/)
  })
})

describe('listOnCsfloat', () => {
  const settle = () => cs.refreshCsfloat()

  it.each([
    ['not in your inventory', () => {}],
    ['not tradable right now, so CSFloat cannot sell it', () => db.upsertItems([item('1', { contextid: '16' })])],
    ['not tradable right now, so CSFloat cannot sell it', () => db.upsertItems([item('1', { tradable: 0 })])],
    ['listed on Steam: cancel that listing first', () => {
      db.upsertItems([item('1')])
      db.replaceMyListings([{ listingid: 'S', assetid: '1', market_hash_name: AK, price_cents: 1, updated_at: '' }])
    }],
    ['a Steam sell of it is awaiting approval in Steam Mobile', () => {
      db.upsertItems([item('1')])
      db.upsertPendingListing({ assetid: '1', market_hash_name: AK, price_cents: 1 })
    }],
    ['already on CSFloat', () => {
      db.upsertItems([item('1')])
      row('1')
    }],
  ])('refuses (%s) without asking CSFloat', async (error, arrange) => {
    arrange()
    expect(await cs.listOnCsfloat('1', 1000)).toEqual({ status: 409, body: { error } })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses an asset another sell holds', async () => {
    db.upsertItems([item('1')])
    selling.holdAsset('1')
    expect((await cs.listOnCsfloat('1', 1000)).status).toBe(409)
    selling.releaseAsset('1')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lists as buy now and stores the listing', async () => {
    db.upsertItems([item('1')])
    setStall(stallRow('1'))
    expect(await cs.listOnCsfloat('1', 1234)).toEqual({ status: 200, body: { success: true, listing_id: LID, price_usd_cents: 1234 } })
    const [, init] = calls('create')[0]
    expect(JSON.parse(String(init?.body))).toEqual({ asset_id: '1', price: 1234, type: 'buy_now' })
    expect(init?.headers).toMatchObject({ Authorization: 'test-key', 'Content-Type': 'application/json' })
    await settle()
    expect(get('1')).toMatchObject({ state: 'listed', listing_id: LID, external: 0, seen_in_inventory: 1 })
  })

  it('does not store a numeric listing id', async () => {
    db.upsertItems([item('1')])
    routes.create = [json({ id: Number(LID) })]
    expect((await cs.listOnCsfloat('1', 1234)).body).toMatchObject({ listing_id: null })
    await settle()
  })

  it("drops the row on a refusal and passes CSFloat's message on", async () => {
    db.upsertItems([item('1')])
    routes.create = [json({ message: 'You must complete Stripe onboarding' }, 400)]
    expect(await cs.listOnCsfloat('1', 1234)).toEqual({ status: 400, body: { error: 'You must complete Stripe onboarding' } })
    expect(get('1')).toBeUndefined()
    routes.create = [json({ message: 'KYC required' }, 403)]
    expect(await cs.listOnCsfloat('1', 1234)).toEqual({ status: 401, body: { error: 'KYC required' } })
    expect(get('1')).toBeUndefined()
  })

  it('keeps a creating row when CSFloat does not answer, and refuses a second list', async () => {
    db.upsertItems([item('1')])
    routes.create = [new Error('timeout')]
    expect(await cs.listOnCsfloat('1', 1234)).toMatchObject({ status: 202, body: { uncertain: true } })
    await settle()
    expect(get('1')).toMatchObject({ state: 'creating' })
    expect(selling.csfloatBlock('1')).toMatch(/being listed on CSFloat/)
    expect((await cs.listOnCsfloat('1', 1234)).status).toBe(409)
    expect(calls('create')).toHaveLength(1)
  })

  it('sends one POST for two concurrent lists', async () => {
    db.upsertItems([item('1')])
    const [a, b] = await Promise.all([cs.listOnCsfloat('1', 1234), cs.listOnCsfloat('1', 1234)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(calls('create')).toHaveLength(1)
    await settle()
  })
})

describe('delistOnCsfloat', () => {
  it('refuses what it cannot delist, without asking CSFloat', async () => {
    expect(await cs.delistOnCsfloat('1')).toEqual({ status: 409, body: { error: 'not listed on CSFloat' } })
    row('1', { state: 'creating' })
    expect((await cs.delistOnCsfloat('1')).body).toEqual({ error: 'still being listed on CSFloat; try again in a minute' })
    row('1', { state: 'sold' })
    expect((await cs.delistOnCsfloat('1')).body).toEqual({ error: 'it sold on CSFloat: deliver it' })
    row('1', { listing_id: null })
    expect((await cs.delistOnCsfloat('1')).body).toEqual({ error: 'CSFloat gave no usable listing id: delist it on the CSFloat website' })
    row('1')
    selling.holdAsset('1')
    expect((await cs.delistOnCsfloat('1')).status).toBe(409)
    selling.releaseAsset('1')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('removes the row on a 2xx', async () => {
    row('1')
    expect(await cs.delistOnCsfloat('1')).toEqual({ status: 200, body: { success: true } })
    expect(String(calls('delete')[0][0])).toBe(`https://csfloat.com/api/v1/listings/${LID}`)
    expect(get('1')).toBeUndefined()
    await cs.refreshCsfloat()
  })

  it('keeps the row on a 404 and lets a stall + trades read decide', async () => {
    row('1')
    routes.delete = [json({ message: 'not found' }, 404)]
    expect(await cs.delistOnCsfloat('1')).toEqual({ status: 409, body: { error: 'CSFloat refused the delist (not found); SkinHQ keeps checking it' } })
    expect(get('1')).toBeDefined()
    expect(calls('trades')).toHaveLength(1)
  })

  it('says it sold when the 404 was a sale', async () => {
    row('1')
    age('1', 60_000)
    routes.delete = [json({}, 404)]
    setTrades(trade('1'))
    expect(await cs.delistOnCsfloat('1')).toEqual({ status: 409, body: { error: 'it sold on CSFloat: deliver it' } })
    expect(get('1')?.state).toBe('sold')
  })

  it('passes a rejected key or an outage on, keeping the row', async () => {
    row('1')
    routes.delete = [json({}, 401)]
    expect((await cs.delistOnCsfloat('1')).status).toBe(401)
    routes.delete = [new Error('timeout')]
    expect((await cs.delistOnCsfloat('1')).status).toBe(502)
    expect(get('1')).toBeDefined()
  })
})

describe('the Steam side', () => {
  it('sellAndTrack refuses a CSFloat item before touching the pending sell or Steam', async () => {
    db.upsertPendingListing({ assetid: '1', market_hash_name: AK, price_cents: 100 })
    row('1')
    expect(await selling.sellAndTrack('1', '2', 100)).toMatchObject({ success: false, message: 'listed on CSFloat: delist it there first' })
    row('1', { state: 'sold' })
    expect(await selling.sellAndTrack('1', '2', 100)).toMatchObject({ success: false, message: 'sold on CSFloat: deliver it first' })
    expect(steamMock.sellItem).not.toHaveBeenCalled()
    expect(db.listPendingListings().map((p) => p.assetid)).toEqual(['1'])
  })

  it('sellAndTrack refuses an asset a CSFloat list holds', async () => {
    selling.holdAsset('1')
    expect(await selling.sellAndTrack('1', '2', 100)).toMatchObject({ success: false, message: selling.BUSY_MESSAGE })
    selling.releaseAsset('1')
    expect(steamMock.sellItem).not.toHaveBeenCalled()
  })

  it('relist refuses a CSFloat item before cancelling the Steam listing', async () => {
    db.replaceMyListings([{ listingid: '55', assetid: '1', market_hash_name: AK, price_cents: 100, updated_at: '' }])
    row('1', { state: 'sold' })
    expect(await selling.relist('55', '1', 100)).toEqual({ step: 'cancel', success: false, message: 'sold on CSFloat: deliver it first; nothing changed' })
    selling.holdAsset('2')
    expect(await selling.relist('55', '2', 100)).toMatchObject({ step: 'cancel', success: false, message: selling.BUSY_MESSAGE })
    selling.releaseAsset('2')
    expect(steamMock.cancelListing).not.toHaveBeenCalled()
  })

  it('relist holds the asset for its whole span, so a CSFloat list in between is refused', async () => {
    db.upsertItems([item('1')])
    db.replaceMyListings([{ listingid: '55', assetid: '1', market_hash_name: AK, price_cents: 100, updated_at: '' }])
    let during: Awaited<ReturnType<typeof cs.listOnCsfloat>> | null = null
    steamMock.cancelListing.mockImplementation(async () => {
      db.replaceMyListings([])
      during = await cs.listOnCsfloat('1', 1000)
      return { success: true }
    })
    steamMock.sellItem.mockResolvedValue({ success: true, needs_mobile_confirmation: true, is_pending: true })
    expect((await selling.relist('55', '1', 100)).success).toBe(true)
    expect(during).toEqual({ status: 409, body: { error: selling.BUSY_MESSAGE } })
    expect(calls('create')).toHaveLength(0)
  })
})

describe('csfloatGrid', () => {
  it('lists sales and conflicts, with the trade link only when it has the expected shape', () => {
    db.upsertItems([item('1', { name: 'AK-47 | Redline' })])
    row('1', { state: 'sold', sold_at: 'S', trade_url: 'https://steamcommunity.com/tradeoffer/new/?partner=123&token=abc_D-1' })
    row('2', { state: 'sold', trade_url: 'https://evil.example/tradeoffer/new/?partner=1&token=x' })
    row('3')
    row('4', { conflict: 'listed on Steam and CSFloat: delist one' })
    const grid = cs.csfloatGrid(db.listCsfloatListings())!
    expect(grid.eur_usd).toBeGreaterThan(0)
    expect(grid.todo.map((t) => [t.assetid, t.name, t.trade_url])).toEqual([
      ['1', 'AK-47 | Redline', 'https://steamcommunity.com/tradeoffer/new/?partner=123&token=abc_D-1'],
      ['2', AK, null],
      ['4', AK, null],
    ])
  })
})

describe('the underprice guard', () => {
  it('refuses a price more than 20% under the CSFloat floor unless consent names that exact price', async () => {
    db.upsertItems([item('1')])
    db.insertPriceSnapshot({ market_hash_name: AK, provider: 'csfloat', lowest_cents: 1000 })
    const { cachedEurUsd } = await import('../src/server/price')
    const floorUsd = Math.round(1000 * cachedEurUsd().rate)
    const low = Math.floor(floorUsd * 0.8) - 1
    expect(await cs.listOnCsfloat('1', low)).toMatchObject({ status: 409, body: { below_floor: true } })
    expect(await cs.listOnCsfloat('1', low, low + 1)).toMatchObject({ status: 409 })
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await cs.listOnCsfloat('1', low, low)).status).toBe(200)
    await cs.refreshCsfloat()
    db.db.exec('DELETE FROM price_snapshots')
  })
})

// Last: a 429 pauses every CSFloat read for the rest of this file.
describe('rate limits', () => {
  it('answers 429 to a rate-limited list or delist, and the pause stops the next pass', async () => {
    db.upsertItems([item('1')])
    routes.create = [json({}, 429)]
    expect(await cs.listOnCsfloat('1', 1234)).toEqual({ status: 429, body: { error: 'CSFloat rate-limited the request: try again in a minute' } })
    expect(get('1')).toBeUndefined()
    row('2')
    routes.delete = [json({}, 429)]
    expect((await cs.delistOnCsfloat('2')).status).toBe(429)
    expect(get('2')).toBeDefined()
    fetchMock.mockClear()
    expect(await cs.refreshCsfloat()).toMatchObject({ ok: false, fatal: true, error: expect.stringMatching(/paused/) })
    expect(fetchMock.mock.calls.filter(([u]) => new URL(String(u)).host === 'csfloat.com')).toHaveLength(0)
  })
})
