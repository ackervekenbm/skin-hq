// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Server-side currency helpers. The market fee math those depend on lives in
// shared/fees.ts, which the client also uses.

export { bestCashOut, bestFromPrices, csfloatNetFromPrice, skinportNetFromPrice, steamBuyerPriceFromSeller, steamNetFromBuyerPrice } from '../shared/fees'
export type { BestCashOut, Venue } from '../shared/fees'

// How many USD one EUR buys ("1.10"). Only a fallback: CSFloat prices are
// converted at the ECB reference rate (price.ts) whenever that can be fetched.
export const FX_EUR_USD = plausibleRate(Number(process.env.FX_EUR_USD || 1.1))

/** `rate` when it is a believable USD-per-EUR rate (0.5-2), else 1.1 ("1,10" parses as NaN). */
export function plausibleRate(rate: number): number {
  return rate >= 0.5 && rate <= 2 ? rate : 1.1
}

/** USD cents to EUR cents at `eurUsd` USD per EUR. */
export function usdToEurCents(usdCents: number, eurUsd: number): number {
  return Math.round(usdCents / eurUsd)
}
