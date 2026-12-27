// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ReactNode } from 'react'
import { formatEuro } from './format'

/** One venue's column in the detail view's price comparison; `empty` replaces the table when the venue has no data. */
export function PriceTable({
  title,
  rows,
  net,
  error,
  empty,
}: {
  title: string
  rows: Array<[label: ReactNode, value: ReactNode]>
  net: [label: string, cents: number | null]
  error?: string
  empty?: string
}) {
  return (
    <div className="compare-col">
      <h3>{title}</h3>
      {empty ? (
        <p className="muted">{empty}</p>
      ) : (
        <table>
          <tbody>
            {rows.map(([label, value], i) => (
              <tr key={i}>
                <td>{label}</td>
                <td>{value ?? '—'}</td>
              </tr>
            ))}
            <tr className="net">
              <td>{net[0]}</td>
              <td>{net[1] != null ? formatEuro(net[1]) : '—'}</td>
            </tr>
            {error && (
              <tr>
                <td colSpan={2} className="muted">
                  {error}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  )
}
