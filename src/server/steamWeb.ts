// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// The Steam Community web session: a cookie jar fed by steam-session's web
// cookies, and the few steamcommunity.com requests the app makes with it
// (market POSTs, own inventory, listings, the /my probe). Native fetch only.

import { randomBytes } from 'node:crypto'
import type { AssetPropertyEntry } from './floats'

// One browser for login, prices and the session.
export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36'

const ORIGIN = 'https://steamcommunity.com'
const HOST = 'steamcommunity.com'
// Set by setCookies only: a Set-Cookie deletion of these must not log the
// requests out while steamId() still says logged in.
const PINNED = new Set(['steamLoginSecure', 'steamLogin', 'sessionid'])

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`HTTP error ${status}`)
  }
}

const jar = new Map<string, string>()
let steamid: string | null = null
let onExpired: () => void = () => {}

function resetJar(): void {
  jar.clear()
  jar.set('Steam_Language', 'english')
  // Asks Steam to render times (e.g. "Tradable/Marketable After …") in UTC.
  jar.set('timezoneOffset', '0,0')
}
resetJar()

function splitCookie(cookie: string): [string, string] | null {
  const pair = cookie.split(';')[0].trim()
  const eq = pair.indexOf('=')
  return eq > 0 ? [pair.slice(0, eq), pair.slice(eq + 1)] : null
}

/** Replaces the session. Accepts bare `name=value` and `Set-Cookie`-style strings; values are kept verbatim. */
export function setCookies(cookies: string[]): void {
  const pairs = cookies.map(splitCookie).filter((p): p is [string, string] => p !== null)
  let id: string | null = null
  for (const [name, value] of pairs) {
    if (name !== 'steamLogin' && name !== 'steamLoginSecure') continue
    const m = /^(\d+)/.exec(value)
    if (!m) throw new Error(`Malformed ${name} cookie`)
    id = m[1]
  }
  resetJar()
  for (const [name, value] of pairs) jar.set(name, value)
  steamid = id
}

export function clearCookies(): void {
  resetJar()
  steamid = null
}

export function steamId(): string | null {
  return steamid
}

export function sessionId(): string {
  let id = jar.get('sessionid')
  if (!id) {
    id = randomBytes(12).toString('hex')
    jar.set('sessionid', id)
  }
  return id
}

/** Called when a response says the session may be gone; the caller confirms with loggedIn(). */
export function onSessionExpired(fn: () => void): void {
  onExpired = fn
}

function absorb(res: Response): void {
  for (const header of res.headers.getSetCookie()) {
    const pair = splitCookie(header)
    if (!pair || PINNED.has(pair[0])) continue
    const maxAge = /;\s*max-age=(-?\d+)/i.exec(header)
    const expires = /;\s*expires=([^;]+)/i.exec(header)
    const gone = maxAge ? Number(maxAge[1]) <= 0 : expires ? Date.parse(expires[1]) <= Date.now() : false
    if (gone) jar.delete(pair[0])
    else jar.set(pair[0], pair[1])
  }
}

function isLoginRedirect(location: URL): boolean {
  return (location.hostname === HOST && location.pathname.startsWith('/login')) || location.hostname === 'login.steampowered.com'
}

// The only place a request with the session cookies leaves the process.
async function rawFetch(method: 'GET' | 'POST', url: URL, headers: Record<string, string>, body?: URLSearchParams): Promise<Response> {
  if (url.protocol !== 'https:' || url.hostname !== HOST) throw new Error(`Refusing to send the Steam session to ${url.host}`)
  const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: { 'User-Agent': BROWSER_UA, ...headers, Cookie: cookie },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(50_000),
    })
  } catch (err) {
    const code = ((err as Error).cause as { code?: string } | undefined)?.code
    throw new Error(code ? `${(err as Error).message} (${code})` : (err as Error).message, { cause: err })
  }
  absorb(res)
  return res
}

// Follows same-host GET redirects (at most 3); a login redirect reports the
// session as possibly expired; any other redirect is refused.
async function send(method: 'GET' | 'POST', url: URL, headers: Record<string, string>, body?: URLSearchParams): Promise<Response> {
  for (let hop = 0; ; hop++) {
    const res = await rawFetch(method, url, headers, body)
    if (res.status < 300 || res.status > 399) return res
    void res.body?.cancel()
    const location = res.headers.get('location')
    const next = location ? new URL(location, url) : null
    if (next && isLoginRedirect(next)) {
      onExpired()
      throw new Error('Not Logged In')
    }
    if (method !== 'GET' || !next || next.hostname !== HOST || hop >= 3) throw new HttpError(res.status, undefined)
    url = next
  }
}

/** GET /my: true when it redirects to a profile (or 403, Family View), false on a login redirect; anything else throws. */
export async function loggedIn(): Promise<boolean> {
  const url = new URL(`${ORIGIN}/my`)
  const res = await rawFetch('GET', url, {})
  void res.body?.cancel()
  if (res.status === 403) return true
  const location = res.headers.get('location')
  if (res.status === 302 && location) {
    const next = new URL(location, url)
    if (next.hostname === HOST && /^\/(id|profiles)\/[^/]+/.test(next.pathname)) return true
    if (isLoginRedirect(next)) return false
  }
  throw new HttpError(res.status, undefined)
}

export interface JsonResponse {
  status: number
  body: Record<string, unknown>
}

export interface RequestOptions {
  qs?: Record<string, string | number>
  form?: Record<string, string>
  headers?: Record<string, string>
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function httpJson(method: 'get' | 'post', uri: string, opts: RequestOptions = {}, retries = 3): Promise<JsonResponse> {
  const url = new URL(uri)
  for (const [k, v] of Object.entries(opts.qs ?? {})) url.searchParams.set(k, String(v))
  const post = method === 'post'
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers }
  if (post) headers.Origin = ORIGIN
  for (let attempt = 0; ; attempt++) {
    const res = await send(post ? 'POST' : 'GET', url, headers, post ? new URLSearchParams(opts.form) : undefined)
    const text = await res.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
    const json = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
    if (res.ok) {
      if (json) return { status: res.status, body: json }
      // The POST went through; a cancel that succeeded must not throw out of relist.
      if (post) return { status: res.status, body: {} }
      throw new Error('Malformed JSON response')
    }
    if (post) {
      // Sell/cancel are not idempotent: never retry them (no double-sell).
      // Steam refuses them with a non-2xx status and a JSON { success: false,
      // message }: hand that back so the caller can show Steam's own reason.
      if (json) return { status: res.status, body: json }
      throw new HttpError(res.status, body)
    }
    // Steam reports pacing as 429, or as 400/500 with an empty body; back off
    // on 4xx/5xx. Never on 401/403: signed out, which waiting won't change.
    if (attempt >= retries || res.status === 401 || res.status === 403) throw new HttpError(res.status, body)
    await sleep(1000 * 2 ** attempt)
  }
}

// Pure decoder for one page of the logged-in inventory JSON when it is being
// paged for asset_properties — extracted so the paging decision is
// unit-testable. Steam reports "there are more pages" as more_items=1|true
// with the next chunk anchored at more_start_assetid (legacy fallback:
// last_assetid). Returns the asset_properties entries plus the continuation
// token (or null when the page is terminal or the fetch failed).
export function nextPropertiesPage(body: Record<string, unknown>): {
  entries: AssetPropertyEntry[]
  next: string | null
} {
  if (body.success !== 1 && body.success !== true) return { entries: [], next: null }
  const entries = (body.asset_properties as AssetPropertyEntry[] | undefined) ?? []
  const more = body.more_items === true || body.more_items === 1
  if (!more) return { entries, next: null }
  const next =
    typeof body.more_start_assetid === 'string' && body.more_start_assetid
      ? body.more_start_assetid
      : typeof body.last_assetid === 'string' && body.last_assetid
        ? body.last_assetid
        : null
  return { entries, next }
}

/** The fields of a Steam inventory item the app reads. */
export interface SteamItem {
  assetid: string
  pos: number
  name?: string
  market_hash_name?: string
  type?: string
  icon_url?: string
  tradable: boolean
  marketable: boolean
  market_marketable_restriction: number
  tags: Array<{ internal_name: string; name: string; category: string }>
  descriptions: Array<{ type: string | number; value: string; color?: string }>
  owner_descriptions?: Array<{ value?: string }>
}

type Raw = Record<string, unknown>
type RawTag = { internal_name: string; name?: string; localized_tag_name?: string; category: string }

function toItem(asset: Raw, description: Raw, pos: number): SteamItem {
  const m = { ...description, ...asset } // asset fields win, as in steamcommunity's CEconItem
  return {
    assetid: String(m.id || m.assetid),
    pos,
    name: m.name as string | undefined,
    market_hash_name: m.market_hash_name as string | undefined,
    type: m.type as string | undefined,
    icon_url: m.icon_url as string | undefined,
    tradable: !!m.tradable,
    marketable: !!m.marketable,
    market_marketable_restriction: m.market_marketable_restriction ? parseInt(String(m.market_marketable_restriction), 10) : 0,
    tags: ((m.tags as RawTag[] | undefined) ?? []).map((t) => ({
      internal_name: t.internal_name,
      name: (t.localized_tag_name || t.name) as string,
      category: t.category,
    })),
    descriptions: (m.descriptions as SteamItem['descriptions'] | undefined) ?? [],
    owner_descriptions: m.owner_descriptions as SteamItem['owner_descriptions'],
  }
}

const MAX_INVENTORY_PAGES = 50

/**
 * The logged-in user's CS2 inventory in one context. Throws rather than return
 * a partial list: getInventory prunes every item it did not see.
 */
export async function inventoryContents(contextid: string, retries = 0): Promise<SteamItem[]> {
  const id = steamid
  if (!id) throw new Error('Not logged in to Steam')
  const items: SteamItem[] = []
  const seen = new Set<string>()
  let start: string | null = null
  let pos = 1
  // Across pages: a later page need not repeat a description (as the library's lookup did).
  const descriptions = new Map<string, Raw>()
  for (let page = 0; page < MAX_INVENTORY_PAGES; page++) {
    let body: Raw
    try {
      ;({ body } = await httpJson(
        'get',
        `${ORIGIN}/inventory/${id}/730/${contextid}`,
        { qs: { l: 'english', count: 1000, ...(start ? { start_assetid: start } : {}) }, headers: { Referer: `${ORIGIN}/profiles/${id}/inventory` } },
        retries,
      ))
    } catch (err) {
      // Our own inventory is never private, so 403 + null means the session is gone.
      if (err instanceof HttpError && err.status === 403 && err.body === null) {
        onExpired()
        throw new Error('Not Logged In', { cause: err })
      }
      const steamError = err instanceof HttpError && err.status === 500 ? (err.body as Raw | undefined)?.error : undefined
      if (typeof steamError === 'string') throw new Error(/^(.+) \(\d+\)$/.exec(steamError)?.[1] ?? steamError, { cause: err })
      throw err
    }
    // An empty CS2 inventory comes back without assets.
    if (body.success && (body.total_inventory_count === 0 || !body.assets) && page === 0) return []
    if (!body.success || !Array.isArray(body.assets) || !Array.isArray(body.descriptions)) {
      throw new Error(String(body.error ?? body.Error ?? 'Malformed response'))
    }
    for (const d of body.descriptions as Raw[]) descriptions.set(`${d.classid}_${d.instanceid || '0'}`, d)
    for (const asset of body.assets as Raw[]) {
      const p = pos++
      if (asset.currencyid) continue
      items.push(toItem(asset, descriptions.get(`${asset.classid}_${asset.instanceid || '0'}`) ?? {}, p))
    }
    if (!body.more_items) return items
    const { next } = nextPropertiesPage(body)
    if (!next || seen.has(next)) break
    seen.add(next)
    start = next
  }
  throw new Error('Inventory paging stalled')
}
