// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PriceProvider } from '../src/server/price'

const steamMock = vi.hoisted(() => ({ priceOverview: vi.fn(), marketOrderSpread: vi.fn() }))
const dbMock = vi.hoisted(() => ({ latestPriceSnapshots: vi.fn() }))
vi.mock('../src/server/steam', () => steamMock)
vi.mock('../src/server/db', () => dbMock)

const HASH = 'AK-47 | Redline (Field-Tested)'
const ECB = (rate: string) => `<Cube><Cube time='2026-12-07'><Cube currency='USD' rate='${rate}'/><Cube currency='JPY' rate='160.5'/></Cube></Cube>`
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const listing = { data: [{ price: 1250, item: { float_value: 0.21, paint_seed: 42, stickers: [{ name: 'Crown (Foil)', slot: 1 }] } }] }

// A fetch that answers by URL: queued answers per route, the last one repeats.
type Answer = Response | Error
type Route = 'history' | 'ecb' | 'listings' | 'buy' | 'sales' | 'skinport'
let routes: Record<Route, Answer[]>
// Routed on the parsed host and path, never on a substring of the whole URL.
function routeOf(url: string | URL): Route {
  const { host, pathname } = new URL(String(url))
  if (host === 'www.ecb.europa.eu') return 'ecb'
  if (host === 'data-api.ecb.europa.eu') return 'history'
  if (host === 'api.skinport.com') return 'skinport'
  if (host === 'csfloat.com' && pathname.startsWith('/api/v1/history/')) return 'sales'
  if (host === 'csfloat.com') return pathname === '/api/v1/buy-orders/similar-orders' ? 'buy' : 'listings'
  throw new Error(`unexpected fetch ${String(url)}`)
}
const fetchMock = vi.fn(async (...[url]: [url: string | URL, init?: RequestInit]): Promise<Response> => {
  const u = String(url)
  const queue = routes[routeOf(url)]
  const next = queue.length > 1 ? queue.shift()! : queue[0]
  if (!next) throw new Error(`unexpected fetch ${u}`)
  if (next instanceof Error) throw next
  return next.clone()
})
const calls = (route: Route) => fetchMock.mock.calls.filter(([u]) => routeOf(u) === route).length

async function load(key: string | null = 'test-key') {
  vi.resetModules()
  if (key) process.env.CSFLOAT_API_KEY = key
  else delete process.env.CSFLOAT_API_KEY
  return import('../src/server/price')
}
async function csfloat(): Promise<PriceProvider> {
  const { providers } = await load()
  return providers.find((p) => p.name === 'csfloat')!
}
/** Runs `p` to completion, letting fake timers (backoff waits) elapse. */
async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync()
  return p
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  fetchMock.mockClear()
  routes = { history: [], ecb: [new Response(ECB('1.25'))], listings: [json(listing)], buy: [json({ data: [{ price: 2000 }, { price: 2500 }] })], sales: [], skinport: [] }
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.CSFLOAT_API_KEY
})

describe('provider registration', () => {
  it('asks Steam and Skinport without a CSFloat key, and never fetches the ECB rate', async () => {
    const { providers } = await load(null)
    expect(providers.map((p) => p.name)).toEqual(['steam', 'skinport'])
    steamMock.priceOverview.mockResolvedValue({ success: true, lowest_cents: 100 })
    steamMock.marketOrderSpread.mockRejectedValue(new Error('x'))
    await providers[0].getItem(HASH)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('adds CSFloat with a key', async () => {
    expect((await load()).providers.map((p) => p.name)).toEqual(['steam', 'csfloat', 'skinport'])
  })
})

describe('registeredSnapshots', () => {
  const rows = () => new Map([[HASH, new Map([['steam', { provider: 'steam' }], ['csfloat', { provider: 'csfloat' }]])]])

  it('drops the rows of a provider that is not asked any more', async () => {
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: rows(), latestAt: 'T' })
    const { registeredSnapshots } = await load(null)
    const { byItem, latestAt } = registeredSnapshots()
    expect([...byItem.get(HASH)!.keys()]).toEqual(['steam'])
    expect(latestAt).toBe('T')
  })

  it('keeps them while the provider is registered', async () => {
    dbMock.latestPriceSnapshots.mockReturnValue({ byItem: rows(), latestAt: null })
    const { registeredSnapshots } = await load()
    expect([...registeredSnapshots().byItem.get(HASH)!.keys()]).toEqual(['steam', 'csfloat'])
  })
})

describe('Steam provider', () => {
  const steam = async () => (await load(null)).providers[0]

  it('merges the order book with priceoverview', async () => {
    steamMock.priceOverview.mockResolvedValue({ success: true, lowest_cents: 1300, median_cents: 1200, volume: 40 })
    steamMock.marketOrderSpread.mockResolvedValue({ lowest_sell_cents: 1250, sell_count: 9, buy_count: 30, highest_buy_cents: 1100 })
    expect(await (await steam()).getItem(HASH)).toEqual({
      provider: 'steam',
      currency: 'EUR',
      lowest_cents: 1250,
      median_cents: 1200,
      volume: 40,
      sell_count: 9,
      buy_count: 30,
      highest_buy_cents: 1100,
      error: undefined,
    })
  })

  it('reports a 429 on either request even when the other one answered', async () => {
    steamMock.priceOverview.mockRejectedValue(new Error('HTTP error 429'))
    steamMock.marketOrderSpread.mockResolvedValue({ lowest_sell_cents: 1250, sell_count: 9, buy_count: 30, highest_buy_cents: 1100 })
    expect(await (await steam()).getItem(HASH)).toMatchObject({ lowest_cents: 1250, error: 'HTTP error 429' })
    steamMock.priceOverview.mockResolvedValue({ success: true, lowest_cents: 1300, median_cents: 1200, volume: 40 })
    steamMock.marketOrderSpread.mockRejectedValue(new Error('HTTP error 429'))
    expect(await (await steam()).getItem(HASH)).toMatchObject({ lowest_cents: 1300, error: 'HTTP error 429' })
  })

  it('falls back to priceoverview when the order book fails', async () => {
    steamMock.priceOverview.mockResolvedValue({ success: true, lowest_cents: 1300, median_cents: 1200, volume: 40 })
    steamMock.marketOrderSpread.mockRejectedValue(new Error('HTTP 500'))
    expect(await (await steam()).getItem(HASH)).toMatchObject({ lowest_cents: 1300, highest_buy_cents: null, error: undefined })
  })

  it("passes Steam's error on when both fail, preferring a 429", async () => {
    steamMock.priceOverview.mockRejectedValue(new Error('HTTP error 500'))
    steamMock.marketOrderSpread.mockRejectedValue(new Error('HTTP error 429'))
    expect(await (await steam()).getItem(HASH)).toMatchObject({ lowest_cents: null, error: 'HTTP error 429' })
    steamMock.marketOrderSpread.mockRejectedValue(new Error('currency mismatch'))
    expect(await (await steam()).getItem(HASH)).toMatchObject({ error: 'HTTP error 500' })
  })

  it('reports no listing data when Steam answers without a price', async () => {
    steamMock.priceOverview.mockResolvedValue({ success: false })
    steamMock.marketOrderSpread.mockResolvedValue(null)
    expect(await (await steam()).getItem(HASH)).toMatchObject({ lowest_cents: null, error: 'no listing data' })
  })
})

describe('CSFloat provider', () => {
  it('converts the cheapest listing from USD to EUR at the ECB rate', async () => {
    const res = await (await csfloat()).getItem(HASH)
    expect(res).toEqual({
      provider: 'csfloat',
      currency: 'EUR',
      lowest_cents: 1000, // $12.50 at 1.25
      highest_buy_cents: null,
      float_value: 0.21,
      paint_seed: 42,
      stickers: [{ name: 'Crown (Foil)', slot: 1, image_url: undefined }],
    })
    const [url, init] = fetchMock.mock.calls.find(([u]) => routeOf(u) === 'listings')!
    expect(url).toContain(`market_hash_name=${encodeURIComponent(HASH)}`)
    expect(init?.headers).toMatchObject({ Authorization: 'test-key' })
    expect(calls('buy')).toBe(0) // the sync never asks for buy orders
  })

  it('reads a bare array and an empty answer', async () => {
    const p = await csfloat()
    routes.listings = [json([{ price: 500 }]), json({ data: [] })]
    expect(await p.getItem(HASH)).toMatchObject({ lowest_cents: 400, float_value: null, stickers: null })
    expect(await p.getItem(HASH)).toMatchObject({ lowest_cents: null })
  })

  it('maps keychains and sticker wear', async () => {
    routes.listings = [json({ data: [{ price: 125, item: { keychains: [{ name: 'Lil Squirt', wear: 0.1, float_value: 0.2 }, { slot: 2 }] } }] })]
    expect((await (await csfloat()).getItem(HASH)).stickers).toEqual([{ name: 'Lil Squirt', slot: 0, image_url: undefined, wear: 0.1, float_value: 0.2 }])
  })

  it('stops for the pass on a rejected key, without retrying', async () => {
    routes.listings = [json({ message: 'bad key' }, 401)]
    expect(await (await csfloat()).getItem(HASH)).toMatchObject({ error: 'CSFloat rejected the API key (HTTP 401)', fatal: true, lowest_cents: null })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops for the pass on an answer it cannot read', async () => {
    const p = await csfloat()
    routes.listings = [new Response('<html>maintenance</html>', { status: 200 }), json({ message: 'changed' })]
    expect(await p.getItem(HASH)).toMatchObject({ error: 'CSFloat answered in an unexpected format', fatal: true })
    expect(await p.getItem(HASH)).toMatchObject({ error: 'CSFloat answered in an unexpected format', fatal: true })
  })

  it('reports other client errors on the item only', async () => {
    routes.listings = [json({}, 404)]
    expect(await (await csfloat()).getItem(HASH)).toMatchObject({ error: 'HTTP 404', fatal: undefined })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('waits Retry-After on a 429 and then succeeds', async () => {
    routes.listings = [json({}, 429, { 'Retry-After': '2' }), json(listing)]
    const p = await csfloat()
    let done = false
    const pending = p.getItem(HASH).then((r) => ((done = true), r))
    await vi.advanceTimersByTimeAsync(1900)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(await pending).toMatchObject({ lowest_cents: 1000 })
  })

  it('caps Retry-After at 30 s', async () => {
    routes.listings = [json({}, 429, { 'Retry-After': '3600' }), json(listing)]
    const pending = (await csfloat()).getItem(HASH)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await pending).toMatchObject({ lowest_cents: 1000 })
  })

  it('goes fatal after two 429 retries', async () => {
    routes.listings = [json({}, 429)]
    expect(await settle((await csfloat()).getItem(HASH))).toMatchObject({ error: 'CSFloat rate-limited (HTTP 429)', fatal: true })
    expect(calls('listings')).toBe(3)
  })

  it('retries a 5xx once', async () => {
    routes.listings = [json({}, 503), json(listing)]
    expect(await settle((await csfloat()).getItem(HASH))).toMatchObject({ lowest_cents: 1000 })
    expect(calls('listings')).toBe(2)
  })

  it('reports an outage on the item, and goes fatal on the third item in a row', async () => {
    const p = await csfloat()
    routes.listings = [json({}, 503), new Error('fetch failed'), json({}, 502), json({}, 502), json(listing), json({}, 500)]
    expect(await settle(p.getItem(HASH))).toMatchObject({ error: 'CSFloat unavailable (fetch failed)', fatal: false })
    expect(await settle(p.getItem(HASH))).toMatchObject({ error: 'CSFloat unavailable (HTTP 502)', fatal: false })
    // An answer resets the streak.
    expect(await settle(p.getItem(HASH))).toMatchObject({ lowest_cents: 1000 })
    expect(await settle(p.getItem(HASH))).toMatchObject({ error: 'CSFloat unavailable (HTTP 500)', fatal: false })
    expect(await settle(p.getItem(HASH))).toMatchObject({ fatal: false })
    expect(await settle(p.getItem(HASH))).toMatchObject({ error: 'CSFloat unavailable (HTTP 500)', fatal: true })
  })

  describe('manual refresh (detail)', () => {
    it('never waits on a 429', async () => {
      routes.listings = [json({}, 429, { 'Retry-After': '2' })]
      expect(await (await csfloat()).getItem(HASH, { detail: true })).toMatchObject({ error: 'CSFloat rate-limited (HTTP 429)', fatal: true })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('never retries a 5xx', async () => {
      routes.listings = [json({}, 503)]
      expect(await (await csfloat()).getItem(HASH, { detail: true })).toMatchObject({ error: 'CSFloat unavailable (HTTP 503)' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('adds the top buy order, in EUR', async () => {
      const res = await (await csfloat()).getItem(HASH, { detail: true })
      expect(res).toMatchObject({ lowest_cents: 1000, highest_buy_cents: 2000 }) // max($20, $25) at 1.25
      const [, init] = fetchMock.mock.calls.find(([u]) => routeOf(u) === 'buy')!
      expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ market_hash_name: HASH }) })
      expect(init?.headers).toMatchObject({ 'Content-Type': 'application/json', Authorization: 'test-key' })
    })

    it('keeps the listing price when buy orders fail', async () => {
      const p = await csfloat()
      routes.buy = [json({}, 500), new Error('socket hang up'), json({ data: [] }), json({ data: 'nope' })]
      for (let i = 0; i < 4; i++) {
        const res = await p.getItem(HASH, { detail: true })
        expect(res).toMatchObject({ lowest_cents: 1000, highest_buy_cents: null })
        expect(res.error).toBeUndefined()
      }
    })
  })
})

describe('CSFloat sales', () => {
  const sold = (over: Record<string, unknown> = {}) => ({
    id: 'S1', price: 1250, sold_at: '2026-12-01T10:00:00Z', item: { market_hash_name: HASH, float_value: 0.21, paint_seed: 42 }, ...over,
  })
  const sales = async (hash = HASH) => (await csfloat()).getSales!(hash, { detail: true })

  it('reads the sold listings, in EUR, from a bare array or { data }', async () => {
    routes.sales = [json([sold()]), json({ data: [sold({ id: 7, item: { float_value: 0.3 } })] })]
    const p = await csfloat()
    expect(await p.getSales!(HASH)).toEqual({
      sales: [{ sale_id: 'S1', sold_at: '2026-12-01T10:00:00.000Z', price_cents: 1000, float_value: 0.21, paint_seed: 42 }],
    })
    expect((await p.getSales!(HASH)).sales).toEqual([
      { sale_id: '7', sold_at: '2026-12-01T10:00:00.000Z', price_cents: 1000, float_value: 0.3, paint_seed: null },
    ])
    const [, init] = fetchMock.mock.calls.find(([u]) => routeOf(u) === 'sales')!
    expect(init?.headers).toMatchObject({ Authorization: 'test-key' })
  })

  it('keeps only rows with a price, a date and the right item, and ids a row without one', async () => {
    routes.sales = [
      json([
        sold({ id: undefined }),
        sold({ id: 'wrong', item: { market_hash_name: 'AWP | Asiimov (Field-Tested)' } }),
        sold({ id: 'free', price: 0 }),
        sold({ id: 'text', price: '12.50' }),
        sold({ id: 'undated', sold_at: 'yesterday' }),
        sold({ id: 'nodate', sold_at: undefined }),
      ]),
    ]
    expect((await sales()).sales).toEqual([
      { sale_id: '2026-12-01T10:00:00Z|1250|0.21', sold_at: '2026-12-01T10:00:00.000Z', price_cents: 1000, float_value: 0.21, paint_seed: 42 },
    ])
  })

  it('puts the name in the path with encodeURIComponent, like the listings query', async () => {
    routes.sales = [json([])]
    await sales("★ StatTrak™ M9 Bayonet | Doppler (Factory New) | Phase 2's")
    const [url] = fetchMock.mock.calls.find(([u]) => routeOf(u) === 'sales')!
    // The star, TM, | and spaces are escaped; ( ) and ' are left as they are, which is valid in a path.
    expect(String(url)).toBe(
      "https://csfloat.com/api/v1/history/%E2%98%85%20StatTrak%E2%84%A2%20M9%20Bayonet%20%7C%20Doppler%20(Factory%20New)%20%7C%20Phase%202's/sales",
    )
  })

  it('goes fatal at once on a 429 in quick mode, without waiting', async () => {
    routes.sales = [json({}, 429, { 'Retry-After': '20' })]
    expect(await sales()).toEqual({ sales: [], error: 'CSFloat rate-limited (HTTP 429)', fatal: true })
    expect(calls('sales')).toBe(1)
  })

  it('goes fatal on a rejected key or an unreadable answer, not on a 404', async () => {
    routes.sales = [json({}, 401)]
    expect(await sales()).toMatchObject({ error: 'CSFloat rejected the API key (HTTP 401)', fatal: true })
    routes.sales = [json({ message: 'changed' })]
    expect(await sales()).toMatchObject({ error: 'CSFloat answered in an unexpected format', fatal: true })
    routes.sales = [json({}, 404)]
    expect(await sales()).toEqual({ sales: [], error: 'HTTP 404', fatal: undefined })
  })

  it('shares the outage streak with the price lookups', async () => {
    const p = await csfloat()
    routes.listings = [json({}, 503)]
    routes.sales = [json({}, 503)]
    expect(await p.getItem(HASH, { detail: true })).toMatchObject({ fatal: false })
    expect(await p.getItem(HASH, { detail: true })).toMatchObject({ fatal: false })
    // Two price outages in a row make the first sales outage the third: fatal.
    expect(await p.getSales!(HASH, { detail: true })).toMatchObject({ error: 'CSFloat unavailable (HTTP 503)', fatal: true })
  })

  it("doesn't carry a sync's sales outages into the next sync's prices", async () => {
    const p = await csfloat()
    routes.sales = [json({}, 503)]
    routes.listings = [json({}, 503)]
    await p.getSales!(HASH, { detail: true })
    await p.getSales!(HASH, { detail: true })
    // The next sync's price phase starts with a clean slate.
    p.resetPass!()
    expect(await p.getItem(HASH, { detail: true })).toMatchObject({ error: 'CSFloat unavailable (HTTP 503)', fatal: false })
  })
})

describe('ECB rate', () => {
  it('is fetched once and cached for 12 h', async () => {
    const { eurUsdRate } = await load()
    expect(await eurUsdRate()).toBe(1.25)
    expect(await eurUsdRate()).toBe(1.25)
    expect(calls('ecb')).toBe(1)
    vi.advanceTimersByTime(12 * 3_600_000 + 1)
    routes.ecb = [new Response(ECB('1.1708'))]
    expect(await eurUsdRate()).toBe(1.1708)
    expect(calls('ecb')).toBe(2)
  })

  it('shares one request between concurrent callers', async () => {
    const { eurUsdRate } = await load()
    expect(await Promise.all([eurUsdRate(), eurUsdRate(), eurUsdRate()])).toEqual([1.25, 1.25, 1.25])
    expect(calls('ecb')).toBe(1)
  })

  it.each([
    ['is down', new Response('', { status: 503 })],
    ['is unreachable', new Error('getaddrinfo ENOTFOUND')],
    ['sends malformed XML', new Response('<Cube>')],
    ['sends an implausible rate', new Response(ECB('5.0'))],
  ])('falls back to FX_EUR_USD when the ECB %s, and asks again after an hour', async (_, answer) => {
    routes.ecb = [answer, new Response(ECB('1.2'))]
    const { eurUsdRate } = await load()
    expect(await eurUsdRate()).toBe(1.1)
    expect(await eurUsdRate()).toBe(1.1)
    expect(calls('ecb')).toBe(1)
    vi.advanceTimersByTime(3_600_000 + 1)
    expect(await eurUsdRate()).toBe(1.2)
  })

  it('converts CSFloat prices at the fallback rate', async () => {
    routes.ecb = [new Response('', { status: 500 })]
    routes.listings = [json({ data: [{ price: 1100 }] })]
    expect(await (await csfloat()).getItem(HASH)).toMatchObject({ lowest_cents: 1000 })
  })
})

describe('Skinport provider', () => {
  const AWP = 'AWP | Asiimov (Field-Tested)'
  const KNIFE = '★ Karambit | Doppler (Factory New)'
  const list = [
    { market_hash_name: HASH, min_price: 5.96, median_price: 6.204, quantity: 12 },
    { market_hash_name: AWP, min_price: null, median_price: 80, quantity: 0 },
    { market_hash_name: KNIFE, version: 'Phase 2', min_price: 900, median_price: 950, quantity: 3 },
    { market_hash_name: KNIFE, version: 'Ruby', min_price: 2500.5, median_price: 2600, quantity: 1 },
    { market_hash_name: KNIFE, version: 'Phase 1', min_price: 850, median_price: 870, quantity: 5 },
    { min_price: 1, quantity: 1 },
  ]
  const skinport = async () => (await load(null)).providers.find((p) => p.name === 'skinport')!
  beforeEach(() => {
    routes.skinport = [json(list)]
  })

  it('asks for the EUR list with brotli, keyless', async () => {
    await (await skinport()).getItem(HASH)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://api.skinport.com/v1/items?app_id=730&currency=EUR&tradable=0')
    expect(init?.headers).toEqual({ Accept: 'application/json', 'Accept-Encoding': 'br' })
  })

  it('maps the floor, median and listing count to cents', async () => {
    expect(await (await skinport()).getItem(HASH)).toEqual({
      provider: 'skinport',
      currency: 'EUR',
      lowest_cents: 596,
      median_cents: 620,
      sell_count: 12,
    })
  })

  it('folds several rows of one name: lowest floor, summed listings, median of the busiest row', async () => {
    expect(await (await skinport()).getItem(KNIFE)).toMatchObject({ lowest_cents: 85000, median_cents: 87000, sell_count: 9 })
  })

  it('reports no listings, without an error, for a name with none or one Skinport does not list', async () => {
    const p = await skinport()
    expect(await p.getItem(AWP)).toEqual({ provider: 'skinport', currency: 'EUR', lowest_cents: null, median_cents: null, sell_count: 0 })
    expect(await p.getItem('Nope')).toEqual({ provider: 'skinport', currency: 'EUR', lowest_cents: null, median_cents: null, sell_count: 0 })
  })

  it('logs how many names it could not match when the list is replaced', async () => {
    const warn = vi.mocked(console.warn)
    const p = await skinport()
    await p.getItem('Nope 1')
    await p.getItem('Nope 2')
    await p.getItem(HASH)
    expect(warn).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await p.getItem(HASH)
    expect(warn).toHaveBeenCalledWith('[price] Skinport had no price for 2 item(s), e.g. Nope 1; Nope 2')
  })

  it('loads the list once for concurrent callers and for 10 minutes', async () => {
    const p = await skinport()
    const res = await Promise.all([p.getItem(HASH), p.getItem(AWP), p.getItem(KNIFE)])
    expect(res.map((r) => r.lowest_cents)).toEqual([596, null, 85000])
    await p.getItem(HASH)
    expect(calls('skinport')).toBe(1)
    vi.advanceTimersByTime(10 * 60_000 - 1)
    await p.getItem(HASH)
    expect(calls('skinport')).toBe(1)
    vi.advanceTimersByTime(2)
    await Promise.all([p.getItem(HASH), p.getItem(AWP)])
    expect(calls('skinport')).toBe(2)
  })

  it.each([
    [429, 'Skinport rate-limited (HTTP 429)'],
    [406, 'Skinport refused the request (HTTP 406)'],
    [503, 'Skinport unavailable (HTTP 503)'],
  ])('goes fatal on HTTP %i and asks again only after 6 minutes', async (status, error) => {
    routes.skinport = [json({ message: 'no' }, status), json(list)]
    const p = await skinport()
    const failed = await Promise.all([p.getItem(HASH), p.getItem(AWP)])
    expect(failed).toEqual([0, 1].map(() => ({ provider: 'skinport', currency: 'EUR', lowest_cents: null, error, fatal: true })))
    vi.advanceTimersByTime(5 * 60_000)
    expect(await p.getItem(HASH)).toMatchObject({ error, fatal: true })
    expect(calls('skinport')).toBe(1)
    vi.advanceTimersByTime(60_000 + 1)
    expect(await p.getItem(HASH)).toEqual({ provider: 'skinport', currency: 'EUR', lowest_cents: 596, median_cents: 620, sell_count: 12 })
    expect(calls('skinport')).toBe(2)
  })

  it.each([
    ['is unreachable', new Error('fetch failed'), 'Skinport unavailable (fetch failed)'],
    ['answers with something other than JSON', new Response('<html>'), 'Skinport answered in an unexpected format'],
    ['answers with an object', json({ items: [] }), 'Skinport answered in an unexpected format'],
  ])('goes fatal when Skinport %s', async (_, answer, error) => {
    routes.skinport = [answer]
    const p = await skinport()
    expect(await p.getItem(HASH)).toMatchObject({ lowest_cents: null, error, fatal: true })
    await p.getItem(AWP)
    expect(calls('skinport')).toBe(1)
  })

  it('goes fatal when the list expires and the reload fails, and reloads after the backoff', async () => {
    routes.skinport = [json(list), json({}, 500), json([{ market_hash_name: HASH, min_price: 7, quantity: 1 }])]
    const p = await skinport()
    expect(await p.getItem(HASH)).toMatchObject({ lowest_cents: 596 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    expect(await p.getItem(HASH)).toMatchObject({ fatal: true })
    vi.advanceTimersByTime(6 * 60_000 + 1)
    expect(await p.getItem(HASH)).toMatchObject({ lowest_cents: 700, sell_count: 1 })
    expect(calls('skinport')).toBe(3)
  })
})

describe('eurUsdHistory', () => {
  const csv = (rows: string) => new Response(`KEY,TIME_PERIOD,OBS_VALUE\n${rows}`)

  it('takes the last rate on or before each date in one request, and remembers past days', async () => {
    const { eurUsdHistory } = await load(null)
    routes.history = [csv('k,2026-03-06,1.25\nk,2026-03-02,1.5\nk,2026-03-04,9')]
    expect(await eurUsdHistory(['2026-03-08', '2026-03-03', '2026-03-03', '2026-02-01'])).toEqual(
      new Map([['2026-03-08', 1.25], ['2026-03-03', 1.5]]),
    )
    const url = new URL(String(fetchMock.mock.calls[0][0]))
    expect([url.searchParams.get('startPeriod'), url.searchParams.get('endPeriod')]).toEqual(['2026-01-22', '2026-03-08'])
    expect(await eurUsdHistory(['2026-03-03'])).toEqual(new Map([['2026-03-03', 1.5]]))
    expect(calls('history')).toBe(1)
  })

  it('answers nothing when the lookup fails, and asks again next time', async () => {
    const { eurUsdHistory } = await load(null)
    routes.history = [new Response('no', { status: 503 }), csv('k,2026-03-02,1.5')]
    expect(await eurUsdHistory(['2026-03-03'])).toEqual(new Map())
    expect(await eurUsdHistory(['2026-03-03'])).toEqual(new Map([['2026-03-03', 1.5]]))
    expect(await eurUsdHistory([])).toEqual(new Map())
    expect(calls('history')).toBe(2)
  })
})
