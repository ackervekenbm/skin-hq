// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import pages from './fixtures/inventoryPages.json'
// What steamcommunity@3.50.3 (CEconItem + its inventory pager) made of
// inventoryPages.json, run through getInventory under TZ=UTC on 2026-12-07.
// Captured before the library was removed (#76); the new parser must match it.
import golden from './fixtures/inventoryGolden.json'

const db = vi.hoisted(() => ({
  clearSession: vi.fn(),
  loadSession: vi.fn(),
  saveSession: vi.fn(),
  upsertItems: vi.fn(),
  getItem: vi.fn(),
  listItems: vi.fn((): Array<{ contextid: string }> => []),
  pruneItemsExcept: vi.fn(() => 0),
}))
vi.mock('../src/server/db', () => db)

// The refresh-token renewal: a stand-in LoginSession whose Steam answers the test sets.
const renew = vi.hoisted(() => ({ result: async (): Promise<string | undefined> => undefined }))
vi.mock('steam-session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  LoginSession: class {
    refreshToken: string | undefined
    async renewRefreshToken() {
      this.refreshToken = (await renew.result()) ?? this.refreshToken
    }
    async getWebCookies() {
      return ['steamLoginSecure=76561198000000000%7C%7Cfresh', 'sessionid=new']
    }
  },
}))

// A row saved by the steamcommunity-based version: steam-session's MobileApp web cookies.
const JWT = 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiI3NjU2MTE5ODAwMDAwMDAwMCJ9.c2ln'
const OLD_ROW = { accountName: 'bram', steamid: '76561198000000000', cookies: [`steamLoginSecure=76561198000000000%7C%7C${JWT}`, 'sessionid=abc'] }

type Route = (url: URL, init: RequestInit) => Response | Promise<Response>
let routes: Record<string, Route>
const fetchMock = vi.fn(async (input: URL, init: RequestInit) => {
  const route = Object.entries(routes).find(([prefix]) => input.href.startsWith(prefix))
  if (!route) throw new Error(`unexpected fetch ${input.href}`)
  return route[1](input, init)
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const callsTo = (prefix: string) => fetchMock.mock.calls.filter(([u]) => u.href.startsWith(prefix))
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name]

async function load(row: unknown = OLD_ROW) {
  db.loadSession.mockReturnValue(row)
  vi.resetModules()
  return import('../src/server/steam')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  routes = { 'https://steamcommunity.com/my': () => new Response(null, { status: 302, headers: { location: 'https://steamcommunity.com/profiles/76561198000000000' } }) }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a session stored by the previous version', () => {
  it('restores as logged in and sends its cookies unchanged', async () => {
    const steam = await load()
    expect(steam.authStatus()).toMatchObject({ loggedIn: true, steamid: '76561198000000000', accountName: 'bram' })
    routes['https://steamcommunity.com/market/sellitem/'] = () => json({ success: true, requires_confirmation: 1, needs_mobile_confirmation: true })
    await steam.sellItem('123', 150)
    const [[url, init]] = callsTo('https://steamcommunity.com/market/sellitem/')
    expect(url.href).toBe('https://steamcommunity.com/market/sellitem/')
    expect(header(init, 'Cookie')).toContain(`steamLoginSecure=76561198000000000%7C%7C${JWT}`)
    expect(header(init, 'Cookie')).toContain('sessionid=abc')
    expect(header(init, 'Referer')).toBe('https://steamcommunity.com/profiles/76561198000000000/inventory')
    expect(header(init, 'Origin')).toBe('https://steamcommunity.com')
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({ sessionid: 'abc', appid: '730', contextid: '2', assetid: '123', amount: '1', price: '150' })
  })

  it('clears a stored row whose login cookie is unreadable', async () => {
    const steam = await load({ ...OLD_ROW, cookies: ['steamLoginSecure=garbage', 'sessionid=abc'] })
    expect(db.clearSession).toHaveBeenCalled()
    expect(steam.authStatus().loggedIn).toBe(false)
  })

  it('sends no session cookie after logout', async () => {
    const steam = await load()
    // requireSession blocks the app's calls, so look at the jar through the probe's own request.
    const steamWeb = await import('../src/server/steamWeb')
    await steamWeb.loggedIn()
    expect(header(callsTo('https://steamcommunity.com/my').at(-1)![1], 'Cookie')).toContain('steamLoginSecure')
    steam.logout()
    expect(steam.authStatus().loggedIn).toBe(false)
    await expect(steam.sellItem('123', 150)).rejects.toThrow('Not logged in to Steam')
    await steamWeb.loggedIn()
    const [, init] = callsTo('https://steamcommunity.com/my').at(-1)!
    expect(header(init, 'Cookie')).not.toContain('steamLoginSecure')
    expect(header(init, 'Cookie')).not.toContain('sessionid')
  })
})

describe('price requests', () => {
  it.each(['priceOverview', 'marketOrderSpread'] as const)('gives up on a %s Steam never answers', async (call) => {
    const steam = await load()
    const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new Error('timed out')))
    // Like the real fetch: hangs until its signal aborts.
    const hang = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason as Error)
      })
    vi.stubGlobal('fetch', hang)
    try {
      await expect(Promise.race([steam[call]('X'), new Promise((resolve) => setTimeout(resolve, 200, 'still waiting'))])).rejects.toThrow('timed out')
    } finally {
      limit.mockRestore()
      vi.stubGlobal('fetch', fetchMock)
    }
  })
})

describe('a rate-limited price request', () => {
  it('gives up right after the last try, without another wait', async () => {
    const steam = await load()
    vi.useFakeTimers()
    const limited = vi.fn(async () => new Response('', { status: 429 }))
    vi.stubGlobal('fetch', limited)
    try {
      const failed = expect(steam.priceOverview('X')).rejects.toThrow('429')
      await vi.advanceTimersByTimeAsync(7_000)
      expect(limited).toHaveBeenCalledTimes(4)
      expect(vi.getTimerCount()).toBe(0)
      await vi.runAllTimersAsync()
      await failed
    } finally {
      vi.useRealTimers()
      vi.stubGlobal('fetch', fetchMock)
    }
  })
})

describe('market POSTs', () => {
  it("shows Steam's reason for a refused sell, without retrying it", async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/sellitem/'] = () => json({ success: false, message: 'You have too many listings pending confirmation.' }, 502)
    await expect(steam.sellItem('123', 150)).resolves.toMatchObject({ success: false, message: 'You have too many listings pending confirmation.' })
    expect(callsTo('https://steamcommunity.com/market/sellitem/')).toHaveLength(1)
  })

  it('reports a refused cancel as unsuccessful instead of throwing', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/removelisting/'] = () => json({}, 500)
    await expect(steam.cancelListing('456')).resolves.toEqual({ success: false })
    const [[url, init]] = callsTo('https://steamcommunity.com/market/removelisting/')
    expect(url.pathname).toBe('/market/removelisting/456/')
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({ sessionid: 'abc' })
  })

  it('still fails when Steam sends no JSON to explain itself, without retrying', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/sellitem/'] = () => new Response('<html>Bad Gateway</html>', { status: 502 })
    await expect(steam.sellItem('123', 150)).rejects.toThrow('HTTP error 502')
    expect(callsTo('https://steamcommunity.com/market/sellitem/')).toHaveLength(1)
  })

  it('takes a 4xx without JSON as a refusal: Steam did not take the sell', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/sellitem/'] = () => new Response('<html>Forbidden</html>', { status: 403 })
    await expect(steam.sellItem('123', 150)).resolves.toMatchObject({ success: false, message: 'HTTP error 403' })
  })

  it('treats a 2xx or 5xx sell answer it cannot read as lost, not as refused', async () => {
    const steam = await load()
    for (const answer of [() => new Response('<html>ok</html>'), () => json([]), () => json({}, 502)]) {
      routes['https://steamcommunity.com/market/sellitem/'] = answer
      await expect(steam.sellItem('123', 150)).rejects.toThrow('Steam sent an unreadable answer')
    }
  })

  it('does not retry a sell that failed on the network', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/sellitem/'] = () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
    }
    await expect(steam.sellItem('123', 150)).rejects.toThrow('fetch failed (ECONNRESET)')
    expect(callsTo('https://steamcommunity.com/market/sellitem/')).toHaveLength(1)
  })

  it('treats a cancel that went through with a non-JSON body as done', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/removelisting/'] = () => new Response('', { status: 200 })
    await expect(steam.cancelListing('456')).resolves.toEqual({ success: true })
  })

  it('passes a successful sell through', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/sellitem/'] = () => json({ success: true, requires_confirmation: 1, needs_mobile_confirmation: true })
    await expect(steam.sellItem('123', 150)).resolves.toMatchObject({ success: true, needs_mobile_confirmation: true })
  })
})

describe('inventory', () => {
  const servePages = (url: URL) => {
    const contextid = /\/inventory\/\d+\/730\/(\d+)/.exec(url.pathname)![1]
    const list = (pages as Record<string, unknown[]>)[contextid]
    return json(url.searchParams.get('start_assetid') ? list[1] : list[0])
  }

  it('reads the same items the steamcommunity library did (golden)', async () => {
    // Fake clock: the float pass's 700 ms pauses and the boot probe run instantly.
    vi.useFakeTimers({ now: new Date('2026-12-07T00:00:00Z') })
    const steam = await load()
    routes['https://steamcommunity.com/inventory/'] = servePages
    const pending = steam.getInventory()
    await vi.runAllTimersAsync()
    const { items } = await pending
    expect(JSON.parse(JSON.stringify(items))).toEqual(golden)
    const first = callsTo('https://steamcommunity.com/inventory/')[0]
    expect(first[0].href).toBe('https://steamcommunity.com/inventory/76561198000000000/730/2?l=english&count=1000')
    expect(header(first[1], 'Referer')).toBe('https://steamcommunity.com/profiles/76561198000000000/inventory')
  })

  it('asks the probe, and does not log out on its own, when our inventory answers 403 null', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/inventory/'] = () => json(null, 403)
    await expect(steam.activeSellability(['1'])).rejects.toThrow('Not Logged In')
    expect(callsTo('https://steamcommunity.com/inventory/')).toHaveLength(1)
    // toHaveBeenCalled, not a count: an earlier test's boot probe may land here too.
    await vi.waitFor(() => expect(callsTo('https://steamcommunity.com/my').length).toBeGreaterThan(0))
    expect(db.clearSession).not.toHaveBeenCalled()
    expect(steam.authStatus().loggedIn).toBe(true)
  })

  it('logs out when the probe confirms the session is gone', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/inventory/'] = () => new Response(null, { status: 302, headers: { location: 'https://steamcommunity.com/login/home/?goto=' } })
    routes['https://steamcommunity.com/my'] = () => new Response(null, { status: 302, headers: { location: 'https://steamcommunity.com/login/home/?goto=%2Fmy' } })
    await expect(steam.activeSellability(['1'])).rejects.toThrow('Not Logged In')
    await vi.waitFor(() => expect(db.clearSession).toHaveBeenCalled())
    expect(steam.authStatus()).toMatchObject({ loggedIn: false, session: { state: 'dead' } })
  })

  it('refreshes context 2 even when context 16 is throttled, one request per context', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/inventory/'] = (url) => (url.pathname.endsWith('/16') ? new Response('', { status: 429 }) : servePages(url))
    await expect(steam.refreshInventoryContexts()).resolves.toEqual({ total: 6 })
    expect(callsTo('https://steamcommunity.com/inventory/').map(([u]) => u.pathname.split('/').pop())).toEqual(['2', '2', '16'])
    const persisted = db.upsertItems.mock.calls.flatMap(([rows]) => rows as Array<{ assetid: string; contextid: string }>)
    expect(persisted.map((r) => r.contextid)).toEqual(Array(6).fill('2'))
  })

  it.each([
    ['read as listed before the cancel', true],
    ['missed by both reads', false],
  ])('keeps an item that a cancel put back during the read: %s', async (_, seenAsListed) => {
    vi.useFakeTimers()
    const steam = await load()
    const row = (pages as unknown as Record<string, Array<{ assets: Array<{ assetid: string }>; descriptions: object[] }>>)['16'][0]
    const id = row.assets[0].assetid
    let cancelled = false
    const back = { ...row, assets: row.assets.map((a) => ({ ...a, contextid: '2' })), descriptions: row.descriptions.map((d) => ({ ...d, tradable: 1, marketable: 1 })) }
    const EMPTY = { success: 1, total_inventory_count: 0 }
    routes['https://steamcommunity.com/inventory/'] = (url) => {
      if (url.searchParams.get('count') !== '1000') return json(EMPTY) // the float pass
      if (url.pathname.endsWith('/16')) return json(cancelled || !seenAsListed ? EMPTY : row)
      return json(cancelled ? back : EMPTY)
    }
    const pending = steam.getInventory()
    await vi.advanceTimersByTimeAsync(100) // in the float pass now
    cancelled = true
    await steam.refreshInventoryContexts()
    await vi.runAllTimersAsync()
    await pending
    const last = db.upsertItems.mock.calls.flatMap(([rows]) => rows as Array<{ assetid: string }>).filter((r) => r.assetid === id).pop()
    expect(last).toMatchObject({ contextid: '2', tradable: 1, marketable: 1 })
    expect(db.pruneItemsExcept).toHaveBeenCalledWith([id])
  })

  it('does not take "still listed" from a refresh that could not read the inventory itself', async () => {
    vi.useFakeTimers()
    const steam = await load()
    const row = (pages as unknown as Record<string, Array<{ assets: Array<{ assetid: string }> }>>)['16'][0]
    const EMPTY = { success: 1, total_inventory_count: 0 }
    let behind = false
    routes['https://steamcommunity.com/inventory/'] = (url) => {
      if (url.searchParams.get('count') !== '1000') return json(EMPTY)
      if (url.pathname.endsWith('/16')) return json(behind ? row : EMPTY)
      return behind ? new Response('', { status: 429 }) : json({ ...row, assets: row.assets.map((a) => ({ ...a, contextid: '2' })) })
    }
    const pending = steam.getInventory()
    await vi.advanceTimersByTimeAsync(100)
    behind = true
    await steam.refreshInventoryContexts()
    await vi.runAllTimersAsync()
    expect((await pending).items).toMatchObject([{ assetid: row.assets[0].assetid, contextid: '2' }])
  })

  describe('an empty answer (#132)', () => {
    const EMPTY = { success: 1, total_inventory_count: 0 }
    // Context `ctx` answers empty for its first `empties` reads (count=1000: not the float pass).
    const emptyFirst = (ctx: string, empties: number) => {
      let n = 0
      return (url: URL) => {
        const read = url.pathname.endsWith(`/${ctx}`) && url.searchParams.get('count') === '1000' && !url.searchParams.get('start_assetid')
        return read && n++ < empties ? json(EMPTY) : servePages(url)
      }
    }
    const reads = (ctx: string) => callsTo('https://steamcommunity.com/inventory/').filter(([u]) => u.pathname.endsWith(`/${ctx}`) && u.searchParams.get('count') === '1000' && !u.searchParams.get('start_assetid'))
    const run = async (route: Route, stored: string[]) => {
      vi.useFakeTimers()
      const steam = await load()
      db.listItems.mockReturnValue(stored.map((contextid) => ({ contextid })))
      routes['https://steamcommunity.com/inventory/'] = route
      const pending = steam.getInventory()
      await vi.runAllTimersAsync()
      return pending
    }

    it('reads context 2 again and prunes nothing when the second read has the items', async () => {
      const { items } = await run(emptyFirst('2', 1), ['2'])
      expect(reads('2')).toHaveLength(2)
      expect(items).toHaveLength(golden.length)
      expect(db.pruneItemsExcept).toHaveBeenCalledWith(expect.arrayContaining(items.map((i) => i.assetid)))
    })

    it('prunes context 2 when the second read is empty too', async () => {
      await run(emptyFirst('2', 2), ['2'])
      expect(reads('2')).toHaveLength(2)
      const [[kept]] = db.pruneItemsExcept.mock.calls as unknown as string[][][]
      expect(kept).toHaveLength(1) // only the context-16 listing is left
    })

    it('clears an inventory that really emptied', async () => {
      await run(() => json(EMPTY), ['2', '16'])
      expect(reads('2')).toHaveLength(2)
      expect(reads('16')).toHaveLength(2)
      expect(db.pruneItemsExcept).toHaveBeenCalledWith([])
    })

    it('trusts an empty first answer when nothing is stored in that context', async () => {
      await run(emptyFirst('2', 1), [])
      expect(reads('2')).toHaveLength(1)
      expect(db.pruneItemsExcept).toHaveBeenCalledWith(expect.any(Array))
    })

    it('reads context 16 again before dropping listed items', async () => {
      const { items } = await run(emptyFirst('16', 1), ['16'])
      expect(reads('16')).toHaveLength(2)
      expect(items.filter((i) => i.contextid === '16')).toHaveLength(1)
    })
  })

  it('reports which wanted assets are still sellable', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/inventory/'] = servePages
    const result = await steam.activeSellability(['40000000001', '40000000004', 'gone'])
    expect([...result]).toEqual([
      ['40000000001', false],
      ['40000000004', true],
    ])
  })
})

describe('session probe', () => {
  it('maps the /my answer onto the probe state', async () => {
    const steam = await load()
    await expect(steam.probeSessionNow()).resolves.toBe('valid')
    routes['https://steamcommunity.com/my'] = () => new Response(null, { status: 429 })
    await expect(steam.probeSessionNow()).resolves.toBe('throttled')
    routes['https://steamcommunity.com/my'] = () => new Response(null, { status: 302, headers: { location: 'https://steamcommunity.com/' } })
    await expect(steam.probeSessionNow()).resolves.toBe('unknown')
    expect(steam.authStatus().loggedIn).toBe(true)
  })
})

describe('session renewal from the refresh token', () => {
  const dead = () => new Response(null, { status: 302, headers: { location: 'https://steamcommunity.com/login/home/?goto=%2Fmy' } })

  it('swaps a rejected session for fresh cookies and stores the renewed token', async () => {
    renew.result = async () => 'rt-2'
    const steam = await load({ ...OLD_ROW, refreshToken: 'rt-1' })
    routes['https://steamcommunity.com/my'] = dead
    await expect(steam.probeSessionNow()).resolves.toBe('valid')
    expect(db.clearSession).not.toHaveBeenCalled()
    expect(db.saveSession).toHaveBeenCalledWith({
      ...OLD_ROW,
      cookies: ['steamLoginSecure=76561198000000000%7C%7Cfresh', 'sessionid=new'],
      refreshToken: 'rt-2',
    })
    expect(steam.authStatus().loggedIn).toBe(true)
  })

  it('keeps the session when Steam could not be reached, to retry later', async () => {
    renew.result = async () => {
      throw new Error('socket hang up')
    }
    const steam = await load({ ...OLD_ROW, refreshToken: 'rt-1' })
    routes['https://steamcommunity.com/my'] = dead
    await expect(steam.probeSessionNow()).resolves.toBe('unknown')
    expect(db.clearSession).not.toHaveBeenCalled()
    expect(steam.authStatus().loggedIn).toBe(true)
  })

  it('keeps the session on a 429 or 5xx from Steam\'s API', async () => {
    for (const code of [429, 503]) {
      renew.result = async () => {
        throw Object.assign(new Error(`WebAPI error ${code}`), { code })
      }
      const steam = await load({ ...OLD_ROW, refreshToken: 'rt-1' })
      routes['https://steamcommunity.com/my'] = dead
      await expect(steam.probeSessionNow()).resolves.toBe('unknown')
      expect(db.clearSession).not.toHaveBeenCalled()
    }
  })

  it('gives up on a renewal that never answers, keeping the session', async () => {
    vi.useFakeTimers()
    renew.result = () => new Promise(() => {})
    const steam = await load({ ...OLD_ROW, refreshToken: 'rt-1' })
    routes['https://steamcommunity.com/my'] = dead
    const probe = steam.probeSessionNow()
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(probe).resolves.toBe('unknown')
    expect(db.clearSession).not.toHaveBeenCalled()
    expect(steam.authStatus().session.state).toBe('unknown')
  })

  it.each(['succeeds', 'is refused'])('leaves a sign-out or a new sign-in alone when the renewal it overtook %s', async (outcome) => {
    for (const next of [null, { ...OLD_ROW, refreshToken: 'rt-new' }]) {
      vi.clearAllMocks()
      let finish: (() => void) | undefined
      renew.result = () =>
        new Promise((resolve, reject) => {
          finish = () => (outcome === 'succeeds' ? resolve('rt-2') : reject(Object.assign(new Error('AccessDenied'), { eresult: 15 })))
        })
      const steam = await load({ ...OLD_ROW, refreshToken: 'rt-1' })
      routes['https://steamcommunity.com/my'] = dead
      const probe = steam.probeSessionNow()
      await vi.waitFor(() => expect(finish).toBeDefined())
      if (!next) steam.logout()
      db.clearSession.mockClear()
      db.loadSession.mockReturnValue(next)
      finish!()
      await probe
      expect(db.saveSession).not.toHaveBeenCalled()
      expect(db.clearSession).not.toHaveBeenCalled()
      expect(steam.authStatus().loggedIn).toBe(next != null)
    }
  })

  it("doesn't call the session expired when you signed out during the check", async () => {
    const steam = await load()
    let answer: (r: Response) => void = () => {}
    routes['https://steamcommunity.com/my'] = () => new Promise((resolve) => (answer = resolve))
    const probe = steam.probeSessionNow()
    steam.logout()
    answer(dead())
    await probe
    expect(steam.authStatus().session.state).toBe('unknown')
  })

  it('signs out when Steam refuses the token (an eresult or an HTTP 4xx), or there is none', async () => {
    const accessDenied = Object.assign(new Error('AccessDenied'), { eresult: 15 })
    const unauthorized = Object.assign(new Error('WebAPI error 401'), { code: 401 })
    for (const [row, error] of [
      [{ ...OLD_ROW, refreshToken: 'rt-1' }, accessDenied],
      [{ ...OLD_ROW, refreshToken: 'rt-1' }, unauthorized],
      [OLD_ROW, accessDenied],
    ] as const) {
      renew.result = async () => {
        throw error
      }
      vi.clearAllMocks()
      const steam = await load(row)
      routes['https://steamcommunity.com/my'] = dead
      await expect(steam.probeSessionNow()).resolves.toBe('dead')
      expect(db.clearSession).toHaveBeenCalled()
      expect(steam.authStatus().loggedIn).toBe(false)
    }
  })
})

describe('my listings from the new market', () => {
  const item = (n: number) => ({
    listing: { listingid: `L${n}`, price: '150', steam_fee: '7', publisher_fee: '15', currencyid: 2003, asset: { appid: 730, contextid: '2', id: `A${n}`, amount: '1' } },
    description: { name: `Skin ${n}`, market_hash_name: `Skin ${n} (Field-Tested)`, icon_url: 'icon', tradable: 1, marketable: true },
  })
  const page = (items: unknown[], cTotal: number, eResult = 1) => ({ data: { eResult, rgItems: items, cTotal } })

  it('maps a page onto listing rows', async () => {
    const steam = await load()
    expect(steam.parseMyListingsPage(page([item(1)], 1))).toEqual({
      total: 1,
      rows: [
        {
          listingid: 'L1',
          assetid: 'A1',
          price_cents: 150,
          name: 'Skin 1',
          market_hash_name: 'Skin 1 (Field-Tested)',
          icon_url: 'icon',
          tradable: true,
          marketable: true,
          marketable_restriction: undefined,
        },
      ],
    })
  })

  it('refuses an answer without eResult 1 instead of reporting no listings', async () => {
    const steam = await load()
    expect(() => steam.parseMyListingsPage(page([], 0, 21))).toThrow(/eResult 21/)
    expect(() => steam.parseMyListingsPage({})).toThrow(/eResult missing/)
  })

  it('asks /market/actions page by page as a query action', async () => {
    const steam = await load()
    const all = Array.from({ length: 60 }, (_, i) => item(i))
    routes['https://steamcommunity.com/market/actions'] = (url) => {
      const [start, count] = JSON.parse(url.searchParams.get('qp') ?? '[]') as [number, number]
      return json(page(all.slice(start, start + count), all.length))
    }
    const { total, listings } = await steam.getMyListings()
    expect(total).toBe(60)
    expect(listings.map((l) => l.assetid)).toEqual(all.map((_, i) => `A${i}`))
    const calls = callsTo('https://steamcommunity.com/market/actions')
    expect(calls).toHaveLength(2)
    const [url, init] = calls[0]
    expect(url.searchParams.get('q')).toBe('QueryMyListings')
    expect(JSON.parse(url.searchParams.get('qp') ?? '')).toEqual([0, 50, { category: 'active', bGetAllData: true }])
    expect(header(init, 'x-valve-request-type')).toBe('queryAction')
  })
})

describe('order book', () => {
  const book = (eCurrency: number) => json({ data: { success: true, data: { amtMaxBuyOrder: 11, amtMinSellOrder: 12, eCurrency, cBuyOrders: 3, cSellOrders: 4, rgCompactBuyOrders: [11, 3] } } })

  it('asks /market/orderbook for the exact item as a query action', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/orderbook'] = () => book(3)
    await expect(steam.marketOrderSpread('AK-47 | Redline (Field-Tested)')).resolves.toEqual({
      lowest_sell_cents: 12,
      sell_count: 4,
      highest_buy_cents: 11,
      buy_count: 3,
      buy_levels: [[11, 3]],
    })
    const [[url, init]] = callsTo('https://steamcommunity.com/market/orderbook')
    expect(url.searchParams.get('q')).toBe('Load')
    expect(JSON.parse(url.searchParams.get('qp') ?? '')).toEqual([730, 'AK-47 | Redline (Field-Tested)'])
    expect(header(init, 'x-valve-request-type')).toBe('queryAction')
  })

  it('refuses a book in another currency or an unreadable answer', async () => {
    const steam = await load()
    routes['https://steamcommunity.com/market/orderbook'] = () => book(1)
    await expect(steam.marketOrderSpread('X')).rejects.toThrow(/currency mismatch/)
    routes['https://steamcommunity.com/market/orderbook'] = () => new Response('<html>', { status: 200 })
    await expect(steam.marketOrderSpread('X')).rejects.toThrow(/no orderbook/)
  })
})
