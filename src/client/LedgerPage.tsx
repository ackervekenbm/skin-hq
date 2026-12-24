// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Deposit, LedgerTotals, SteamSale } from '../shared/ledger'
import { api, postJson } from './api'
import { Deposits } from './Deposits'
import { Dialog } from './Dialog'
import { formatEuro, formatFloat, formatUsd } from './format'
import { LedgerForm } from './LedgerForm'
import { PurchaseImport } from './PurchaseImport'
import {
  dateOf,
  euroOrDash,
  formatDay,
  isUnconfirmed,
  LEDGER_FILTERS,
  linkLabels,
  linkRows,
  profitOf,
  RATE_LABEL,
  signedEuro,
  STATUS_LABEL,
  viewRows,
  whereOf,
  type LedgerFilter,
  type Sort,
  type SortKey,
  type ViewRow,
} from './ledgerView'

interface LedgerData {
  rows: ViewRow[]
  totals: LedgerTotals
  deposits: Deposit[]
  eur_usd: number
  steam_sales: SteamSale[]
}

const COLUMNS: Array<{ key: SortKey; label: string }> = [
  { key: 'item', label: 'Item' },
  { key: 'float', label: 'Float' },
  { key: 'bought', label: 'Bought' },
  { key: 'sold', label: 'Sold' },
  { key: 'profit', label: 'Profit' },
  { key: 'date', label: 'Date' },
  { key: 'where', label: 'Where' },
]

const pnlClass = (cents: number) => (cents < 0 ? 'pnl-neg' : 'pnl-pos')

export function Totals({ t }: { t: LedgerTotals }) {
  return (
    <>
      <p className="ledger-totals">
        <span>Spent {formatEuro(t.spent_cents)}</span>
        <span>Received {formatEuro(t.received_cents)}</span>
        <span>
          Net <span className={pnlClass(t.net_cents)}>{signedEuro(t.net_cents)}</span>
        </span>
        <span>
          Profit on sales <span className={pnlClass(t.profit_cents)}>{signedEuro(t.profit_cents)}</span>
        </span>
      </p>
      <p className="muted ledger-totals">
        <span>Consumables {formatEuro(t.consumables_cents)}</span>
        <span>Used up {formatEuro(t.used_cents)}</span>
        <span>Sales without a buy price {formatEuro(t.unpriced_received_cents)}</span>
      </p>
    </>
  )
}

type OnLink = (from: number, to: number | null) => void
type OnSteamSale = (assetid: string, action: 'confirm' | 'dismiss', to?: number | null) => void

/** Sales on the list that look like this one but can't take it. */
function LookAlikes({ rows }: { rows: ViewRow[] }) {
  return rows.map((r) => (
    <span key={r.id}>
      {r.qty > 1
        ? `There is a ${r.qty}× row of this item (sold ${euroOrDash(r.sold_cents)}). If this sale is part of it, delete that row first and then confirm these as separate sales.`
        : `This looks like the sale of ${euroOrDash(r.sold_cents)} on your list${r.sold_at ? ` (${formatDay(r.sold_at)})` : ''}, but the two rows have different details. If it is the same sale, delete that row first.`}
    </span>
  ))
}

export function SteamSales({ sales, all, busy, onAnswer }: { sales: SteamSale[]; all: ViewRow[]; busy: boolean; onAnswer: OnSteamSale }) {
  return (
    <ul className="ledger-steam" aria-label="Possible Steam sales">
      {sales.map((s) => {
        const same = all.filter((r) => s.link_ids.includes(r.id))
        const hints = all.filter((r) => s.hint_ids.includes(r.id))
        const labels = linkLabels(same)
        // With a look-alike on the list, adding it says it is not that one.
        const separate = same.length > 0 || hints.length > 0
        const float = s.float_value ? `float ${formatFloat(s.float_value)}` : null
        return (
          <li key={s.assetid}>
            <div
              className="ledger-ask"
              role="group"
              aria-label={[s.name, float, `sold on Steam for ${formatEuro(s.net_cents)}?`].filter(Boolean).join(', ')}
              data-ask={`steam-${s.assetid}`}
            >
              <strong>
                Sold on Steam for {formatEuro(s.net_cents)}?
              </strong>
              <span>{[s.name, float, formatDay(s.sold_at)].filter(Boolean).join(' · ')}</span>
              <span>That is what you asked for it. If you got a different amount, change it on its row afterwards.</span>
              <LookAlikes rows={hints} />
              {same.map((r, n) => (
                <button key={r.id} type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onAnswer(s.assetid, 'confirm', r.id)}>
                  Same as {labels[n]}
                </button>
              ))}
              <div className="ledger-ask-buttons">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={() => onAnswer(s.assetid, 'confirm', separate ? null : undefined)}
                >
                  {separate ? 'No, a separate sale' : 'Yes, add it'}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onAnswer(s.assetid, 'dismiss')}>
                  {separate ? 'Dismiss' : 'No, dismiss'}
                </button>
              </div>
            </div>
          </li>
        )
      })}
    </ul>
  )
}

function Row({ row, all, busy, onEdit, onLink }: { row: ViewRow; all: ViewRow[]; busy: boolean; onEdit: () => void; onLink: OnLink }) {
  const probable = isUnconfirmed(row)
  const sales = probable ? linkRows(row, all, true) : []
  const labels = linkLabels(sales)
  const hints = probable ? all.filter((r) => row.hint_ids?.includes(r.id)) : []
  const profit = profitOf(row)
  const date = dateOf(row)
  const where = whereOf(row)
  const hasFloat = row.float_value != null && row.float_value > 0
  return (
    <tr role="row" className={probable ? 'ledger-probable' : undefined}>
      <td role="cell" className="ledger-item">
        <div className="ledger-item-row">
          <div>
            <button type="button" className="ledger-name" onClick={onEdit}>
              {row.name}
            </button>
            <span className="ledger-sub">
              {STATUS_LABEL[row.status]}
              {row.qty > 1 && ` · ${row.qty}×`}
            </span>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" aria-label={`Edit ${row.name}`} title="Edit" onClick={onEdit}>
            ✎
          </button>
        </div>
        {probable && (
          <div
            className="ledger-ask"
            role="group"
            aria-label={`Which sale is ${row.name}${row.sold_at ? `, sold ${formatDay(row.sold_at)}` : ''}?`}
            data-ask={row.id}
          >
            <span>
              {sales.length ? 'Is this the same sale as …?' : 'Count this sale?'} It is not counted until you say.
            </span>
            <LookAlikes rows={hints} />
            {sales.map((r, n) => (
              <button key={r.id} type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onLink(row.id, r.id)}>
                Yes: {labels[n]}
              </button>
            ))}
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onLink(row.id, null)}>
              {sales.length ? 'No, a separate sale' : 'Yes, count it'}
            </button>
          </div>
        )}
      </td>
      <td role="cell" data-label="Float" className={hasFloat ? undefined : 'ledger-empty'}>
        {hasFloat ? formatFloat(row.float_value) : '–'}
      </td>
      <td role="cell" data-label="Bought">
        {euroOrDash(row.bought_cents)}
        {row.bought_usd_cents != null && (
          <span className="ledger-sub">
            {formatUsd(row.bought_usd_cents)} · {RATE_LABEL[row.bought_rate_source!]}
          </span>
        )}
        {row.bought_cents == null && row.sold_cents != null && !probable && (
          <button type="button" className="btn btn-ghost btn-sm ledger-add-buy" aria-label={`Add the buy of ${row.name}`} onClick={onEdit}>
            {linkRows(row, all, false).length ? 'Add or link buy' : 'Add buy price'}
          </button>
        )}
      </td>
      <td role="cell" data-label="Sold" className={row.sold_cents == null ? 'ledger-empty' : undefined}>
        {euroOrDash(row.sold_cents)}
        {row.sold_usd_cents != null && <span className="ledger-sub">{formatUsd(row.sold_usd_cents)}</span>}
        {row.sold_state === 'open' && <span className="ledger-sub">awaiting delivery</span>}
        {row.sold_state === 'probable' && <span className="ledger-sub">to confirm, not counted yet</span>}
      </td>
      <td role="cell" data-label="Profit" className={profit == null ? 'ledger-empty' : undefined}>
        {profit == null ? '–' : <span className={pnlClass(profit)}>{signedEuro(profit)}</span>}
      </td>
      <td role="cell" data-label="Date" className={date ? undefined : 'ledger-empty'}>
        {date ? formatDay(date) : '–'}
        {row.sold_at && row.bought_at && <span className="ledger-sub">bought {formatDay(row.bought_at)}</span>}
      </td>
      <td role="cell" data-label="Where" className={where ? undefined : 'ledger-empty'}>
        {where ?? '–'}
        {row.sold_on && row.source && <span className="ledger-sub">from {row.source}</span>}
      </td>
    </tr>
  )
}

export function LedgerTable({
  rows,
  all = rows,
  sort,
  busy = false,
  onSort,
  onEdit,
  onLink,
}: {
  rows: ViewRow[]
  /** The whole list: a sale may be linked to a row the filter hides. */
  all?: ViewRow[]
  sort: Sort
  busy?: boolean
  onSort: (s: Sort) => void
  onEdit: (row: ViewRow) => void
  onLink: OnLink
}) {
  return (
    <div className="ledger-scroll">
      {/* The roles keep it a table for screen readers when the narrow layout restyles it. */}
      <table className="ledger-table" role="table">
        <thead role="rowgroup">
          <tr role="row">
            {COLUMNS.map((c) => (
              <th key={c.key} role="columnheader" aria-sort={sort.key === c.key ? (sort.desc ? 'descending' : 'ascending') : undefined}>
                <button
                  type="button"
                  onClick={() => onSort({ key: c.key, desc: sort.key === c.key ? !sort.desc : c.key !== 'item' && c.key !== 'where' })}
                >
                  {c.label}
                  <span aria-hidden="true">{sort.key === c.key ? (sort.desc ? ' ↓' : ' ↑') : ''}</span>
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map((r) => (
            <Row key={r.id} row={r} all={all} busy={busy} onEdit={() => onEdit(r)} onLink={onLink} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The Buys & sales page. */
export function LedgerPage({ onChanged }: { onChanged: () => void }) {
  const [data, setData] = useState<LedgerData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<LedgerFilter>('all')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>({ key: 'date', desc: true })
  // The row being edited, 'new' for the add form, null when no dialog is open.
  const [editing, setEditing] = useState<ViewRow | 'new' | null>(null)
  const [depositsOpen, setDepositsOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importing, setImporting] = useState(false)

  const load = useCallback(
    () =>
      api<LedgerData>('/api/ledger').then(
        (d) => {
          setData(d)
          setError(null)
        },
        (err: Error) => setError(err.message),
      ),
    [],
  )
  useEffect(() => {
    void load()
    // A sale may have been recorded while the tab was away.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [load])

  const reload = () => {
    void load()
    onChanged()
  }

  const rows = data ? viewRows(data.rows, filter, query, sort) : []
  const unconfirmed = data ? data.rows.filter(isUnconfirmed).length : 0

  const [linking, setLinking] = useState(false)
  // Where focus goes after an answer: that question, else (null) the count line or the heading.
  const focusAsk = useRef<{ id: number | string | null } | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const pendingRef = useRef<HTMLButtonElement>(null)
  // After the render with the fresh list: buttons are disabled until then.
  useEffect(() => {
    const ask = focusAsk.current
    if (!ask || linking) return
    focusAsk.current = null
    const next = ask.id == null ? null : document.querySelector<HTMLElement>(`[data-ask="${ask.id}"] button`)
    ;(next ?? pendingRef.current ?? headingRef.current)?.focus()
  }, [linking, data])

  // One answer to a question: reload, then on to the next one.
  const answer = (ask: number | string, next: number | string | null, url: string, body: object) => {
    setLinking(true)
    void postJson(url, body)
      .then(
        async () => {
          await load()
          focusAsk.current = { id: next }
        },
        async (err: Error) => {
          await load()
          setError(err.message)
          focusAsk.current = { id: ask }
        },
      )
      .finally(() => {
        setLinking(false)
        onChanged()
      })
  }

  const link: OnLink = (from, to) => {
    const asked = rows.filter(isUnconfirmed).map((r) => r.id)
    const at = asked.indexOf(from)
    answer(from, asked[at + 1] ?? asked[at - 1] ?? null, '/api/ledger/link', { from, to })
  }

  const sales = data?.steam_sales ?? []
  const answerSale: OnSteamSale = (assetid, action, to) => {
    const asked = sales.map((s) => `steam-${s.assetid}`)
    const at = asked.indexOf(`steam-${assetid}`)
    answer(`steam-${assetid}`, asked[at + 1] ?? asked[at - 1] ?? null, '/api/ledger/steam-sale', { assetid, action, to })
  }
  const toConfirm = unconfirmed + sales.length
  const market = !sales.length ? 'CSFloat ' : !unconfirmed ? 'Steam ' : ''

  return (
    <section className="workspace">
      <div className="grid-head">
        <div>
          <h2 ref={headingRef} tabIndex={-1}>
            Buys &amp; sales
          </h2>
          {data && <Totals t={data.totals} />}
          {toConfirm > 0 && (
            <button
              ref={pendingRef}
              type="button"
              className="btn btn-ghost btn-sm ledger-pending"
              onClick={() => {
                if (unconfirmed > 0) {
                  setFilter('check')
                  setQuery('')
                }
                document.querySelector<HTMLElement>('[data-ask^="steam-"] button')?.focus()
              }}
            >
              {toConfirm} {market}sale{toConfirm === 1 ? '' : 's'} to confirm, not counted yet
            </button>
          )}
        </div>
        <div className="ledger-head-actions">
          <button type="button" className="btn btn-ghost" disabled={!data} onClick={() => setImportOpen(true)}>
            Import
          </button>
          <button type="button" className="btn btn-ghost" disabled={!data} onClick={() => setDepositsOpen(true)}>
            Deposits
          </button>
          <button type="button" className="btn btn-primary" disabled={!data} onClick={() => setEditing('new')}>
            Add
          </button>
        </div>
      </div>

      {error && (
        <p className="hint hint-err" role="alert">
          Something went wrong: {error}{' '}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {!data && !error && <p className="muted">Loading…</p>}

      {data && sales.length > 0 && <SteamSales sales={sales} all={data.rows} busy={linking} onAnswer={answerSale} />}

      {data && data.rows.length === 0 && (
        <p className="muted">Nothing here yet. Add a buy, or import your spreadsheet.</p>
      )}

      {data && data.rows.length > 0 && (
        <>
          <div className="ledger-tools">
            <div className="ledger-filters" role="group" aria-label="Show">
              {LEDGER_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={`btn btn-sm ${filter === f.id ? 'btn-primary' : 'btn-ghost'}`}
                  aria-pressed={filter === f.id}
                  onClick={() => setFilter(f.id)}
                >
                  {f.label} <span className="ledger-count">{data.rows.filter(f.match).length}</span>
                </button>
              ))}
            </div>
            <input
              type="search"
              className="grid-search"
              placeholder="Search name, place, notes…"
              aria-label="Search buys and sales"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <p className="muted" aria-live="polite">
            {rows.length === 0 ? 'Nothing matches.' : `${rows.length} of ${data.rows.length} shown`}
          </p>
          {filter === 'check' && rows.some((r) => r.status === 'check') && (
            <p className="hint">
              Rows marked “To check” are not in your inventory and not marked sold or used. Open one to say what happened, or to link it to an item you do
              have (“Item in your inventory”; with a quantity above 1, lower it to 1 and the total to the price of one, and add the rest as separate rows). Items in a storage
              unit show up here too.
            </p>
          )}
          <LedgerTable rows={rows} all={data.rows} sort={sort} busy={linking} onSort={setSort} onEdit={setEditing} onLink={link} />
        </>
      )}

      {importOpen && (
        <Dialog label="Import" locked={importing} onClose={() => setImportOpen(false)}>
          <PurchaseImport onImported={reload} onBusy={setImporting} />
        </Dialog>
      )}

      {data && depositsOpen && (
        <Dialog label="Deposits" onClose={() => setDepositsOpen(false)}>
          <Deposits deposits={data.deposits} onChanged={reload} />
        </Dialog>
      )}

      {data && editing && (
        <LedgerForm
          row={editing === 'new' ? null : editing}
          buys={editing === 'new' ? [] : linkRows(editing, data.rows, false)}
          deposits={data.deposits}
          eurUsd={data.eur_usd}
          onDone={() => {
            setEditing(null)
            reload()
          }}
          onStale={reload}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  )
}
