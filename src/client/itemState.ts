// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// The one place that decides what an item's market status is, so the card, the
// detail modal and the sell guard can never disagree with each other.
//
// Selling on Steam is a two-step handshake: `sellitem` is accepted, then you
// approve it in the Steam Mobile app, and only then is there a listing. The
// states in between used to be invisible, which is why a freshly listed item
// kept offering itself for sale.

import { formatUnlock, relTime } from './format'

export interface PendingView {
  state: 'awaiting' | 'declined'
  price_cents: number | null
  created_at: string
  checks_at?: string
  gives_up_at?: string
}

export interface ListingStateInput {
  listing: { listingid: string; price_cents: number | null } | null
  pending: PendingView | null
  marketable: boolean
  /** The asset on CSFloat (it stays in the Steam inventory there). */
  csfloat?: { state: 'creating' | 'listed' | 'sold' } | null
}

export type ItemState = 'csfloat_creating' | 'csfloat_listed' | 'csfloat_sold' | 'awaiting' | 'listed' | 'rejected' | 'marketable' | 'restricted'

export const ITEM_STATE_LABEL: Record<ItemState, string> = {
  csfloat_creating: 'listing on CSFloat…',
  csfloat_listed: 'on CSFloat',
  csfloat_sold: 'sold on CSFloat: send the trade',
  awaiting: 'awaiting approval',
  listed: 'listed',
  rejected: 'rejected',
  marketable: 'sellable',
  restricted: 'locked',
}

export function itemState(item: ListingStateInput): ItemState {
  // Listed, being listed or sold on CSFloat: Steam can't see that, so it wins
  // over everything Steam says, and the item is not sellable on Steam.
  if (item.csfloat) return `csfloat_${item.csfloat.state}`
  // Steam is holding a sell that has not become a listing yet. Nothing else can
  // be true about this item: it is not on the market, and it is not sellable.
  if (item.pending?.state === 'awaiting') return 'awaiting'
  if (item.listing) return 'listed'
  // The mobile confirmation was rejected or expired. Steam is offering the item
  // again, so it is sellable — but say why, or the rejection looks like a no-op.
  if (item.pending?.state === 'declined') return 'rejected'
  return item.marketable ? 'marketable' : 'restricted'
}

/** Whether the sell box may be used for this item right now. */
export function canSell(item: ListingStateInput): boolean {
  const state = itemState(item)
  // A rejected sell left the item untouched, so the retry is just another sell.
  return state === 'marketable' || state === 'rejected'
}

/** The badge colour of a state: ok for a live listing, warn for anything that needs you or is in flight. */
export function stateTone(state: ItemState): '' | ' ok' | ' warn' {
  if (state === 'listed' || state === 'csfloat_listed') return ' ok'
  return state === 'awaiting' || state === 'rejected' || state === 'csfloat_creating' || state === 'csfloat_sold' ? ' warn' : ''
}

/** Whether the cancel affordance applies — only a real listing can be cancelled. */
export function canCancel(item: ListingStateInput): boolean {
  return itemState(item) === 'listed'
}

/**
 * What became of the sells that were awaiting approval at the last look:
 * `listed` (approved), `rejected` (declined or expired), and the ids still
 * awaiting now, to pass back in next time. Items still awaiting, or gone from
 * the inventory, are reported as neither.
 */
export function resolvedSells<T extends ListingStateInput & { assetid: string }>(
  wasAwaiting: ReadonlySet<string>,
  items: readonly T[],
): { listed: T[]; rejected: T[]; awaiting: Set<string> } {
  const listed: T[] = []
  const rejected: T[] = []
  const awaiting = new Set<string>()
  for (const item of items) {
    const state = itemState(item)
    if (state === 'awaiting') awaiting.add(item.assetid)
    else if (wasAwaiting.has(item.assetid) && state === 'listed') listed.push(item)
    else if (wasAwaiting.has(item.assetid) && state === 'rejected') rejected.push(item)
  }
  return { listed, rejected, awaiting }
}

/** The card's footer: when a locked item unlocks, else how old its prices are. */
export function cardTime(item: ListingStateInput & { unlocks_at: string | null; pricesSyncedAt: string | null }): string {
  if (itemState(item) === 'restricted') return `unlocks ${item.unlocks_at ? formatUnlock(item.unlocks_at) : 'later'}`
  return `prices synced ${item.pricesSyncedAt ? relTime(item.pricesSyncedAt) : 'never'}`
}
