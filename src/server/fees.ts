// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Server-side currency helpers. The market fee math those depend on lives in
// shared/fees.ts, which the client also uses.

export { bestCashOut, csfloatNetFromPrice, steamBuyerPriceFromSeller, steamNetFromBuyerPrice } from '../shared/fees'
export type { BestCashOut, Venue } from '../shared/fees'

// How many USD one EUR buys ("1.10"). Only a fallback: CSFloat prices are
// converted at the ECB reference rate (price.ts) whenever that can be fetched.
export const FX_EUR_USD = Number(process.env.FX_EUR_USD ?? 1.1)

/** USD cents to EUR cents at `eurUsd` USD per EUR. */
export function usdToEurCents(usdCents: number, eurUsd: number): number {
  return Math.round(usdCents / eurUsd)
}
