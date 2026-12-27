// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// What the server and the client share about a dump (server/dump.ts).

/** Most copies one dump sells. */
export const DUMP_MAX = 20

/** Default pause before each market write of a relist or dump (SKINHQ_RELIST_GAP_MS overrides it on the server). */
export const RELIST_GAP_DEFAULT_MS = 1500

/** True when `fill` is more than 20% under the lowest sell listing, or there is no listing to compare with. */
export function belowMarket(fill: number, lowestSell: number | null): boolean {
  return lowestSell == null || fill < Math.floor(lowestSell * 0.8)
}

export type DumpStaleReason = 'dropped' | 'thin' | 'too_cheap' | 'below_market'

/** Per copy: bid_cents is buyer side, net_cents what you get. `unknown`: Steam's answer was lost, the sell may exist. */
export type DumpResult =
  | { assetid: string; status: 'listed'; bid_cents: number; net_cents: number; needs_mobile_confirmation: boolean }
  | { assetid: string; status: 'stale'; reason: DumpStaleReason; expected_cents: number; fresh_bid_cents: number | null; fresh_net_cents: number }
  | { assetid: string; status: 'skipped' | 'failed' | 'aborted' | 'unknown'; message: string }
