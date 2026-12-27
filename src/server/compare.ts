// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { listItems, listMyListings, type PriceSnapshotRow } from './db'
import { bestFromPrices, csfloatNetFromPrice, skinportNetFromPrice, steamNetFromBuyerPrice, type BestCashOut, type Venue } from './fees'
import { registeredSnapshots } from './price'

/** One venue's prices for an item, all amounts in EUR cents. */
export interface CompareSide {
  provider: Venue
  lowest_cents: number | null
  net_cents: number | null
  median_cents?: number | null
  volume?: number | null
  sell_count?: number | null
  buy_count?: number | null
  highest_buy_cents?: number | null
  float_value?: number | null
  paint_seed?: number | null
  stickers?: Array<{ name: string; slot: number }> | null
  error?: string
  fetched_at: string | null
}

export interface CompareRow {
  hash: string
  name: string
  icon_url: string
  listed: boolean
  listing_price_cents: number | null
  steam: CompareSide
  csfloat: CompareSide | null
  skinport: CompareSide | null
  /** Where selling nets the most; see bestCashOut. Null when no venue has a price. */
  best: BestCashOut | null
}

function parseStickers(raw: string | null): CompareSide['stickers'] {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Array<{ name: string; slot: number }>
    return Array.isArray(parsed) ? parsed.filter((s) => !!s.name) : null
  } catch {
    return null
  }
}

function side(provider: Venue, row: PriceSnapshotRow | undefined, netFromPrice: (cents: number) => number): CompareSide {
  const lowest = row?.lowest_cents ?? null
  return {
    provider,
    lowest_cents: lowest,
    net_cents: lowest != null ? netFromPrice(lowest) : null,
    median_cents: row?.median_cents ?? null,
    volume: row?.volume ?? null,
    sell_count: row?.sell_count ?? null,
    buy_count: row?.buy_count ?? null,
    highest_buy_cents: row?.highest_buy_cents ?? null,
    float_value: row?.float_value ?? null,
    paint_seed: row?.paint_seed ?? null,
    stickers: parseStickers(row?.stickers ?? null),
    error: row?.had_error ? (row.note ?? 'no data') : undefined,
    fetched_at: row?.fetched_at ?? null,
  }
}

export function buildCompare(hash: string): CompareRow | null {
  const item = listItems().find((i) => i.market_hash_name === hash)
  if (!item) return null

  const snapshots = registeredSnapshots().byItem.get(hash) ?? new Map<string, PriceSnapshotRow>()

  const listing = listMyListings()
    .filter((l) => l.market_hash_name === hash)
    .sort((a, b) => (a.price_cents ?? Infinity) - (b.price_cents ?? Infinity))[0]

  const csfloat = snapshots.get('csfloat')
  const steamSide = side('steam', snapshots.get('steam'), steamNetFromBuyerPrice)
  const csfloatSide = csfloat ? side('csfloat', csfloat, csfloatNetFromPrice) : null
  const skinport = snapshots.get('skinport')
  const skinportSide = skinport ? side('skinport', skinport, skinportNetFromPrice) : null

  return {
    hash,
    name: item.name ?? hash,
    icon_url: item.icon_url ?? '',
    listed: !!listing,
    listing_price_cents: listing?.price_cents ?? null,
    steam: steamSide,
    csfloat: csfloatSide,
    skinport: skinportSide,
    best: bestFromPrices(Object.fromEntries(snapshots)),
  }
}
