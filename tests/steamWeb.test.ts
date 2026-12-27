// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearCookies,
  httpJson,
  inventoryContents,
  loggedIn,
  onSessionExpired,
  sessionId,
  setCookies,
  steamId,
} from '../src/server/steamWeb'

const ID = '76561198000000000'
const LOGIN = `steamLoginSecure=${ID}%7C%7Ceyj.jwt.sig`
const ORIGIN = 'https://steamcommunity.com'

type Route = (url: URL, init: RequestInit) => Response
let routes: Record<string, Route>
const fetchMock = vi.fn(async (input: URL, init: RequestInit) => {
  const route = Object.entries(routes)
    .sort(([a], [b]) => b.length - a.length)
    .find(([prefix]) => input.href.startsWith(prefix))
  if (!route) throw new Error(`unexpected fetch ${input.href}`)
  return route[1](input, init)
})
const expired = vi.fn()

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers })
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } })
const cookieOf = (call = fetchMock.mock.calls.length - 1) => (fetchMock.mock.calls[call][1].headers as Record<string, string>).Cookie
const headersOf = (call = 0) => fetchMock.mock.calls[call][1].headers as Record<string, string>

beforeEach(() => {
  fetchMock.mockClear()
  expired.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  routes = {}
  setCookies([LOGIN, 'sessionid=abc'])
  onSessionExpired(expired)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// Resolves a call that sleeps through httpJson's backoff.
async function settle<T>(p: Promise<T>): Promise<T> {
  vi.useFakeTimers()
  const settled = p.then(
    (v) => ({ v }),
    (e: unknown) => ({ e }),
  )
  await vi.runAllTimersAsync()
  const r = await settled
  if ('e' in r) throw r.e
  return r.v
}

describe('cookies', () => {
  it('parses bare and Set-Cookie-style strings and sends the values verbatim', async () => {
    setCookies([`${LOGIN}; Path=/; Secure; HttpOnly`, ' sessionid=abc ', 'junk', 'browserid=1=2'])
    routes[ORIGIN] = () => json({})
    await httpJson('get', `${ORIGIN}/x`)
    expect(cookieOf()).toBe(`Steam_Language=english; timezoneOffset=0,0; ${LOGIN}; sessionid=abc; browserid=1=2`)
  })

  it('takes the steamid from steamLoginSecure or the legacy steamLogin', () => {
    expect(steamId()).toBe(ID)
    setCookies(['steamLogin=76561198000000001%7C%7Cold'])
    expect(steamId()).toBe('76561198000000001')
    setCookies(['sessionid=abc'])
    expect(steamId()).toBeNull()
  })

  it('throws on an unreadable login cookie and keeps the current session', () => {
    expect(() => setCookies(['steamLoginSecure=garbage'])).toThrow('Malformed steamLoginSecure cookie')
    expect(steamId()).toBe(ID)
    expect(sessionId()).toBe('abc')
  })

  it('clearCookies logs out and drops every session cookie', async () => {
    clearCookies()
    expect(steamId()).toBeNull()
    routes[ORIGIN] = () => json({})
    await httpJson('get', `${ORIGIN}/x`)
    expect(cookieOf()).toBe('Steam_Language=english; timezoneOffset=0,0')
  })

  it('generates a sessionid once when there is none, and sends it', async () => {
    setCookies([LOGIN])
    const id = sessionId()
    expect(id).toMatch(/^[0-9a-f]{24}$/)
    expect(sessionId()).toBe(id)
    routes[ORIGIN] = () => json({})
    await httpJson('get', `${ORIGIN}/x`)
    expect(cookieOf()).toContain(`sessionid=${id}`)
  })

  it('absorbs Set-Cookie, honours deletions, and never lets one touch the session cookies', async () => {
    routes[`${ORIGIN}/a`] = () => {
      const res = json({})
      res.headers.append('set-cookie', 'ak_bmsc=one; Path=/')
      res.headers.append('set-cookie', 'browserid=b; Max-Age=3600')
      res.headers.append('set-cookie', 'steamCountry=BE; Expires=Wed, 01 Jan 2099 00:00:00 GMT')
      res.headers.append('set-cookie', 'steamLoginSecure=deleted; Max-Age=0')
      res.headers.append('set-cookie', 'sessionid=other')
      return res
    }
    routes[`${ORIGIN}/b`] = () => {
      const res = json({})
      res.headers.append('set-cookie', 'ak_bmsc=gone; Max-Age=0')
      res.headers.append('set-cookie', 'steamCountry=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT')
      return res
    }
    await httpJson('get', `${ORIGIN}/a`)
    await httpJson('get', `${ORIGIN}/b`)
    await httpJson('get', `${ORIGIN}/b`)
    const cookie = cookieOf()
    expect(cookie).toContain(LOGIN)
    expect(cookie).toContain('sessionid=abc')
    expect(cookie).toContain('browserid=b')
    expect(cookie).not.toContain('ak_bmsc')
    expect(cookie).not.toContain('steamCountry')
    expect(sessionId()).toBe('abc')
  })

  it('setCookies drops cookies absorbed by the previous session', async () => {
    routes[ORIGIN] = () => {
      const res = json({})
      res.headers.append('set-cookie', 'browserid=b')
      return res
    }
    await httpJson('get', `${ORIGIN}/x`)
    setCookies([LOGIN, 'sessionid=new'])
    await httpJson('get', `${ORIGIN}/x`)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(cookieOf(1)).toBe(`Steam_Language=english; timezoneOffset=0,0; ${LOGIN}; sessionid=new`)
  })
})

describe('httpJson', () => {
  it('sends a GET with query, Accept and the browser UA', async () => {
    routes[ORIGIN] = () => json({ ok: 1 })
    await expect(httpJson('get', `${ORIGIN}/market/mylistings/render/`, { qs: { start: 0, query: '' }, headers: { Referer: 'r' } })).resolves.toEqual({
      status: 200,
      body: { ok: 1 },
    })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url.href).toBe(`${ORIGIN}/market/mylistings/render/?start=0&query=`)
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', body: undefined })
    expect(headersOf()).toMatchObject({ Accept: 'application/json', Referer: 'r', 'User-Agent': expect.stringContaining('Chrome/128') })
    expect(headersOf().Origin).toBeUndefined()
  })

  it('sends a POST as a form with Origin', async () => {
    routes[ORIGIN] = () => json({ success: true })
    await httpJson('post', `${ORIGIN}/market/sellitem/`, { form: { sessionid: 'abc', price: '150' } })
    const init = fetchMock.mock.calls[0][1]
    expect(init.method).toBe('POST')
    expect(String(init.body)).toBe('sessionid=abc&price=150')
    expect(headersOf().Origin).toBe(ORIGIN)
  })

  it('refuses to send the session to another host', async () => {
    await expect(httpJson('get', 'https://evil.example/steal')).rejects.toThrow('Refusing to send the Steam session to evil.example')
    await expect(httpJson('get', 'http://steamcommunity.com/x')).rejects.toThrow('Refusing')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('backs off on a throttled GET and then resolves', async () => {
    let n = 0
    routes[ORIGIN] = () => (n++ === 0 ? new Response('', { status: 429 }) : json({ ok: 1 }))
    await expect(settle(httpJson('get', `${ORIGIN}/x`))).resolves.toEqual({ status: 200, body: { ok: 1 } })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('gives up on a GET after three retries', async () => {
    routes[ORIGIN] = () => new Response('', { status: 500 })
    await expect(settle(httpJson('get', `${ORIGIN}/x`))).rejects.toThrow('HTTP error 500')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it.each([403, 401])('never retries a %i', async (status) => {
    routes[ORIGIN] = () => json(null, status)
    await expect(httpJson('get', `${ORIGIN}/x`)).rejects.toMatchObject({ status, body: null })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a 2xx GET without a JSON object', async () => {
    routes[ORIGIN] = () => new Response('', { status: 200 })
    await expect(httpJson('get', `${ORIGIN}/x`)).rejects.toThrow('Malformed JSON response')
    routes[ORIGIN] = () => new Response('null', { status: 200 })
    await expect(httpJson('get', `${ORIGIN}/x`)).rejects.toThrow('Malformed JSON response')
  })

  it("resolves a refused POST with Steam's JSON, once, and rejects one without JSON, once", async () => {
    routes[ORIGIN] = () => json({ success: false, message: 'nope' }, 502)
    await expect(httpJson('post', `${ORIGIN}/market/sellitem/`)).resolves.toEqual({ status: 502, body: { success: false, message: 'nope' } })
    routes[ORIGIN] = () => new Response('<html/>', { status: 502 })
    await expect(httpJson('post', `${ORIGIN}/market/sellitem/`)).rejects.toThrow('HTTP error 502')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('resolves a 2xx POST without JSON as an empty body', async () => {
    routes[ORIGIN] = () => new Response('OK', { status: 200 })
    await expect(httpJson('post', `${ORIGIN}/market/removelisting/1/`)).resolves.toEqual({ status: 200, body: {} })
  })

  it('names the network error code', async () => {
    routes[ORIGIN] = () => {
      throw new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } })
    }
    await expect(httpJson('post', `${ORIGIN}/x`)).rejects.toThrow('fetch failed (ETIMEDOUT)')
    routes[ORIGIN] = () => {
      throw new Error('aborted')
    }
    await expect(httpJson('get', `${ORIGIN}/x`)).rejects.toThrow(/^aborted$/)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('redirects', () => {
  it('follows same-host GET redirects with the cookies', async () => {
    routes[`${ORIGIN}/a`] = () => redirect('/b', 301)
    routes[`${ORIGIN}/b`] = () => redirect(`${ORIGIN}/c?x=1`)
    routes[`${ORIGIN}/c`] = () => json({ ok: 1 })
    await expect(httpJson('get', `${ORIGIN}/a`)).resolves.toEqual({ status: 200, body: { ok: 1 } })
    expect(fetchMock.mock.calls.map(([u]) => u.href)).toEqual([`${ORIGIN}/a`, `${ORIGIN}/b`, `${ORIGIN}/c?x=1`])
    expect(cookieOf(2)).toContain(LOGIN)
  })

  it('stops after three hops', async () => {
    routes[ORIGIN] = (u) => redirect(`${u.pathname}x`)
    await expect(httpJson('get', `${ORIGIN}/a`)).rejects.toThrow('HTTP error 302')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('never follows a redirect off steamcommunity.com, or one on a POST', async () => {
    routes[ORIGIN] = () => redirect('https://store.steampowered.com/')
    await expect(httpJson('get', `${ORIGIN}/a`)).rejects.toThrow('HTTP error 302')
    routes[ORIGIN] = () => redirect(`${ORIGIN}/elsewhere`)
    await expect(httpJson('post', `${ORIGIN}/a`)).rejects.toThrow('HTTP error 302')
    routes[ORIGIN] = () => new Response(null, { status: 302 })
    await expect(httpJson('get', `${ORIGIN}/a`)).rejects.toThrow('HTTP error 302')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(expired).not.toHaveBeenCalled()
  })

  it.each([
    ['get', `${ORIGIN}/login/home/?goto=market`],
    ['post', '/login/home/'],
    ['get', 'https://login.steampowered.com/jwt/refresh'],
  ] as const)('reports a %s redirect to %s as a possibly expired session', async (method, location) => {
    routes[ORIGIN] = () => redirect(location)
    await expect(httpJson(method, `${ORIGIN}/market/x`)).rejects.toThrow('Not Logged In')
    expect(expired).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not take a path that merely contains /login for a login redirect', async () => {
    routes[ORIGIN] = () => redirect('https://store.steampowered.com/login/')
    await expect(httpJson('get', `${ORIGIN}/x`)).rejects.toThrow('HTTP error 302')
    routes[ORIGIN] = () => redirect(`${ORIGIN}/market/?from=/login`)
    routes[`${ORIGIN}/market/`] = () => json({ ok: 1 })
    await expect(httpJson('get', `${ORIGIN}/x`)).resolves.toMatchObject({ status: 200 })
    expect(expired).not.toHaveBeenCalled()
  })
})

describe('loggedIn', () => {
  it.each([
    [redirect(`${ORIGIN}/profiles/${ID}`), true],
    [redirect(`${ORIGIN}/id/someone/`), true],
    [redirect('/profiles/123'), true],
    [new Response('Family View', { status: 403 }), true],
    [redirect(`${ORIGIN}/login/home/?goto=%2Fmy`), false],
    [redirect('https://login.steampowered.com/'), false],
  ])('reads /my', async (res, expected) => {
    routes[`${ORIGIN}/my`] = () => res
    await expect(loggedIn()).resolves.toBe(expected)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
    expect(expired).not.toHaveBeenCalled()
  })

  it.each([
    [new Response('', { status: 429 }), 'HTTP error 429'],
    [new Response('', { status: 500 }), 'HTTP error 500'],
    [new Response('', { status: 200 }), 'HTTP error 200'],
    [redirect(`${ORIGIN}/`), 'HTTP error 302'],
    [redirect('https://store.steampowered.com/profiles/1'), 'HTTP error 302'],
    [new Response(null, { status: 302 }), 'HTTP error 302'],
  ])('throws on anything that is not a clear answer', async (res, message) => {
    routes[`${ORIGIN}/my`] = () => res
    await expect(loggedIn()).rejects.toThrow(message)
    expect(expired).not.toHaveBeenCalled()
  })
})

describe('inventoryContents', () => {
  const INV = `${ORIGIN}/inventory/${ID}/730/2`
  const desc = (classid: string, extra: Record<string, unknown> = {}) => ({ classid, instanceid: '0', name: `n${classid}`, ...extra })
  const asset = (assetid: string, classid: string, extra: Record<string, unknown> = {}) => ({ assetid, classid, instanceid: '0', ...extra })

  it('needs a session', async () => {
    clearCookies()
    await expect(inventoryContents('2')).rejects.toThrow('Not logged in to Steam')
  })

  it('pages with more_start_assetid (falling back to last_assetid), numbering pos across pages', async () => {
    const pages: Record<string, unknown> = {
      '': { success: 1, assets: [asset('1', 'a'), { currencyid: '9', classid: 'c' }], descriptions: [desc('a')], more_items: 1, more_start_assetid: 'm1', last_assetid: 'l1' },
      m1: { success: 1, assets: [asset('2', 'b')], descriptions: [desc('b')], more_items: true, last_assetid: 'l2' },
      l2: { success: 1, assets: [asset('3', 'a')], descriptions: [] },
    }
    routes[INV] = (u) => json(pages[u.searchParams.get('start_assetid') ?? ''])
    const items = await inventoryContents('2')
    expect(items.map((i) => [i.assetid, i.pos])).toEqual([
      ['1', 1],
      ['2', 3],
      ['3', 4],
    ])
    // Page 3 repeats no description: the one from page 1 still applies.
    expect(items[2].name).toBe('na')
    expect(fetchMock.mock.calls.map(([u]) => u.search)).toEqual(['?l=english&count=1000', '?l=english&count=1000&start_assetid=m1', '?l=english&count=1000&start_assetid=l2'])
    expect(headersOf().Referer).toBe(`${ORIGIN}/profiles/${ID}/inventory`)
  })

  it('merges descriptions (asset fields win, missing instanceid is 0) into the fields the app reads', async () => {
    routes[INV] = () =>
      json({
        success: true,
        assets: [{ assetid: '1', classid: 'a' }, asset('2', 'b', { instanceid: '7', name: 'from asset' }), asset('3', 'zzz')],
        descriptions: [
          { classid: 'a', name: 'A', market_hash_name: 'A (FT)', type: 'Rifle', icon_url: 'i', tradable: 1, marketable: 1, market_marketable_restriction: '7', tags: [{ internal_name: 't', localized_tag_name: 'Loc', name: 'raw', category: 'c' }, { internal_name: 'u', name: 'Raw', category: 'c' }], descriptions: [{ type: 'html', value: 'v' }], owner_descriptions: [{ value: 'o' }] },
          { classid: 'b', instanceid: '7', name: 'B', tradable: 0, marketable: 0 },
        ],
      })
    const [a, b, missing] = await inventoryContents('2')
    expect(a).toEqual({
      assetid: '1', pos: 1, name: 'A', market_hash_name: 'A (FT)', type: 'Rifle', icon_url: 'i', tradable: true, marketable: true,
      market_marketable_restriction: 7,
      tags: [{ internal_name: 't', name: 'Loc', category: 'c' }, { internal_name: 'u', name: 'Raw', category: 'c' }],
      descriptions: [{ type: 'html', value: 'v' }], owner_descriptions: [{ value: 'o' }],
    })
    expect(b).toMatchObject({ assetid: '2', name: 'from asset', tradable: false, marketable: false, market_marketable_restriction: 0, tags: [], descriptions: [] })
    expect(missing).toMatchObject({ assetid: '3', name: undefined, marketable: false })
  })

  it('reads an empty inventory as empty', async () => {
    routes[INV] = () => json({ success: 1, total_inventory_count: 0, assets: [], descriptions: [] })
    await expect(inventoryContents('2')).resolves.toEqual([])
    routes[INV] = () => json({ success: 1, total_inventory_count: 3 })
    await expect(inventoryContents('2')).resolves.toEqual([])
  })

  it.each([
    [{ success: false }, 'Malformed response'],
    [{ success: false, error: 'Bad' }, 'Bad'],
    [{ success: 1, assets: [] , Error: 'Old' }, 'Old'],
  ])('rejects a malformed page %j', async (body, message) => {
    routes[INV] = () => json(body)
    await expect(inventoryContents('2')).rejects.toThrow(message)
  })

  it("turns Steam's 500 error text into the message", async () => {
    routes[INV] = () => json({ error: 'Busy (16)' }, 500)
    await expect(inventoryContents('2')).rejects.toThrow(/^Busy$/)
    routes[INV] = () => json({ error: 'Plain' }, 500)
    await expect(inventoryContents('2')).rejects.toThrow(/^Plain$/)
    routes[INV] = () => json({}, 500)
    await expect(inventoryContents('2')).rejects.toThrow('HTTP error 500')
  })

  it('reports 403 + null as a possibly expired session, without retrying', async () => {
    routes[INV] = () => json(null, 403)
    await expect(inventoryContents('2', 3)).rejects.toThrow('Not Logged In')
    expect(expired).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not take a 403 with a body for an expired session', async () => {
    routes[INV] = () => json({ error: 'x' }, 403)
    await expect(inventoryContents('2')).rejects.toThrow('HTTP error 403')
    expect(expired).not.toHaveBeenCalled()
  })

  it('retries only when asked to', async () => {
    routes[INV] = () => new Response('', { status: 429 })
    await expect(inventoryContents('2')).rejects.toThrow('HTTP error 429')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(settle(inventoryContents('2', 3))).rejects.toThrow('HTTP error 429')
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('throws instead of returning a partial list when paging goes wrong', async () => {
    const page = (next: Record<string, unknown>) => ({ success: 1, assets: [asset('1', 'a')], descriptions: [desc('a')], more_items: 1, ...next })
    routes[INV] = () => json(page({ last_assetid: 'same' }))
    await expect(inventoryContents('2')).rejects.toThrow('Inventory paging stalled')
    routes[INV] = () => json(page({}))
    await expect(inventoryContents('2')).rejects.toThrow('Inventory paging stalled')
    let n = 0
    routes[INV] = () => json(page({ last_assetid: `t${n++}` }))
    fetchMock.mockClear()
    await expect(inventoryContents('2')).rejects.toThrow('Inventory paging stalled')
    expect(fetchMock).toHaveBeenCalledTimes(50)
    routes[INV] = (u) => json(u.searchParams.get('start_assetid') ? { success: 1 } : page({ last_assetid: 'x' }))
    await expect(inventoryContents('2')).rejects.toThrow('Malformed response')
  })
})
