// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useState } from 'react'
import type { SoldReference, SoldView } from '../shared/sold'
import { api } from './api'
import { formatEuro, formatFloat } from './format'
import { formatDay } from './ledgerView'

function summary(label: string, ref: SoldReference | null) {
  if (!ref) return null
  return (
    <p className="footnote">
      {label}: {formatEuro(ref.reference_cents)} · {ref.n} sale{ref.n === 1 ? '' : 's'} in {ref.window_days} days · {ref.confidence} confidence
    </p>
  )
}

/** The detail view's "Recently sold" block. Remount it (key) to fetch again. */
export function SoldTable({ assetid, empty }: { assetid: string; empty: string }) {
  const [view, setView] = useState<SoldView | null | 'failed' | undefined>(undefined)
  useEffect(() => {
    let live = true
    api<{ sold: SoldView | null }>(`/api/sold?assetid=${assetid}`)
      .then((r) => live && setView(r.sold))
      .catch(() => live && setView('failed'))
    return () => {
      live = false
    }
  }, [assetid])
  if (view === undefined) return null
  if (view === 'failed') return <p className="muted">Could not load sales.</p>
  return (
    <div className="compare-col sold-table">
      <h3>Recently sold</h3>
      {!view?.csfloat && !view?.steam && <p className="muted">{empty}</p>}
      {summary('CSFloat, weighted by float and age', view?.csfloat ?? null)}
      {summary("Steam's daily medians, all floats (aggregate)", view?.steam ?? null)}
      {!!view?.recent.length && (
        <table>
          <thead>
            <tr>
              <th>Sold</th>
              <th>Price</th>
              <th>Float</th>
              <th>Seed</th>
            </tr>
          </thead>
          <tbody>
            {view.recent.map((s, i) => (
              <tr key={i}>
                <td>{formatDay(s.sold_at.slice(0, 10))}</td>
                <td>{formatEuro(s.price_cents)}</td>
                <td>{formatFloat(s.float_value)}</td>
                <td>{s.paint_seed ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
