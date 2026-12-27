// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { steamBuyerPriceFromSeller } from '../shared/fees'
import { listingDrift, STRATEGY_LABEL, type PremiumGap, type Strategy, type TraderSuggestion } from '../shared/strategy'
import { formatEuro, relTime } from './format'

export interface StrategyItem {
  strategy?: Strategy | null
  dump_candidate?: boolean
  suggestion?: TraderSuggestion | null
  premium_gap?: PremiumGap | null
  listing: { price_cents: number | null } | null
  pricesSyncedAt: string | null
}

const DAY_MS = 86_400_000
const DRIFT_BADGE_PCT = 3
// A stale grid shouldn't nag about a drift the market may have undone.
const fresh = (iso: string | null): boolean => iso != null && Date.now() - new Date(iso).getTime() < DAY_MS

const gapText = (g: PremiumGap): string =>
  `${g.pct >= 0 ? '+' : '−'}${Math.abs(g.pct).toFixed(1)}% ${g.pct >= 0 ? 'over' : 'under'} ${g.vs === 'sold' ? 'recent sales' : 'the lowest listing'} (${formatEuro(g.ref_cents)})`

/** The card's strategy tag, plus a warning when a Trader listing drifted ≥ 3% from the suggestion (fresh prices only). */
export function StrategyTags({ item }: { item: StrategyItem }) {
  const s = item.suggestion
  const drift =
    fresh(item.pricesSyncedAt) && s?.kind === 'list' && item.listing?.price_cents != null
      ? listingDrift(steamBuyerPriceFromSeller(item.listing.price_cents), s.buyer_cents)
      : null
  return (
    <>
      {item.strategy && <span className="badge">{STRATEGY_LABEL[item.strategy]}</span>}
      {!item.strategy && item.dump_candidate && <span className="badge">Dump candidate</span>}
      {drift != null && Math.abs(drift) >= DRIFT_BADGE_PCT && (
        <span className="badge warn">
          {Math.round(Math.abs(drift))}% {drift > 0 ? 'over' : 'under'} suggestion
        </span>
      )}
    </>
  )
}

/**
 * The sell box's strategy line. A suggestion's button only fills the ask
 * (`onFill`, the net you receive); you still press Sell or Relist yourself.
 */
export function StrategyNote({ item, listed, onFill }: { item: StrategyItem; listed: boolean; onFill: (netCents: number) => void }) {
  const s = item.suggestion
  const age = item.pricesSyncedAt ? ` Prices from ${relTime(item.pricesSyncedAt)}.` : ''
  if (item.strategy === 'trader' && s) {
    if (s.kind !== 'list')
      return (
        <p className="hint muted">
          {s.reason}
          {age}
        </p>
      )
    const fill = (label: string) => (
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => onFill(s.net_cents)}>
        {label}
      </button>
    )
    const listing = item.listing?.price_cents
    if (listed && listing != null) {
      const buyer = steamBuyerPriceFromSeller(listing)
      const d = listingDrift(buyer, s.buyer_cents)
      return (
        <div className="hint">
          <p>
            Your listing {formatEuro(buyer)} vs suggested {formatEuro(s.buyer_cents)} ({d >= 0 ? '+' : '−'}
            {Math.abs(d).toFixed(1)}%). {s.reason}.{age}
          </p>
          {s.net_cents !== listing && fill(`Fill ${formatEuro(s.net_cents)}`)}
        </div>
      )
    }
    return (
      <div className="hint">
        <p>
          Suggested {formatEuro(s.buyer_cents)} · you get {formatEuro(s.net_cents)} in Steam wallet money · {s.confidence} confidence.{' '}
          {s.reason}.{age}
        </p>
        {fill('Use suggestion')}
      </div>
    )
  }
  if (item.strategy === 'premium') {
    if (!listed) return <p className="hint muted">Not listed. Premium lists once and stays.</p>
    return item.premium_gap ? <p className="hint muted">{gapText(item.premium_gap)}.</p> : null
  }
  if (!item.strategy && item.dump_candidate) return <p className="hint muted">Cheap and liquid: a Dump candidate.</p>
  return null
}
