// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { formatAmount, formatPnl } from './format'

/** Mirrors PortfolioSummary in src/server/portfolio.ts (EUR cents, net after fees). */
export interface PortfolioSummary {
  items: number
  valued: number
  steamNetCents: number
  bestNetCents: number
  withPurchase: number
  costCents: number
  pnlCents: number
  pnlBasisCents: number
}

const BEST_TITLE =
  "Each item at the venue that nets the most after its seller fee, at that venue's lowest listing. Steam wallet money counts at par with cash. CSFloat's lowest listing is for the item name, whatever the float or stickers."

/** One muted line under the counts: value, cost and unrealised P&L over the whole inventory. */
export function PortfolioBar({ p }: { p: PortfolioSummary }) {
  if (p.withPurchase === 0 && p.bestNetCents === 0) return null
  return (
    <p className="muted portfolio">
      <span title="Net after Steam's fees, at the lowest listing, as Steam wallet money">Value {formatAmount(p.steamNetCents)} Steam</span>
      {' · '}
      <span title={BEST_TITLE}>{formatAmount(p.bestNetCents)} best venue per item</span>
      {p.withPurchase > 0 && ` · Cost ${formatAmount(p.costCents)}`}
      {p.pnlBasisCents > 0 && (
        <>
          {' · P&L '}
          <span className={p.pnlCents < 0 ? 'pnl-neg' : 'pnl-pos'} title={`Best venue per item minus what you paid, over the items with both. ${BEST_TITLE}`}>
            {formatPnl(p.pnlCents, p.pnlBasisCents)}
          </span>
        </>
      )}
      {` · ${p.withPurchase} of ${p.items} items have a purchase price`}
      {p.valued < p.items && ` · ${p.items - p.valued} without a price`}
    </p>
  )
}
