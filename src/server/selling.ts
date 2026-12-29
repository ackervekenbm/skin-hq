// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Selling and re-listing. Every step that changes the market goes through
// here, so a plain sell and the sell half of a relist track pending
// confirmations the same way.

import { getCsfloatListing, getItem, listMyListings, setListingCancelled } from './db'
import { numEnv } from './env'
import { forgetListing, markPendingSell, pendingByAssetId, recheckListings, refreshListings } from './listings'
import * as steam from './steam'
import { sleep } from './sleep'
import { RELIST_GAP_DEFAULT_MS } from '../shared/dump'

// Pause between the cancel and the new sell, to pace market writes.
export const RELIST_GAP_MS = numEnv('SKINHQ_RELIST_GAP_MS', RELIST_GAP_DEFAULT_MS)

// Assets a sell, relist, CSFloat list or delist is working on right now. One
// set for both venues, so the same asset can never be sold on Steam and listed
// on CSFloat at once.
const held = new Set<string>()

/** Takes the per-asset lock; false when someone else holds it. */
export function holdAsset(assetid: string): boolean {
  if (held.has(assetid)) return false
  held.add(assetid)
  return true
}

export function releaseAsset(assetid: string): void {
  held.delete(assetid)
}

export const assetHeld = (assetid: string): boolean => held.has(assetid)

/** Runs `fn` once no sell, relist, CSFloat list or delist is under way: stopping in the middle of one would forget it. */
export function whenIdle(fn: () => void): void {
  if (held.size === 0) fn()
  else setTimeout(() => whenIdle(fn), 100)
}

export const BUSY_MESSAGE = 'this item is being sold or listed right now; try again in a moment'

/** Why a CSFloat row blocks selling this asset on Steam, or null. */
export function csfloatBlock(assetid: string): string | null {
  const row = getCsfloatListing(assetid)
  if (!row) return null
  if (row.state === 'sold') return 'sold on CSFloat: deliver it first'
  if (row.state === 'creating') return 'being listed on CSFloat: wait until that finishes'
  return 'listed on CSFloat: delist it there first'
}

/** A sell that threw for want of a session: Steam never took it. */
export const noSession = (err: unknown): boolean => /not logged in/i.test((err as Error).message)

const refused = (message: string): steam.SellResult => ({ success: false, needs_mobile_confirmation: false, is_pending: false, message })

/**
 * Puts one asset up for sale and remembers the sell as pending until Steam
 * Mobile approves (or rejects) it. Throws only when there is no usable session.
 * Refuses, changing nothing, an asset that is on CSFloat or busy.
 */
export async function sellAndTrack(assetid: string, contextid: string | undefined, price: number): Promise<steam.SellResult> {
  const block = csfloatBlock(assetid)
  if (block) return refused(block)
  if (!holdAsset(assetid)) return refused(BUSY_MESSAGE)
  try {
    return await sellHeld(assetid, contextid, price)
  } finally {
    releaseAsset(assetid)
  }
}

async function sellHeld(assetid: string, contextid: string | undefined, price: number): Promise<steam.SellResult> {
  const track = (cents: number | null = price): void =>
    markPendingSell({ assetid, market_hash_name: getItem(assetid)?.market_hash_name ?? null, price_cents: cents })
  let result: steam.SellResult
  try {
    result = await steam.sellItem(assetid, price, contextid && contextid !== '2' ? contextid : undefined)
  } catch (err) {
    if (noSession(err)) throw err
    // A timeout or a garbled answer: Steam may have taken the sell. Watch it like
    // an accepted one, so it can't be sold again here or on CSFloat until it resolves.
    track()
    return { success: false, unknown: true, needs_mobile_confirmation: false, is_pending: false, message: `${(err as Error).message}: check Steam Mobile before selling it again` }
  }
  if (!result.success) {
    // Refused because an earlier sell of this item still awaits approval: that one is what to watch, at its own price.
    if (/already have a listing for this item/i.test(result.message ?? '')) track(pendingByAssetId().get(assetid)?.price_cents ?? null)
    return result
  }
  // Steam accepted the sell but will not list it until you approve it in the
  // Steam Mobile app. Remember that so the grid can say "awaiting approval"
  // instead of offering to sell an item that is already committed, and start
  // watching for it to become a listing (or be rejected).
  track()
  if (!result.needs_mobile_confirmation) {
    // Steam listed it outright, so the listing should already exist — confirm
    // immediately instead of waiting out the backoff.
    // refreshListings never rejects: failures come back as { ok: false }.
    void refreshListings()
  }
  return result
}

// Back in the active inventory, an asset's cached row still says context 16 /
// marketable=0, which hides it from the grid until the next full sync.
export const refreshContexts = (): Promise<void> =>
  steam.refreshInventoryContexts().then(
    () => undefined,
    (err: Error) => console.warn('[inventory] post-cancel context refresh failed:', err.message),
  )

// Only so that a cancel is never suggested as a sale: it must not get in the way of one.
function noteCancel(listingid: string, cancelled: boolean): void {
  try {
    setListingCancelled(listingid, cancelled)
  } catch (err) {
    console.warn('[listings] could not note a cancel:', (err as Error).message)
  }
}

/**
 * Cancels a listing. Without a clear yes from Steam the live listings are read
 * again; one that is gone may also have sold, so it never counts as cancelled.
 * Throws only when there is no usable session.
 */
export async function cancel(listingid: string): Promise<{ success: boolean; message?: string }> {
  // Noted before Steam is asked: a listings read meanwhile may already miss it.
  noteCancel(listingid, true)
  let why = 'Steam refused to cancel the listing'
  try {
    if ((await steam.cancelListing(listingid)).success) {
      forgetListing(listingid)
      return { success: true }
    }
  } catch (err) {
    if (noSession(err)) {
      noteCancel(listingid, false)
      throw err
    }
    why = (err as Error).message
  }
  // No clear yes: it may have sold instead. A cancel that did go through brings the item back, which drops the question.
  noteCancel(listingid, false)
  const read = await recheckListings()
  if (!read.ok) return { success: false, message: `${why}; it may still be listed, sync to check` }
  if (listMyListings().some((l) => l.listingid === listingid)) return { success: false, message: `${why}; it still showed as listed just now` }
  await refreshContexts()
  return { success: false, message: `${why}, but the listing is gone: cancelled or sold` }
}

export type RelistResult =
  | ({ step: 'sell' } & steam.SellResult)
  | { step: 'cancel'; success: false; message: string }

/**
 * Moves a listed asset to a new price: cancel the listing, then sell at
 * `price`. Steam has no single "relist" call. The sell only starts once the
 * cancel went through; if the sell then fails, the item is left unlisted and
 * the result says so.
 */
export async function relist(listingid: string, assetid: string, price: number): Promise<RelistResult> {
  // Checked before the cancel: a refused sell after it would leave the item unlisted everywhere.
  const block = csfloatBlock(assetid)
  if (block) return { step: 'cancel', success: false, message: `${block}; nothing changed` }
  if (!holdAsset(assetid)) return { step: 'cancel', success: false, message: BUSY_MESSAGE }
  try {
    return await relistHeld(listingid, assetid, price)
  } finally {
    releaseAsset(assetid)
  }
}

async function relistHeld(listingid: string, assetid: string, price: number): Promise<RelistResult> {
  if (!listMyListings().some((l) => l.listingid === listingid && l.assetid === assetid)) {
    return { step: 'cancel', success: false, message: 'that listing is not this item (or is already gone): sync and try again' }
  }
  const cancelled = await cancel(listingid)
  if (!cancelled.success) return { step: 'cancel', success: false, message: cancelled.message ?? 'the cancel failed' }
  // The asset comes back under the same id, but possibly in another context;
  // the sell has to name the right one.
  await refreshContexts()
  await sleep(RELIST_GAP_MS)
  let sold: steam.SellResult
  try {
    sold = await sellHeld(assetid, getItem(assetid)?.contextid, price)
  } catch (err) {
    sold = { success: false, needs_mobile_confirmation: false, is_pending: false, message: (err as Error).message }
  }
  void refreshListings()
  if (sold.unknown) {
    return { step: 'sell', ...sold, message: `the old listing is cancelled, but Steam's answer to the new one was lost: ${sold.message}` }
  }
  if (!sold.success) {
    return { step: 'sell', ...sold, message: `the old listing is cancelled, but the new one failed: ${sold.message ?? 'Steam refused it'}. The item is not listed now.` }
  }
  return { step: 'sell', ...sold }
}
