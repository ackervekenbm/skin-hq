// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { formatEuro, formatFloat, formatUsd } from './format'
import { PencilIcon } from './Fields'
import {
  dateOf,
  formatDay,
  isNotBought,
  isUnconfirmed,
  linkRows,
  pnlClass,
  profitOf,
  RATE_LABEL,
  signedEuro,
  STATUS_LABEL,
  whereOf,
  type Sort,
  type SortKey,
  type ViewRow,
} from './ledgerView'

const COLUMNS: Array<{ key: SortKey; label: string; num?: boolean }> = [
  { key: 'item', label: 'Item' },
  { key: 'float', label: 'Float', num: true },
  { key: 'bought', label: 'Bought', num: true },
  { key: 'sold', label: 'Sold', num: true },
  { key: 'profit', label: 'Profit', num: true },
  { key: 'date', label: 'Date' },
  { key: 'where', label: 'Where' },
]

/** A cell's class: figures to the right, and a dash (or nothing on a phone) when it is empty. */
const cell = (empty: boolean, num = false) => [num && 'num', empty && 'ledger-empty'].filter(Boolean).join(' ') || undefined

function Row({ row, all, onEdit, onConfirm }: { row: ViewRow; all: ViewRow[]; onEdit: (toBought?: boolean) => void; onConfirm: (id: number) => void }) {
  const probable = isUnconfirmed(row)
  const notBought = isNotBought(row)
  const addBuy = row.bought_cents == null && row.sold_cents != null && !probable
  const profit = profitOf(row)
  const date = dateOf(row)
  const where = whereOf(row)
  const hasFloat = row.float_value != null && row.float_value > 0
  return (
    <tr role="row">
      <td role="cell" className="ledger-item">
        <button type="button" className="ledger-name" onClick={() => onEdit()}>
          {row.name}
        </button>
        <span className={row.status === 'check' ? 'ledger-sub todo' : 'ledger-sub'}>
          {STATUS_LABEL[row.status]}
          {row.qty > 1 && `, ${row.qty}×`}
        </span>
      </td>
      <td role="cell" data-label="Float" className={cell(!hasFloat, true)}>
        {hasFloat ? formatFloat(row.float_value) : '–'}
      </td>
      <td role="cell" data-label="Bought" className={cell(row.bought_cents == null && !addBuy, true)}>
        {addBuy ? (
          <button type="button" className="link-btn" aria-label={`Add the buy of ${row.name}`} onClick={() => onEdit(true)}>
            {linkRows(row, all, false).length ? 'Add or link buy' : 'Add buy price'}
          </button>
        ) : notBought ? (
          'Not bought'
        ) : row.bought_cents == null ? (
          '–'
        ) : (
          formatEuro(row.bought_cents)
        )}
        {row.bought_usd_cents != null && !notBought && (
          <span className="ledger-sub">
            {formatUsd(row.bought_usd_cents)}, {RATE_LABEL[row.bought_rate_source!]}
          </span>
        )}
      </td>
      <td role="cell" data-label="Sold" className={cell(row.sold_cents == null, true)}>
        {row.sold_cents == null ? '–' : formatEuro(row.sold_cents)}
        {row.sold_usd_cents != null && <span className="ledger-sub">{formatUsd(row.sold_usd_cents)}</span>}
        {row.sold_state === 'open' && <span className="ledger-sub">awaiting delivery</span>}
        {probable && (
          <span className="ledger-sub">
            <button type="button" className="link-btn todo-link" aria-label={`To confirm: ${row.name}`} onClick={() => onConfirm(row.id)}>
              To confirm
            </button>
          </span>
        )}
      </td>
      <td role="cell" data-label="Profit" className={cell(profit == null, true)}>
        {profit == null ? '–' : <span className={pnlClass(profit)}>{signedEuro(profit)}</span>}
      </td>
      <td role="cell" data-label="Date" className={cell(!date)}>
        {date ? formatDay(date) : '–'}
        {row.sold_at && row.bought_at && <span className="ledger-sub date-sub">bought {formatDay(row.bought_at)}</span>}
      </td>
      <td role="cell" data-label="Where" className={cell(!where)}>
        <div className="place">
          {where ?? '–'}
          {row.sold_on && row.source && row.source !== row.sold_on && <span className="ledger-sub">from {row.source}</span>}
        </div>
      </td>
      <td role="cell" className="acts">
        <button type="button" className="btn btn-icon icon-btn" title="Edit" aria-label={`Edit ${row.name}`} onClick={() => onEdit()}>
          <PencilIcon />
        </button>
      </td>
    </tr>
  )
}

export function LedgerTable({
  rows,
  all = rows,
  sort,
  onSort,
  onEdit,
  onConfirm,
}: {
  rows: ViewRow[]
  /** The whole list: a sale may be linked to a row the filter hides. */
  all?: ViewRow[]
  sort: Sort
  onSort: (s: Sort) => void
  /** `toBought`: opened from "Add buy price". */
  onEdit: (row: ViewRow, toBought?: boolean) => void
  onConfirm: (id: number) => void
}) {
  return (
    <div className="ledger-scroll">
      {/* The roles keep it a table for screen readers when the narrow layout restyles it. */}
      <table className="ledger-table" role="table">
        <thead role="rowgroup">
          <tr role="row">
            {COLUMNS.map((c) => (
              <th
                key={c.key}
                role="columnheader"
                className={c.num ? 'num' : undefined}
                aria-sort={sort.key === c.key ? (sort.desc ? 'descending' : 'ascending') : undefined}
              >
                <button
                  type="button"
                  onClick={() => onSort({ key: c.key, desc: sort.key === c.key ? !sort.desc : c.key !== 'item' && c.key !== 'where' })}
                >
                  {c.label}
                  <span aria-hidden="true">{sort.key === c.key ? (sort.desc ? ' ↓' : ' ↑') : ''}</span>
                </button>
              </th>
            ))}
            <th role="columnheader" className="acts">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map((r) => (
            <Row key={r.id} row={r} all={all} onEdit={(toBought) => onEdit(r, toBought)} onConfirm={onConfirm} />
          ))}
        </tbody>
      </table>
    </div>
  )
}
