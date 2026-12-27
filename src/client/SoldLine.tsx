// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SoldReference } from '../shared/sold'
import { formatEuro } from './format'

/** The card's "Sold ≈" row: what similar items recently sold for, a "?" when there are few comparable sales. */
export function SoldLine({ sold }: { sold: SoldReference | null | undefined }) {
  if (!sold) return null
  const low = sold.confidence === 'low'
  const title =
    sold.source === 'csfloat'
      ? `${low ? 'Few comparable sales: ' : ''}${sold.n} CSFloat sale${sold.n === 1 ? '' : 's'} in ${sold.window_days} days; sales closest to your float and the newest count most`
      : `Median of Steam sales over the last ${sold.window_days} days, all floats${low ? ' (few sales)' : ''}`
  return (
    <div className="c-row sub" title={title}>
      <span className="k">Sold ≈</span>
      <span className={`v${low ? ' muted' : ''}`}>
        {formatEuro(sold.reference_cents)} {low && (
          <span className="badge warn" title="Few comparable sales" aria-label="Few comparable sales">
            ?
          </span>
        )}
      </span>
      <span className="vol">{sold.source === 'csfloat' ? `CSFloat ×${sold.n}` : `Steam ${sold.window_days}d`}</span>
    </div>
  )
}
