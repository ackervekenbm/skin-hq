// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BestCashOut } from '../shared/fees'

/** The grid header's totals, all in EUR cents, net after each venue's seller fee. */
export interface PortfolioSummary {
  items: number
  /** Items with a price on at least one venue; the rest are counted, not guessed. */
  valued: number
  steamNetCents: number
  /** Σ of each item's best venue (Steam wallet money included). */
  bestNetCents: number
  withPurchase: number
  costCents: number
  /** Σ (best − paid) and Σ paid, over items with both a purchase and a price. */
  pnlCents: number
  pnlBasisCents: number
}

export function portfolioSummary(
  items: Array<{ steam_net_cents: number; best: BestCashOut | null; paid_cents: number | null }>,
): PortfolioSummary {
  const s: PortfolioSummary = { items: items.length, valued: 0, steamNetCents: 0, bestNetCents: 0, withPurchase: 0, costCents: 0, pnlCents: 0, pnlBasisCents: 0 }
  for (const i of items) {
    s.steamNetCents += i.steam_net_cents
    if (i.best) {
      s.valued++
      s.bestNetCents += i.best.net_cents
    }
    if (i.paid_cents == null) continue
    s.withPurchase++
    s.costCents += i.paid_cents
    // A purchase without a price stays out of the P&L, so a missing price never reads as a loss.
    if (i.best) {
      s.pnlCents += i.best.net_cents - i.paid_cents
      s.pnlBasisCents += i.paid_cents
    }
  }
  return s
}
