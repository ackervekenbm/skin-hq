// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { EAuthSessionGuardType, EAuthTokenPlatformType, LoginSession } from 'steam-session'
import type { StartSessionResponse } from 'steam-session/dist/interfaces-external'
import { checkGoneListings, clearSession, getItem, listItems, loadSession, pruneItemsExcept, saveSession, upsertItems } from './db'
import { decodeOrderbook } from './orderbook'
import { attachedFromDescriptions, inspectFromProperties, type OwnItemFloat } from './floats'
import { unlockDate } from './locks'
import * as steamWeb from './steamWeb'
import type { SteamItem } from './steamWeb'
import { sleep } from './sleep'

export const APPID = 730
export const CONTEXTID = '2'
// Steam currency codes: 1 = USD, 3 = EUR. The account sells in EUR and the
// whole UI prices in euros, so query Steam in EUR by default.
export const CURRENCY_EUR = 3

export type SessionProbeState = 'valid' | 'dead' | 'throttled' | 'unknown'

// TTL for a cached session-validity probe. The probe is a single cheap GET to
// https://steamcommunity.com/my (302 → profile when the session is valid, 302
// → /login when Steam rejected it, 4xx/5xx/network when the account/IP is
// throttled). It is also always re-run at the start of a sync, so this only
// sets how quickly a *silently rejected* session resolves on its own while the
// app idles.
const PROBE_TTL_MS = Number(process.env.SKINHQ_PROBE_TTL_MS || 10 * 60_000)
const PROBE_TIMEOUT_MS = 10_000
const RENEW_TIMEOUT_MS = 20_000

let sessionProbe: SessionProbeState = 'unknown'
let sessionProbeAt = 0
let probeInFlight: Promise<SessionProbeState> | null = null

// Classifies the outcome of steamWeb.loggedIn().
// Only a definitive rejection resolves to 'dead'; throttling and unexpected
// outcomes never clear a session.
export function classifyProbe(err: Error | null, loggedIn: boolean | null): SessionProbeState {
  if (!err) return loggedIn === true ? 'valid' : 'dead'
  if (/\b429\b/.test(err.message) || /HTTP error (400|5\d\d)/.test(err.message)) return 'throttled'
  return 'unknown'
}

function sessionProbeInfo(): { state: SessionProbeState; checkedAt: string | null } {
  return { state: sessionProbe, checkedAt: sessionProbeAt > 0 ? new Date(sessionProbeAt).toISOString() : null }
}

export function resetSessionProbe(): void {
  sessionProbe = 'unknown'
  sessionProbeAt = 0
}

function invalidateSession(reason: string): void {
  console.warn(`[steam] ${reason}; clearing stored session — sign in again`)
  clearSession()
  steamWeb.clearCookies()
  sessionProbe = 'dead'
  sessionProbeAt = Date.now()
}

// A login redirect or a 403 on our own inventory only says the session *may*
// be gone; the probe confirms before anything is cleared.
steamWeb.onSessionExpired(() => {
  void probeSessionNow()
})

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('probe timed out')), ms)
    timer.unref()
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

function probeSessionOnce(): Promise<SessionProbeState> {
  if (!steamWeb.steamId()) return Promise.resolve('unknown')
  return withTimeout(
    steamWeb.loggedIn().then(
      (loggedIn) => classifyProbe(null, loggedIn),
      (err: Error) => classifyProbe(err, null),
    ),
    PROBE_TIMEOUT_MS,
  )
}

async function runProbe(): Promise<SessionProbeState> {
  let state = await probeSessionOnce().catch(() => 'unknown' as SessionProbeState)
  // The renewal's HTTP client has no time limit of its own; a hung call must not hold every later probe.
  if (state === 'dead' && steamWeb.steamId()) state = await withTimeout(renewOrClear(), RENEW_TIMEOUT_MS).catch(() => 'unknown' as const)
  // Signed out meanwhile: nothing left to report on (a session Steam rejected is already marked dead).
  if (!steamWeb.steamId()) return state
  sessionProbe = state
  sessionProbeAt = Date.now()
  return state
}

// The web cookies' access token lasts about a day; the refresh token from the
// sign-in lasts months and mints new cookies without a password or Steam Guard.
// The session is cleared only when there is no token or Steam refuses it.
async function renewOrClear(): Promise<SessionProbeState> {
  const stored = loadSession()
  // A sign-out or a new sign-in while Steam was answering wins over this renewal.
  const overtaken = (): boolean => loadSession()?.refreshToken !== stored?.refreshToken
  if (stored?.refreshToken) {
    try {
      const session = new LoginSession(EAuthTokenPlatformType.MobileApp, { userAgent: steamWeb.BROWSER_UA })
      session.refreshToken = stored.refreshToken
      try {
        // A renewed refresh token voids the old one, so it is saved right away.
        await session.renewRefreshToken()
      } catch (err) {
        // Neither an eresult nor an HTTP 4xx (429 aside): Steam never answered (network,
        // outage), so keep the session for the next probe.
        const { eresult, code } = err as { eresult?: unknown; code?: unknown }
        const refused = typeof code === 'number' && code >= 400 && code < 500 && code !== 429
        if (typeof eresult !== 'number' && !refused) {
          console.warn('[steam] Could not renew the session, will retry', (err as Error).message)
          return 'unknown'
        }
        throw err
      }
      const cookies = await session.getWebCookies()
      if (overtaken()) return sessionProbe
      steamWeb.setCookies(cookies)
      saveSession({ ...stored, cookies, refreshToken: session.refreshToken })
      console.info('[steam] Renewed the web session from the refresh token')
      return 'valid'
    } catch (err) {
      console.warn('[steam] Steam refused the refresh token', (err as Error).message)
    }
  }
  if (overtaken()) return sessionProbe
  invalidateSession('Steam rejected the stored session')
  return 'dead'
}

// Force a fresh session-validity probe: at the start of every sync, on boot
// with a restored session, and on sync failures that smell like a dead
// session. Deduplicated while one is in flight.
export function probeSessionNow(): Promise<SessionProbeState> {
  if (probeInFlight) return probeInFlight
  probeInFlight = runProbe().finally(() => {
    probeInFlight = null
  })
  return probeInFlight
}

// Rate-limit-friendly entry point for /api/auth/status: reuse the cached
// result until it goes stale, so status polling never hammers Steam.
export function ensureSessionProbe(): Promise<SessionProbeState> {
  if (!steamWeb.steamId()) return Promise.resolve('unknown')
  if (probeInFlight) return probeInFlight
  if (Date.now() - sessionProbeAt < PROBE_TTL_MS) return Promise.resolve(sessionProbe)
  return probeSessionNow()
}

function scheduleProbe(delayMs: number): void {
  const timer = setTimeout(() => {
    void probeSessionNow()
  }, delayMs)
  timer.unref()
}

restoreSession()

function restoreSession(): void {
  const stored = loadSession()
  if (!stored) return
  try {
    steamWeb.setCookies(stored.cookies)
    console.info(`[steam] Restored stored session for ${stored.accountName}`)
    // A stored session may already have been silently rejected by Steam;
    // probe shortly after boot so the app lands in the right state on its own.
    scheduleProbe(5000)
  } catch (err) {
    console.warn('[steam] Stored session failed to restore, clearing', (err as Error).message)
    clearSession()
  }
}

export interface AuthStatus {
  loggedIn: boolean
  steamid: string | null
  accountName?: string | null
  pendingLogin?: LoginGuard | null
  session: { state: SessionProbeState; checkedAt: string | null }
}

export type LoginGuard = 'approval' | 'email' | 'mobile'

export type LoginStep =
  | { status: 'ok'; loggedIn: true; steamid: string }
  | { status: 'awaiting'; guard: LoginGuard; emaildomain?: string }

interface PendingLogin {
  session: LoginSession
  accountName: string
  guard: LoginGuard | null
  completed: Promise<void>
}

let pendingLogin: PendingLogin | null = null

export function authStatus(): AuthStatus {
  return {
    loggedIn: !!steamWeb.steamId(),
    steamid: steamWeb.steamId(),
    accountName: steamWeb.steamId() ? (loadSession()?.accountName ?? null) : null,
    pendingLogin: pendingLogin?.guard ?? null,
    session: sessionProbeInfo(),
  }
}

function clearPendingLogin(session: LoginSession): void {
  if (pendingLogin && pendingLogin.session === session) pendingLogin = null
}

function finishLogin(session: LoginSession, accountName: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    session.once('authenticated', () => {
      clearPendingLogin(session)
      void (async () => {
        try {
          const cookies = await session.getWebCookies()
          steamWeb.setCookies(cookies)
          // A freshly issued session is valid by construction.
          sessionProbe = 'valid'
          sessionProbeAt = Date.now()
          const steamid = steamWeb.steamId() ?? ''
          saveSession({ accountName, steamid, cookies, refreshToken: session.refreshToken })
          resolve()
        } catch (err) {
          reject(err)
        }
      })()
    })
    session.once('timeout', () => {
      clearPendingLogin(session)
      reject(new Error('Login timed out — start again'))
    })
    session.once('error', (err: Error) => {
      clearPendingLogin(session)
      reject(err)
    })
  })
}

function waitForGuard(session: LoginSession, accountName: string, guard: LoginGuard, completed = finishLogin(session, accountName)): LoginStep {
  pendingLogin = { session, accountName, guard, completed }
  completed.catch(() => {})
  return { status: 'awaiting', guard }
}

export async function login(accountName: string, password: string): Promise<LoginStep> {
  if (pendingLogin) {
    try {
      pendingLogin.session.cancelLoginAttempt()
    } catch {
      /* already settled */
    }
    clearPendingLogin(pendingLogin.session)
  }

  const session = new LoginSession(EAuthTokenPlatformType.MobileApp, { userAgent: steamWeb.BROWSER_UA })
  session.on('error', () => {
    // Required sink; typed failures also surface through finishLogin's handler
  })

  const start: StartSessionResponse = await session.startWithCredentials({ accountName, password })

  if (!start.actionRequired) {
    await finishLogin(session, accountName)
    return { status: 'ok', loggedIn: true, steamid: steamWeb.steamId() ?? '' }
  }

  const valid = start.validActions ?? []
  const guardTypes = new Set(valid.map((a) => a.type))

  if (guardTypes.has(EAuthSessionGuardType.DeviceConfirmation) || guardTypes.has(EAuthSessionGuardType.EmailConfirmation)) {
    // Steam pushes a confirmation to the phone / email; poll until approved.
    return waitForGuard(session, accountName, 'approval')
  }

  const email = valid.find((a) => a.type === EAuthSessionGuardType.EmailCode)
  if (email) {
    waitForGuard(session, accountName, 'email')
    return { status: 'awaiting', guard: 'email', emaildomain: email.detail }
  }

  if (guardTypes.has(EAuthSessionGuardType.DeviceCode)) {
    return waitForGuard(session, accountName, 'mobile')
  }

  return waitForGuard(session, accountName, 'approval')
}

export async function submitGuardCode(code: string): Promise<AuthStatus> {
  if (!pendingLogin) throw new Error('No login in progress — sign in again')
  if (pendingLogin.guard === 'approval') throw new Error('Waiting for approval on your phone — no code needed')
  await pendingLogin.session.submitSteamGuardCode(code)
  await pendingLogin.completed
  return authStatus()
}

export function cancelPendingLogin(): void {
  if (pendingLogin) {
    try {
      pendingLogin.session.cancelLoginAttempt()
    } catch {
      /* noop */
    }
    clearPendingLogin(pendingLogin.session)
  }
}

export function logout(): AuthStatus {
  cancelPendingLogin()
  clearSession()
  steamWeb.clearCookies()
  resetSessionProbe()
  return { loggedIn: false, steamid: null, session: sessionProbeInfo() }
}

export const currentSteamId = (): string | null => steamWeb.steamId()

function requireSession(): void {
  if (!steamWeb.steamId()) throw new Error('Not logged in to Steam')
}

export interface InventoryItem {
  assetid: string
  contextid: string
  name: string
  market_hash_name: string
  type: string
  icon_url: string
  tradable: boolean
  marketable: boolean
  marketable_restriction?: string | number
  pos: number
  tags?: Array<{ internal_name: string; name: string; category: string }>
  descriptions?: Array<{ type: string | number; value: string; color?: string }>
  own_float?: number
  own_seed?: number
  own_stickers?: string | null
  /** When a temporarily locked item becomes sellable (see locks.ts). */
  unlocks_at?: string | null
}

// Which of `assetids` are still sitting in the active inventory context, and is
// Steam still offering them for sale? This is the signal that separates "Steam
// is holding the sell pending a mobile approval" from "the sell never happened
// (rejected in the app, or the confirmation expired)": an asset Steam is still
// happy to sell has not been committed to the market. One request, context 2
// only, so it is cheap enough to poll while a pending sell is outstanding.
export async function activeSellability(assetids: string[]): Promise<Map<string, boolean>> {
  const wanted = new Set(assetids)
  const result = new Map<string, boolean>()
  if (wanted.size === 0) return result
  requireSession()
  const items = await steamWeb.inventoryContents(CONTEXTID)
  for (const item of items) {
    if (wanted.has(item.assetid)) result.set(item.assetid, !!item.marketable)
  }
  return result
}

function mapItem(item: SteamItem, contextid: string): InventoryItem {
  return {
    assetid: item.assetid,
    contextid,
    name: item.name ?? item.market_hash_name ?? 'Unknown',
    market_hash_name: item.market_hash_name ?? '',
    type: item.type ?? '',
    icon_url: item.icon_url ?? '',
    tradable: !!item.tradable,
    marketable: !!item.marketable,
    marketable_restriction: item.market_marketable_restriction,
    pos: item.pos,
    tags: (item.tags ?? []).map((t) => ({ internal_name: String(t.internal_name ?? ''), name: String(t.name ?? ''), category: String(t.category ?? '') })),
    descriptions: (item.descriptions ?? []).map((d) => ({ type: d.type, value: String(d.value ?? ''), color: d.color })),
    unlocks_at: unlockDate(item),
  }
}

// An empty answer while items are still stored in that context is often a Steam
// hiccup or a briefly private inventory, so read once more before it may prune
// them (#132). A second empty answer is trusted: everything really left.
async function readContext(contextid: string): Promise<SteamItem[]> {
  const items = await steamWeb.inventoryContents(contextid, 3)
  if (items.length > 0 || !listItems().some((r) => r.contextid === contextid)) return items
  console.warn(`[inventory] context ${contextid} came back empty while items are stored there, reading it again`)
  // Long enough that Steam doesn't just serve the same cached empty answer again.
  await sleep(3000)
  return steamWeb.inventoryContents(contextid, 3)
}

let fullReadAt: string | null = null

/** When the last inventory read that saw both contexts finished (ISO), or null this process. */
export function lastFullInventoryRead(): string | null {
  return fullReadAt
}

// What refreshInventoryContexts read since the running getInventory started, which takes seconds: newer than what that has.
const refreshed = new Map<string, InventoryItem>()

export async function getInventory(): Promise<{ items: InventoryItem[]; total: number }> {
  requireSession()
  refreshed.clear()
  const startedAt = new Date().toISOString()
  const owner = steamWeb.steamId()
  const byId = new Map<string, InventoryItem>()

  const inv2 = await readContext(CONTEXTID)
  for (const item of inv2) byId.set(item.assetid, mapItem(item, CONTEXTID))

  let sawEverything = false
  try {
    // Context 16 (currently listed/on-market items) is an enhancement — a
    // transient failure here must not fail the whole inventory sync.
    const inv16 = await readContext('16')
    for (const item of inv16) if (!byId.has(item.assetid)) byId.set(item.assetid, mapItem(item, '16'))
    sawEverything = true
  } catch (err) {
    console.warn('[inventory] context 16 (listed items) fetch failed, continuing with context 2 only:', (err as Error).message)
  }

  await attachOwnFloats(byId)

  // A listing cancelled meanwhile put its item back: saving the older answer would hide it, or drop it when neither read saw it.
  for (const [assetid, now] of refreshed) {
    const item = byId.get(assetid)
    if (item) Object.assign(item, { contextid: now.contextid, marketable: now.marketable, marketable_restriction: now.marketable_restriction })
    else byId.set(assetid, now)
  }
  const items = [...byId.values()]
  persistItems(items)
  // Only a read that saw both contexts knows what left (empty answers were
  // confirmed by readContext).
  if (sawEverything) {
    try {
      // Not after a sign-out or another account: that inventory says nothing about these listings.
      if (owner && steamWeb.steamId() === owner) checkGoneListings(startedAt, owner, items.map((i) => i.assetid))
    } catch (err) {
      console.warn('[inventory] could not check the listings that are gone:', (err as Error).message)
    }
    const pruned = pruneItemsExcept(items.map((i) => i.assetid))
    if (pruned > 0) console.info(`[inventory] removed ${pruned} item(s) no longer in the inventory`)
    fullReadAt = new Date().toISOString()
  }
  return { items, total: items.length }
}

/**
 * Re-read both inventory contexts and persist just the context/marketable
 * changes, without the expensive asset_properties (float) pass.
 *
 * Listing or cancelling moves an asset between context 2 (active) and context 16
 * (on the market), and Steam flips `marketable` with it. Our cached row only
 * catches up on a full sync, so in the meantime the grid either keeps offering a
 * sold item or hides one that just came back. Two requests is cheap enough to
 * run right after a market action.
 */
export async function refreshInventoryContexts(): Promise<{ total: number }> {
  requireSession()
  const byId = new Map<string, InventoryItem>()
  for (const contextid of [CONTEXTID, '16']) {
    try {
      for (const item of await steamWeb.inventoryContents(contextid)) {
        if (!byId.has(item.assetid)) byId.set(item.assetid, mapItem(item, contextid))
      }
    } catch (err) {
      console.warn(`[inventory] context ${contextid} refresh failed:`, (err as Error).message)
    }
  }
  for (const [assetid, item] of byId) refreshed.set(assetid, item)
  const items = [...byId.values()]
  // Persist the context/marketable fields only, and only for assets that moved,
  // so this can never clear stored own-item floats (see upsertItems' COALESCE).
  const moved = items.filter((i) => {
    const row = getItem(i.assetid)
    return row == null || row.contextid !== i.contextid || row.marketable !== (i.marketable ? 1 : 0)
  })
  if (moved.length > 0) persistItems(moved)
  console.info(`[inventory] context refresh: ${items.length} assets, ${moved.length} moved`)
  return { total: items.length }
}

// The CS2 inventory JSON exposes per-asset "asset_properties" whose
// "propertyid 6" ("Item Certificate") is the self-encoded inspect-link hex;
// floats.ts decodes it offline. This is the expensive half of an inventory read
// and is skipped by refreshInventoryContexts(). A failure must not fail the
// inventory sync — best-effort.
async function attachOwnFloats(byId: Map<string, InventoryItem>): Promise<void> {
  try {
    const props = await fetchOwnAssetProperties()
    for (const info of props.values()) {
      const item = byId.get(info.assetid)
      if (!item) continue
      attachNames(info, item.descriptions)
      item.own_float = info.float_value
      item.own_seed = info.paint_seed
      // Always a payload once the certificate was read, empty lists included:
      // null means "not read" to upsertItems, which then keeps the old stickers,
      // so a scraped-off sticker or removed charm would never clear.
      item.own_stickers = JSON.stringify({ stickers: info.stickers, keychains: info.keychains })
    }
  } catch (err) {
    console.warn('[inventory] own-item floats unavailable (best-effort):', (err as Error).message)
  }
}

// Steam's description blocks name applied stickers ("Sticker: ...") and the
// mounted charm ("Charm: ...") and carry their icon <img>; match them
// positionally onto the decoded sticker/keychain entries so the grid can
// render names/images offline.
function attachNames(info: OwnItemFloat, descriptions: InventoryItem['descriptions']): void {
  const { stickers, keychain } = attachedFromDescriptions(descriptions)
  info.stickers.forEach((s, i) => {
    const ref = stickers[i]
    s.name = ref?.name ?? null
    s.image = ref?.image ?? null
  })
  if (info.keychains.length > 0) {
    info.keychains[0].name = keychain?.name ?? null
    info.keychains[0].image = keychain?.image ?? null
  }
}

// Pages through the logged-in CS2 inventory JSON capturing asset_properties.
// Uses the cookie-jar transport (steamWeb.httpJson) so Steam rate-limits apply your
// session; sequential with a small delay between pages. Both the active
// (context 2) and listed (context 16) inventories are covered — fits a
// best-effort pass: a failure on one context still yields the other.
async function fetchOwnAssetProperties(): Promise<Map<string, OwnItemFloat>> {
  const result = new Map<string, OwnItemFloat>()
  const steamid = steamWeb.steamId() as string
  for (const contextid of [CONTEXTID, '16']) {
    try {
      await collectContextProps(steamid, contextid, result)
    } catch (err) {
      console.warn(`[inventory] float properties unavailable for context ${contextid}:`, (err as Error).message)
    }
  }
  return result
}

async function collectContextProps(steamid64: string, contextid: string, into: Map<string, OwnItemFloat>): Promise<void> {
  // Steam's asset_properties endpoint is sessions-unfriendly: count=500 trips
  // its throttle (observed as HTTP 500) which then bleeds into the market
  // endpoints for that session. Use count=100 and pause between pages so
  // normal market access keeps working. Inventories over 100 assets must be
  // paged — a single request silently drops own-float/sticker/charm data for
  // the tail (e.g. StatTrak items sorted after the first 100).
  const base = `https://steamcommunity.com/inventory/${steamid64}/730/${contextid}?l=english`
  let startAssetid: string | undefined
  for (let page = 0; page < 50; page++) {
    const url = startAssetid ? `${base}&count=100&start_assetid=${startAssetid}` : `${base}&count=100`
    const resp = await steamWeb.httpJson('get', url)
    const { entries, next } = steamWeb.nextPropertiesPage(resp.body)
    for (const entry of entries) {
      const info = inspectFromProperties(entry)
      if (info) into.set(info.assetid, info)
    }
    if (!next || next === startAssetid) break
    startAssetid = next
    await sleep(700)
  }
  // Pause before the next context (context 2 then 16) as well.
  await sleep(700)
}

function persistItems(items: InventoryItem[]): void {
  upsertItems(
    items.map((i) => ({
      assetid: i.assetid,
      appid: APPID,
      contextid: i.contextid ?? CONTEXTID,
      market_hash_name: i.market_hash_name,
      name: i.name,
      type: i.type,
      icon_url: i.icon_url,
      tradable: i.tradable ? 1 : 0,
      marketable: i.marketable ? 1 : 0,
      raw: JSON.stringify(i),
      own_float: i.own_float ?? null,
      own_seed: i.own_seed ?? null,
      own_stickers: i.own_stickers ?? null,
      updated_at: new Date().toISOString(),
    })),
  )
}

export interface SteamPriceOverview {
  success: boolean
  lowest_cents: number | null
  lowest_price: string | null
  median_cents: number | null
  median_price: string | null
  volume: number | null
}

// Without it a Steam that never answers holds the sync (or a dump) for minutes per item.
const PRICE_TIMEOUT_MS = 10_000

async function fetchText(url: string, qs: Record<string, unknown> = {}, retries = 3, headers: Record<string, string> = {}): Promise<string> {
  const u = new URL(url)
  for (const [k, v] of Object.entries(qs)) {
    if (v != null) u.searchParams.set(k, String(v))
  }
  let lastErr: Error | null = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(u, { headers: { 'User-Agent': steamWeb.BROWSER_UA, Accept: '*/*', ...headers }, signal: AbortSignal.timeout(PRICE_TIMEOUT_MS) })
    if (res.status === 429) {
      lastErr = new Error('HTTP error 429')
      if (attempt < retries) await sleep(1000 * 2 ** attempt)
      continue
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  }
  throw lastErr ?? new Error('HTTP error 429')
}

// Steam formats counts with thousands separators ("1,234"); parseInt would stop at the comma.
export function parseCount(text: string): number {
  return Number(text.replace(/\D/g, '')) || 0
}

export async function priceOverview(hashName: string, currency = CURRENCY_EUR): Promise<SteamPriceOverview> {
  const text = await fetchText('https://steamcommunity.com/market/priceoverview/', {
    appid: APPID,
    currency,
    market_hash_name: hashName,
    country: 'US',
  })
  const body = JSON.parse(text) as { success: number | boolean; lowest_price?: string; median_price?: string; volume?: string }
  return {
    success: body.success === 1 || body.success === true,
    lowest_cents: body.lowest_price ? parsePriceToCents(body.lowest_price) : null,
    lowest_price: body.lowest_price ?? null,
    median_cents: body.median_price ? parsePriceToCents(body.median_price) : null,
    median_price: body.median_price ?? null,
    volume: body.volume ? parseCount(body.volume) : null,
  }
}

export interface MarketOrderSpread {
  lowest_sell_cents: number | null
  sell_count: number | null
  highest_buy_cents: number | null
  buy_count: number | null
  /** [buyer cents, quantity] per buy level, best first (see orderbook.ts). */
  buy_levels: Array<[number, number]>
}

// The exact item's order book, as Steam's own market page loads it (see orderbook.ts).
export async function marketOrderSpread(
  hashName: string,
  currency = CURRENCY_EUR,
  retries = 3,
): Promise<MarketOrderSpread> {
  const text = await fetchText(
    'https://steamcommunity.com/market/orderbook',
    { q: 'Load', qp: JSON.stringify([APPID, hashName]) },
    retries,
    { 'x-valve-request-type': 'queryAction' },
  )
  const data = decodeOrderbook(text)
  if (data == null) throw new Error(`no orderbook for '${hashName}'`)
  if (data.eCurrency != null && data.eCurrency !== currency) {
    throw new Error(`orderbook currency mismatch for '${hashName}' (${data.eCurrency} != ${currency})`)
  }
  return {
    lowest_sell_cents: data.amtMinSellOrder ?? null,
    sell_count: data.cSellOrders ?? null,
    highest_buy_cents: data.amtMaxBuyOrder ?? null,
    buy_count: data.cBuyOrders ?? null,
    buy_levels: data.buyLevels,
  }
}

export interface SellResult {
  success: boolean
  needs_mobile_confirmation: boolean
  is_pending: boolean
  message?: string
  /** Steam's answer was lost: the sell may exist (selling.ts watches it like an accepted one). */
  unknown?: boolean
}

export async function sellItem(assetid: string, priceCents: number, contextid = CONTEXTID): Promise<SellResult> {
  requireSession()
  const request: steamWeb.RequestOptions = {
    form: {
      sessionid: steamWeb.sessionId(),
      appid: String(APPID),
      contextid,
      assetid,
      amount: '1',
      price: String(priceCents),
    },
    headers: { Referer: `https://steamcommunity.com/profiles/${steamWeb.steamId()}/inventory` },
  }
  let res: steamWeb.JsonResponse
  try {
    res = await steamWeb.httpJson('post', 'https://steamcommunity.com/market/sellitem/', request)
  } catch (err) {
    // A 4xx page is a refusal; a 5xx, a timeout or a dropped connection is not (the caller watches those).
    if (!(err instanceof steamWeb.HttpError && err.status >= 400 && err.status < 500)) throw err
    return { success: false, needs_mobile_confirmation: false, is_pending: false, message: err.message }
  }
  const body = res.body as { success?: number | boolean; needs_mobile_confirmation?: boolean; message?: string }
  // Steam (or a gateway) didn't say what became of the request: not a refusal.
  if ((res.status < 300 || res.status >= 500) && body.success === undefined) throw new Error('Steam sent an unreadable answer')
  return {
    success: body.success === 1 || body.success === true,
    needs_mobile_confirmation: !!body.needs_mobile_confirmation,
    is_pending: !!body.message?.toLowerCase().includes('pending confirmation'),
    message: body.message,
  }
}

export async function cancelListing(listingid: string): Promise<{ success: boolean }> {
  requireSession()
  const res = await steamWeb.httpJson('post', `https://steamcommunity.com/market/removelisting/${listingid}/`, {
    form: { sessionid: steamWeb.sessionId() },
    headers: { Referer: 'https://steamcommunity.com/market/' },
  })
  return { success: res.status === 200 }
}

export interface ListingRow {
  listingid: string
  assetid?: string
  price_cents?: number
  name?: string
  market_hash_name?: string
  icon_url?: string
  tradable?: boolean
  marketable?: boolean
  marketable_restriction?: number
}

type Raw = Record<string, unknown>
const flag = (v: unknown): boolean | undefined => (v == null ? undefined : v === 1 || v === true)

// One page of the new market's QueryMyListings: { data: { eResult, rgItems, cTotal } },
// each item { listing, description, asset }. `listing` is the old mylistings
// object (price and fees as strings, `asset.id`); the item's text sits in `description`.
export function parseMyListingsPage(body: Raw): { total: number; rows: ListingRow[] } {
  const data = (body.data ?? {}) as { eResult?: number; rgItems?: Raw[]; cTotal?: number | string }
  if (data.eResult !== 1) throw new Error(`Steam did not return your market listings (eResult ${data.eResult ?? 'missing'})`)
  const rows = (data.rgItems ?? []).map((item) => {
    const l = (item.listing as Raw | undefined) ?? {}
    const asset = (l.asset as Raw | undefined) ?? (item.asset as Raw | undefined) ?? {}
    const d = (item.description as Raw | undefined) ?? {}
    const price = Number(l.price)
    return {
      listingid: String(l.listingid ?? ''),
      assetid: String(asset.id ?? asset.assetid ?? ''),
      price_cents: Number.isInteger(price) && price > 0 ? price : undefined,
      name: (d.name as string) ?? undefined,
      market_hash_name: (d.market_hash_name as string) ?? undefined,
      icon_url: (d.icon_url as string) ?? undefined,
      tradable: flag(d.tradable),
      marketable: flag(d.marketable),
      marketable_restriction: d.market_marketable_restriction as number | undefined,
    }
  })
  if (rows.some((r) => !r.assetid)) console.warn('[mylistings] a listing came without an asset id; its pending sell cannot be matched')
  return { total: Number(data.cTotal ?? 0) || 0, rows }
}

export async function getMyListings(): Promise<{ total: number; listings: ListingRow[] }> {
  requireSession()
  const pageSize = 50 // what Steam's own page asks for
  const MAX_PAGES = 40

  // httpJson throws on anything but a 2xx JSON answer, after its own backoff.
  const fetchPage = async (start: number): Promise<{ total: number; rows: ListingRow[] }> => {
    const res = await steamWeb.httpJson('get', 'https://steamcommunity.com/market/actions', {
      qs: { q: 'QueryMyListings', qp: JSON.stringify([start, pageSize, { category: 'active', bGetAllData: true }]) },
      headers: { 'x-valve-request-type': 'queryAction', Referer: 'https://steamcommunity.com/market/' },
    })
    return parseMyListingsPage(res.body)
  }

  const first = await fetchPage(0)
  const all: ListingRow[] = [...first.rows]
  let total = first.total
  // Page through until we've seen everything or hit the safety cap.
  while (total > all.length && all.length % pageSize === 0 && all.length / pageSize < MAX_PAGES) {
    const page = await fetchPage(all.length)
    if (page.rows.length === 0) break
    all.push(...page.rows)
    total = Math.max(total, page.total)
  }
  if (total > all.length) {
    console.warn(`[mylistings] truncated: ${total} active but only fetched ${all.length}`)
  }
  return { total, listings: all }
}

export function parsePriceToCents(text: string): number | null {
  // Steam writes whole euros as "12,--€".
  const digits = text.replace(/([.,])--/, '$100').replace(/[^0-9.,]/g, '')
  if (!digits) return null

  let decimalSep: string | null = null
  const dotIdx = digits.lastIndexOf('.')
  const commaIdx = digits.lastIndexOf(',')
  if (dotIdx !== -1 && commaIdx !== -1) {
    decimalSep = dotIdx > commaIdx ? '.' : ','
  } else if (dotIdx !== -1) {
    decimalSep = /\.\d{1,2}$/.test(digits) ? '.' : null
  } else if (commaIdx !== -1) {
    decimalSep = /,\d{1,2}$/.test(digits) ? ',' : null
  }

  const cleaned =
    decimalSep === ',' ? digits.replace(/\./g, '').replace(',', '.') : decimalSep === '.' ? digits.replace(/,/g, '') : digits
  const amount = Number(cleaned)
  if (!Number.isFinite(amount) || amount <= 0) return null
  return Math.round(amount * 100)
}