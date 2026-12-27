// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// The one way SkinHQ talks to CSFloat: price lookups and sales (price.ts), the
// stall/trades poller and the selling routes (csfloatSelling.ts) all go
// through csfloatRequest, so they share one retry policy and one cooldown.

import { isSteamId } from './guard'
import { sleep } from './sleep'

export const CSFLOAT_API = 'https://csfloat.com/api/v1'

export type CSFloatAnswer =
  | { ok: true; body: unknown }
  | {
      ok: false
      error: string
      fatal?: boolean
      unavailable?: boolean
      /** The HTTP status, when CSFloat answered at all. */
      status?: number
      /** CSFloat's own error text (KYC, "price too low", ...), cut to 300 characters. */
      message?: string
      /** Not sent: the shared cooldown is running. */
      paused?: boolean
    }

const CSFLOAT_TIMEOUT_MS = 8000
// A create makes CSFloat check the inventory with Steam: give writes longer.
const CSFLOAT_WRITE_TIMEOUT_MS = 20_000
const CSFLOAT_MAX_429_RETRIES = 2
// How long every reader stays away after a 429 without Retry-After, or a rejected key.
const COOLDOWN_429_MS = 60_000
const COOLDOWN_KEY_MS = 60 * 60_000

// CSFloat's JSON is unverified: every field is read as unknown.
// Asset ids are ~11 digits, safe as JSON numbers; listing ids are 18-19 and are
// only taken as strings (a JSON number above 2^53 is already rounded).
export const assetOf = (v: unknown): string | null =>
  typeof v === 'string' && isSteamId(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : null
export const centsOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null)
export const textOf = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** CSFloat answers come as `{ data: [...] }` or a bare array; anything else is null. */
export function rowsOf<T>(body: unknown): T[] | null {
  if (Array.isArray(body)) return body as T[]
  const data = (body as { data?: unknown } | null)?.data
  return Array.isArray(data) ? (data as T[]) : null
}

// One cooldown for every CSFloat caller (prices, sales, the poller): a 429 or a
// rejected key seen by one of them pauses all reads.
let cooldownUntil = 0

/** Milliseconds left on the shared CSFloat cooldown (0 = none). */
export function csfloatCooldownMs(now = Date.now()): number {
  return Math.max(0, cooldownUntil - now)
}

function coolDown(ms: number): void {
  cooldownUntil = Math.max(cooldownUntil, Date.now() + ms)
}

/** CSFloat's own error text from a failed answer: `message`, `error` or the raw text, control characters removed. */
async function messageOf(res: Response): Promise<string | undefined> {
  let text: string
  try {
    text = (await res.text()).slice(0, 300)
  } catch {
    return undefined
  }
  let msg: unknown = text
  try {
    const json = JSON.parse(text) as { message?: unknown; error?: unknown }
    msg = json.message ?? json.error ?? text
  } catch {
    /* not JSON: use the text */
  }
  // eslint-disable-next-line no-control-regex
  const clean = typeof msg === 'string' ? msg.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) : ''
  return clean || undefined
}

/**
 * Reads retry 429s (Retry-After, else 2 s then 4 s) and 5xx/network/timeouts
 * (once, after 2 s). Terminal: 401/403 and unparsable answers. `quick` never
 * waits: a 429 is fatal at once, a 5xx is not retried. A `write` is always
 * quick (a retried create could list the item twice), gets 20 s and is the
 * only call that goes out during the cooldown.
 */
export async function csfloatRequest(key: string, url: string, init: RequestInit, quick: boolean, write = false): Promise<CSFloatAnswer> {
  if (write) quick = true
  const wait = csfloatCooldownMs()
  if (!write && wait > 0) {
    return { ok: false, error: `CSFloat paused after a rate limit or a rejected key (${Math.ceil(wait / 1000)} s left)`, fatal: true, paused: true }
  }
  let retries429 = 0
  let retriedDown = false
  for (;;) {
    let res: Response
    try {
      res = await fetch(url, {
        ...init,
        headers: { Accept: 'application/json', Authorization: key, ...init.headers },
        signal: AbortSignal.timeout(write ? CSFLOAT_WRITE_TIMEOUT_MS : CSFLOAT_TIMEOUT_MS),
      })
    } catch (err) {
      if (!quick && !retriedDown) {
        retriedDown = true
        await sleep(2000)
        continue
      }
      return { ok: false, error: `CSFloat unavailable (${(err as Error).message})`, unavailable: true }
    }
    if (res.ok) {
      try {
        return { ok: true, body: await res.json() }
      } catch {
        return { ok: false, error: 'CSFloat answered in an unexpected format', fatal: true, status: res.status }
      }
    }
    const status = res.status
    if (status === 401 || status === 403) {
      // A 403 on a write can be account gating (KYC, Stripe), not the key: it must not stop the reads.
      if (!write) coolDown(COOLDOWN_KEY_MS)
      return { ok: false, error: `CSFloat rejected the API key (HTTP ${status})`, fatal: true, status, message: await messageOf(res) }
    }
    if (status === 429) {
      const after = Number(res.headers.get('retry-after'))
      if (quick || retries429 >= CSFLOAT_MAX_429_RETRIES) {
        coolDown(after > 0 ? Math.min(after, 3600) * 1000 : COOLDOWN_429_MS)
        return { ok: false, error: 'CSFloat rate-limited (HTTP 429)', fatal: true, status, message: await messageOf(res) }
      }
      await sleep(after > 0 ? Math.min(after, 30) * 1000 : 2000 * 2 ** retries429)
      retries429++
      continue
    }
    if (status >= 500) {
      if (!quick && !retriedDown) {
        retriedDown = true
        await sleep(2000)
        continue
      }
      return { ok: false, error: `CSFloat unavailable (HTTP ${status})`, unavailable: true, status, message: await messageOf(res) }
    }
    return { ok: false, error: `HTTP ${status}`, status, message: await messageOf(res) }
  }
}
