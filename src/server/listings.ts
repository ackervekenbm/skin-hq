// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  deleteMyListing,
  deletePendingListings,
  expirePendingListings,
  getCsfloatListing,
  listMyListings,
  listPendingListings,
  replaceMyListings,
  setPendingListingState,
  upsertPendingListing,
  type MyListingRow,
  type PendingListingRow,
} from './db'
import * as steam from './steam'
import { sleep } from './sleep'

// ── Listing state ──────────────────────────────────────────────────────────
//
// A sell on Steam is not one event but two. `sellitem` accepts the request and
// Steam holds it until you approve the sell in the Steam Mobile app; only then
// does the asset appear in your listings (QueryMyListings). Until that second event happens the
// item is in limbo: not sellable, not listed.
//
// This module owns everything between those two events so the grid never has
// to guess:
//
//   (nothing)  --sell-->  awaiting  --approved-->  listed   (pending row deleted,
//                              |                    normal listing join takes over)
//                              +--rejected/expired--> declined  (item is sellable again)
//
// The pending row is what the UI renders as "awaiting approval". It is dropped
// as soon as the asset shows up in a listing, or once the whole window has passed
// and Steam's answer holds none. Nothing here waits for a full sync — the grid reflects a sell
// within seconds of the mobile approval instead of up to an hour.

// Backoff between reconcile passes. The first passes are tight so the common
// case (approve within a few seconds) resolves almost immediately; later passes
// stretch out so a forgotten approval cannot turn into a request flood.
const RECONCILE_MIN_DELAY_MS = 2_000
const RECONCILE_MAX_DELAY_MS = 20_000
const RECONCILE_BACKOFF = 1.4

// A declined sell is only read again this often, in case it was approved late after all.
const DECLINED_RECHECK_MS = 5 * 60_000

// How long a sell may sit unconfirmed before we ask Steam whether the asset is
// still being offered for sale. Steam mobile confirmations land in seconds to
// a couple of minutes; an asset Steam still wants to sell after this window was
// almost certainly never committed to the market.
const DECLINE_GRACE_MS = Number(process.env.SKINHQ_DECLINE_GRACE_MS || 90_000)

// Lifetime of a pending sell, until the next answer from Steam. Bounds the "awaiting approval" state so
// a confirmation that is neither approved nor rejected stops blocking the item.
const PENDING_TTL_MS = Number(process.env.SKINHQ_PENDING_TTL_MS || 30 * 60_000)

export type ListingsRefresh =
  | { ok: true; total: number; confirmed: string[] }
  // The request failed; the cached listings are kept. An empty answer is real:
  // getMyListings throws unless Steam says OK (eResult 1).
  | { ok: false; error: string }

let inflight: Promise<ListingsRefresh> | null = null
// Counts cancels. An answer Steam gave before the latest one still holds the
// cancelled listing (and would confirm a relist's pending sell with it).
let cancels = 0

function signedIn(): string | null {
  try {
    return steam.currentSteamId()
  } catch {
    // Not knowing only means no sale is suggested; the refresh goes on.
    return null
  }
}

/**
 * Pull the live listing set from Steam and make it the cached truth.
 *
 * Single-flighted: a scheduled sync, a post-sell reconcile and a post-cancel
 * reconcile all share one in-flight request rather than racing each other onto
 * the same market endpoint. A read that a cancel overtook is thrown away and
 * done again. Also resolves any pending sells that just became real listings.
 */
export function refreshListings(): Promise<ListingsRefresh> {
  if (inflight) return inflight
  const run = (async (): Promise<ListingsRefresh> => {
    try {
      let listings: steam.ListingRow[]
      let total: number
      let seen: number
      let owner: string | null
      do {
        seen = cancels
        owner = signedIn()
        ;({ listings, total } = await steam.getMyListings())
      } while (seen !== cancels)
      const rows: MyListingRow[] = listings.map((l) => ({
        listingid: l.listingid,
        assetid: l.assetid ?? '',
        market_hash_name: l.market_hash_name ?? l.name ?? '',
        price_cents: l.price_cents ?? null,
        updated_at: new Date().toISOString(),
      }))
      // Cut off, or a count that doesn't fit the rows: what is missing may still be listed.
      const complete = new Set(rows.map((r) => r.listingid)).size >= total && (total > 0 || rows.length === 0)
      replaceMyListings(rows, signedIn() === owner ? owner : null, complete)
      const confirmed = resolveConfirmed()
      console.info(`[listings] ${rows.length} active${confirmed.length ? `, ${confirmed.length} pending sell(s) confirmed` : ''}`)
      return { ok: true, total: rows.length, confirmed }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  })()
  inflight = run
  // Clear the slot once settled so the next caller starts a fresh request.
  return run.finally(() => {
    if (inflight === run) inflight = null
  })
}

// A pending sell is confirmed the moment its asset appears in the live listing
// set. Matched strictly on assetid: falling back to market_hash_name would
// resolve against one of your duplicate items ("Charm | Lil' SAS" x6) and clear
// the badge on the wrong card.
function resolveConfirmed(): string[] {
  const listed = new Set(listMyListings().map((l) => l.assetid).filter((id) => !!id))
  const confirmed = listPendingListings().filter((p) => listed.has(p.assetid)).map((p) => p.assetid)
  deletePendingListings(confirmed)
  return confirmed
}

/**
 * Record a sell Steam accepted but has not turned into a listing yet, and make
 * sure something is watching for it to resolve. Safe to call repeatedly for the
 * same asset (a re-list supersedes the previous attempt).
 */
export function markPendingSell(input: { assetid: string; market_hash_name: string | null; price_cents: number | null }): void {
  upsertPendingListing({ ...input, steamid: signedIn() })
  console.info(`[listings] sell pending mobile approval: ${input.assetid}`)
  ensureReconciler()
}

/** The two moments a pending sell's watch hinges on, for the UI's countdown. */
export function pendingDeadlines(createdAt: string): { checks_at: string; gives_up_at: string } {
  const t = new Date(createdAt).getTime()
  return { checks_at: new Date(t + DECLINE_GRACE_MS).toISOString(), gives_up_at: new Date(t + PENDING_TTL_MS).toISOString() }
}

export function pendingByAssetId(): Map<string, PendingListingRow> {
  return new Map(listPendingListings().map((p) => [p.assetid, p]))
}

function pendingPast(cutoff: number): string[] {
  return listPendingListings()
    .filter((p) => new Date(p.created_at).getTime() < cutoff)
    .map((p) => p.assetid)
}

function pruneExpiredPending(): void {
  const expired = pendingPast(Date.now() - PENDING_TTL_MS)
  if (expired.length === 0) return
  expirePendingListings(expired, signedIn())
  console.warn(`[listings] gave up on ${expired.length} pending sell(s) older than ${PENDING_TTL_MS}ms with no listing`)
}

// Detect rejections. A sell that Steam is still offering to take to market has
// not been committed to, so once the grace window has passed the item is
// sellable again and the UI should say so instead of waiting forever.
async function markDeclined(): Promise<void> {
  const cutoff = Date.now() - DECLINE_GRACE_MS
  const candidates = listPendingListings().filter(
    (p) => p.state === 'awaiting' && new Date(p.created_at).getTime() <= cutoff,
  )
  if (candidates.length === 0) return
  const stillSellable = await steam.activeSellability(candidates.map((p) => p.assetid))
  const declined = candidates.filter((p) => stillSellable.get(p.assetid) === true).map((p) => p.assetid)
  if (declined.length === 0) return
  setPendingListingState(declined, 'declined')
  console.info(`[listings] ${declined.length} pending sell(s) rejected or expired: ${declined.join(', ')}`)
}

let loop: Promise<void> | null = null

/** Start the shared reconcile loop if it isn't already watching. */
export function ensureReconciler(): void {
  if (loop) return
  const run = (async () => {
    let readAt = 0
    let read: { ok: boolean } = { ok: true }
    for (let attempt = 0; ; attempt++) {
      if (listPendingListings().length === 0) return
      await sleep(Math.min(RECONCILE_MAX_DELAY_MS, RECONCILE_MIN_DELAY_MS * RECONCILE_BACKOFF ** attempt))
      // A declined sell also counts when it is on CSFloat now (a late approval would sell it twice) or about to be forgotten.
      const expired = pendingPast(Date.now() - PENDING_TTL_MS)
      const watch = listPendingListings().some((p) => !expired.includes(p.assetid) && (p.state === 'awaiting' || getCsfloatListing(p.assetid)))
      // Past its time and Steam does not answer (or you are signed out): ask again, but not every 20 seconds for days.
      if (watch || (expired.length > 0 && read.ok) || Date.now() - readAt >= DECLINED_RECHECK_MS) {
        readAt = Date.now()
        // Never rejects: failures come back as { ok: false }.
        read = await refreshListings()
        // Only after a read that worked: a sell approved while the app was stopped is a listing, not expired.
        if (read.ok) pruneExpiredPending()
        try {
          await markDeclined()
        } catch (err) {
          console.warn('[listings] decline check failed:', (err as Error).message)
        }
      }
    }
  })()
  loop = run
  void run.finally(() => {
    if (loop === run) loop = null
  })
}

/** Reads the live listings after a cancel without a clear answer; a read that started before it doesn't count. */
export function recheckListings(): Promise<ListingsRefresh> {
  cancels++
  return refreshListings()
}

/**
 * Drop a cancelled listing from the cache immediately so the grid stops showing
 * it as listed, then reconcile against Steam to confirm it really is gone.
 */
export function forgetListing(listingid: string): void {
  cancels++
  deleteMyListing(listingid)
}
