// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Seller/buyer fee math for the Steam, CSFloat and Skinport markets, and which
// of them nets the most (bestCashOut). Sources sit next to each constant.
//
// Values verified against public fee schedules (Sep 2026):
//   Steam:  5% Steam transaction fee + 10% CS2 publisher fee, each floored to
//           a $0.01 minimum per component, charged ON the seller's amount.
//           The price shown to buyers (priceoverview "lowest_price", the market
//           floor, sale medians) is the buyer-facing total; the seller receives
//           the net.
//   CSFloat: 2% seller fee deducted from the sale price; 0% buyer side.
//   Skinport: 8% seller fee deducted from the sale price.
//
// Lives in shared/ because the client needs the same numbers the server uses:
// the sell box takes a seller ask, while every price we display (floor,
// median, top buy) is buyer-facing, so turning one into the other has to use
// this math or the quick-price chips are quietly wrong.

// Steam: 5% Steam Transaction Fee + the game's fee (10% for CS2), each at least
// 0.01 (https://help.steampowered.com/en/faqs/view/61F0-72B7-9A18-C70B).
const STEAM_NET_PCT = 0.05
const STEAM_GAME_PCT = 0.1
const STEAM_MIN_FEE_CENTS = 1
// CSFloat: 2% seller fee on the sale price, nothing on the buyer side (https://csfloat.com/faq).
export const CSFLOAT_SELLER_FEE = 0.02
// Skinport: 8% seller fee (https://skinport.com/blog/lower-fees-for-everybody); the
// 2% private-sale rate and any high-value tier are ignored.
export const SKINPORT_SELLER_FEE = 0.08

export function steamBuyerPriceFromSeller(sellerCents: number): number {
  const net = Math.floor(sellerCents * STEAM_NET_PCT)
  const game = Math.floor(sellerCents * STEAM_GAME_PCT)
  return sellerCents + Math.max(STEAM_MIN_FEE_CENTS, net) + Math.max(STEAM_MIN_FEE_CENTS, game)
}

// Inverse of steamBuyerPriceFromSeller: given a buyer-facing price (what
// priceoverview reports), return the Steam-wallet amount the seller nets.
// This is the ask you type into the sell box to land on that buyer price.
export function steamNetFromBuyerPrice(buyerCents: number): number {
  if (!Number.isFinite(buyerCents) || buyerCents <= 0) return 0
  // Buyer price is strictly increasing in seller amount, so binary-search for
  // the largest seller net whose buyer price does not exceed the input.
  let lo = 0
  let hi = buyerCents
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (steamBuyerPriceFromSeller(mid) <= buyerCents) lo = mid
    else hi = mid - 1
  }
  return lo
}

const netAfter = (cents: number, fee: number): number => (Number.isFinite(cents) && cents > 0 ? Math.floor(cents * (1 - fee)) : 0)
export const csfloatNetFromPrice = (priceCents: number): number => netAfter(priceCents, CSFLOAT_SELLER_FEE)
export const skinportNetFromPrice = (priceCents: number): number => netAfter(priceCents, SKINPORT_SELLER_FEE)

export type Venue = 'steam' | 'csfloat' | 'skinport'
export const VENUE_LABEL: Record<Venue, string> = { steam: 'Steam', csfloat: 'CSFloat', skinport: 'Skinport' }
const VENUES: Venue[] = ['steam', 'csfloat', 'skinport']
const NET_FROM_PRICE: Record<Venue, (cents: number) => number> = {
  steam: steamNetFromBuyerPrice,
  csfloat: csfloatNetFromPrice,
  skinport: skinportNetFromPrice,
}

/**
 * Where selling nets the most. Stable contract (the grid, the detail view and
 * purchase-price P&L read it), all amounts in EUR cents:
 * - `venue` / `net_cents`: the venue with the highest net after its seller fee;
 * - `runnerUp`: the next best venue, null when only one venue has a price;
 * - `deltaPercent`: how much more `venue` nets than `runnerUp` (0 at a tie), null without a runner-up.
 * Null when no venue has a price. Ties go to the earlier venue in steam, csfloat, skinport order.
 * Steam's net is wallet money, the others pay out cash; callers say so.
 */
export interface BestCashOut {
  venue: Venue
  net_cents: number
  runnerUp: Venue | null
  deltaPercent: number | null
}

/** `lowest` holds each venue's lowest buyer-facing price in EUR cents (null or missing = no price). */
export function bestCashOut(lowest: Partial<Record<Venue, number | null>>): BestCashOut | null {
  // Nets of 0 are dropped, so a runner-up never divides by zero.
  const nets = VENUES.map((venue) => ({ venue, net: NET_FROM_PRICE[venue](lowest[venue] ?? 0) }))
    .filter((n) => n.net > 0)
    .sort((a, b) => b.net - a.net) // stable: ties keep VENUES order
  if (!nets.length) return null
  const [best, next] = nets
  return {
    venue: best.venue,
    net_cents: best.net,
    runnerUp: next?.venue ?? null,
    deltaPercent: next ? ((best.net - next.net) / next.net) * 100 : null,
  }
}
/**
 * bestCashOut over an item's latest price snapshots, keyed by provider: the one
 * value rule the grid card, the detail view and the purchase P&L share.
 */
export function bestFromPrices(prices: Partial<Record<string, { lowest_cents?: number | null }>>): BestCashOut | null {
  return bestCashOut({ steam: prices.steam?.lowest_cents, csfloat: prices.csfloat?.lowest_cents, skinport: prices.skinport?.lowest_cents })
}

/**
 * Whether a CSFloat price (USD cents, what the buyer pays) is more than 20%
 * under the CSFloat floor, or under the Steam net when there is no floor (both
 * stored in EUR cents, converted at `rate` USD per EUR). Bots snipe such
 * buy-now listings, so the client asks for a tick and the server checks it.
 */
export function underpriced(usdCents: number, floorEur: number | null | undefined, steamEur: number | null | undefined, rate: number): boolean {
  const ref = floorEur != null && floorEur > 0 ? Math.round(floorEur * rate) : steamEur != null && steamEur > 0 ? Math.round(steamNetFromBuyerPrice(steamEur) * rate) : null
  return ref != null && usdCents < Math.floor(ref * 0.8)
}

/** What the seller receives on `venue` when buyers pay `cents`. */
export const netFromPrice = (venue: Venue, cents: number): number => NET_FROM_PRICE[venue](cents)

/** The smallest buyer price on `venue` that nets at least `net` (Steam: exact, every net has its own buyer price). */
export function priceForNet(venue: Venue, net: number): number {
  if (venue === 'steam') return steamBuyerPriceFromSeller(net)
  const fee = venue === 'csfloat' ? CSFLOAT_SELLER_FEE : SKINPORT_SELLER_FEE
  // One under the estimate, so floating-point error in net / (1 - fee) can't skip the smallest price.
  let p = Math.max(0, Math.ceil(net / (1 - fee)) - 1)
  while (NET_FROM_PRICE[venue](p) < net) p++
  return p
}

/** The highest buyer price at or under `buyer` a seller can land on (Steam can't reach every price; the others: as is). */
export const snap = (venue: Venue, buyer: number): number => (venue === 'steam' ? steamBuyerPriceFromSeller(steamNetFromBuyerPrice(buyer)) : buyer)
