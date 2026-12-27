// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { Deposit, LedgerTotals, SteamSale } from '../shared/ledger'
import { api, postJson } from './api'
import { Deposits } from './Deposits'
import { formatEuro } from './format'
import { LedgerForm } from './LedgerForm'
import { LedgerTable } from './LedgerTable'
import { PurchaseImport } from './PurchaseImport'
import { SalesToConfirm } from './SalesToConfirm'
import {
  LEDGER_FILTERS,
  linkRows,
  pnlClass,
  questionsOf,
  signedEuro,
  viewRows,
  type Answer,
  type LedgerFilter,
  type Sort,
  type ViewRow,
} from './ledgerView'

interface LedgerData {
  rows: ViewRow[]
  totals: LedgerTotals
  deposits: Deposit[]
  eur_usd: number
  steam_sales: SteamSale[]
}

/** One figure with the smaller ones that explain it. */
function Figure({ label, sum, tone, notes }: { label: string; sum: string; tone?: string; notes: string[] }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className={tone ? `sum ${tone}` : 'sum'}>{sum}</dd>
      {notes.map((n) => (
        <dd key={n}>{n}</dd>
      ))}
    </div>
  )
}

export function Totals({ t }: { t: LedgerTotals }) {
  return (
    <dl className="ledger-totals">
      <Figure label="Spent" sum={formatEuro(t.spent_cents)} notes={[`${formatEuro(t.consumables_cents)} on consumables`, `${formatEuro(t.used_cents)} used up`]} />
      <Figure label="Received" sum={formatEuro(t.received_cents)} notes={[`${formatEuro(t.unpriced_received_cents)} without a buy price`]} />
      <Figure label="Net" sum={signedEuro(t.net_cents)} tone={pnlClass(t.net_cents)} notes={['received minus spent']} />
      <Figure label="Profit on sales" sum={signedEuro(t.profit_cents)} tone={pnlClass(t.profit_cents)} notes={['where both prices are known']} />
    </dl>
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
  // The dialog was opened to add a buy price: it starts at Bought.
  const [atBought, setAtBought] = useState(false)
  const [depositsOpen, setDepositsOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)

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
  const empty = data?.rows.length === 0
  const questions = data ? questionsOf(data.rows, data.steam_sales) : []
  const [allAsks, setAllAsks] = useState(false)

  const [linking, setLinking] = useState(false)
  // A refused answer, shown inside its question.
  const [refused, setRefused] = useState<{ id: string; text: string } | null>(null)
  const [retrying, setRetrying] = useState(false)
  // Where focus goes once the fresh list is on screen: that question itself, never one of its answers, else the heading.
  const [focusOn, setFocusOn] = useState<{ id: string | null } | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const filtersRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!focusOn) return
    const ask = focusOn.id == null ? null : document.querySelector<HTMLElement>(`[data-ask="${focusOn.id}"]`)
    ;(ask ?? headingRef.current)?.focus()
  }, [focusOn])

  // One answer to a question: reload, then on to the next one.
  const send = (ask: string, next: string | null, url: string, body: object) => {
    setLinking(true)
    setRefused(null)
    void postJson(url, body)
      .then(
        async () => {
          await load()
          setFocusOn({ id: next })
        },
        async (err: Error) => {
          await load()
          setRefused({ id: ask, text: err.message })
          setFocusOn({ id: ask })
        },
      )
      .finally(() => {
        // The next question slides under the pointer: a double click must not answer it too.
        setTimeout(() => setLinking(false), 500)
        onChanged()
      })
  }

  const retry = () => {
    setError(null)
    setRetrying(true)
    void load().then(() => {
      setRetrying(false)
      setFocusOn({ id: null })
    })
  }

  const answer = (id: string, { url, body }: Answer) => {
    const asked = questions.map((q) => q.id)
    const at = asked.indexOf(id)
    send(id, asked[at + 1] ?? asked[at - 1] ?? null, url, body)
  }

  // The table's "To confirm": open the whole list and go to that row's question.
  const toQuestion = (row: number) => {
    flushSync(() => setAllAsks(true))
    const ask = document.querySelector<HTMLElement>(`[data-ask="${row}"]`)
    ask?.scrollIntoView({ block: 'center' })
    ask?.focus({ preventScroll: true })
  }

  const showEverything = () => {
    flushSync(() => {
      setFilter('all')
      setQuery('')
    })
    filtersRef.current?.querySelector('button')?.focus()
  }

  return (
    <section className="workspace">
      <div className="ledger-title">
        <h2 ref={headingRef} tabIndex={-1}>
          Buys &amp; sales
        </h2>
        <div className="ledger-head-actions">
          <button type="button" className="btn btn-ghost" disabled={!data} onClick={() => setImportOpen(true)}>
            Import
          </button>
          <button type="button" className="btn btn-ghost" disabled={!data} onClick={() => setDepositsOpen(true)}>
            Deposits
          </button>
          {/* An empty list has its own filled button. */}
          <button type="button" className={`btn ${empty ? 'btn-ghost' : 'btn-primary'}`} disabled={!data} onClick={() => setEditing('new')}>
            Add
          </button>
        </div>
      </div>

      {error && (
        <div className="ledger-failed" role="alert">
          <span>
            {data ? 'Something went wrong' : 'Your list could not be loaded'}: {error}
          </span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={retry}>
            Try again
          </button>
        </div>
      )}
      {/* Its question is gone from the fresh list: say it here. */}
      {refused && !questions.some((q) => q.id === refused.id) && (
        <div className="ledger-failed" role="alert">
          <span>Something went wrong: {refused.text}</span>
        </div>
      )}
      {(retrying || (!data && !error)) && (
        <p className="ledger-none" role="status">
          Loading your list…
        </p>
      )}

      {data && (
        <>
          {data.rows.length > 0 && <Totals t={data.totals} />}
          <SalesToConfirm
            questions={questions}
            showAll={allAsks}
            busy={linking}
            refused={refused}
            onShowAll={setAllAsks}
            onAnswer={answer}
          />
        </>
      )}

      {data && data.rows.length === 0 && (
        <div className="ledger-none">
          <p>Nothing here yet. Import the spreadsheet you keep now, or add your first buy by hand.</p>
          <button type="button" className="btn btn-primary" onClick={() => setImportOpen(true)}>
            Import a spreadsheet
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setEditing('new')}>
            Add a buy
          </button>
        </div>
      )}

      {data && data.rows.length > 0 && (
        <>
          <div className="ledger-tools">
            <div ref={filtersRef} className="seg" role="group" aria-label="Show">
              {LEDGER_FILTERS.map((f) => (
                <button key={f.id} type="button" className="btn btn-ghost btn-sm" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                  {f.label} <span className="ledger-count">{data.rows.filter(f.match).length}</span>
                </button>
              ))}
            </div>
            <p className="ledger-shown" aria-live="polite">
              {rows.length === data.rows.length ? '' : `${rows.length} of ${data.rows.length}`}
            </p>
            <input
              type="search"
              className="grid-search"
              placeholder="Search name, place, notes…"
              aria-label="Search buys and sales"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {filter === 'check' && rows.some((r) => r.status === 'check') && (
            <p className="dlg-note">
              These are not in your inventory and not marked sold or used; items in a storage unit show up here too. Open one to say what happened, or
              to link it to an item you have. Linking needs a quantity of 1: lower it, set the total to the price of one, and add the rest as separate
              rows.
            </p>
          )}
          {rows.length === 0 ? (
            <div className="ledger-none">
              <p>
                Nothing matches{query.trim() && ` “${query.trim()}”`}
                {filter !== 'all' && ` in ${LEDGER_FILTERS.find((f) => f.id === filter)!.label}`}.
              </p>
              <button type="button" className="btn btn-ghost" onClick={showEverything}>
                Show everything
              </button>
            </div>
          ) : (
            <LedgerTable rows={rows} all={data.rows} sort={sort} onSort={setSort} onEdit={(row, toBought) => {
              // With buys to link, the question about them comes first.
              setAtBought(!!toBought && !linkRows(row, data.rows, false).length)
              setEditing(row)
            }} onConfirm={toQuestion} />
          )}
        </>
      )}

      {importOpen && <PurchaseImport onImported={reload} onClose={() => setImportOpen(false)} />}

      {data && depositsOpen && <Deposits deposits={data.deposits} onChanged={reload} onClose={() => setDepositsOpen(false)} />}

      {data && editing && (
        <LedgerForm
          row={editing === 'new' ? null : editing}
          buys={editing === 'new' ? [] : linkRows(editing, data.rows, false)}
          deposits={data.deposits}
          eurUsd={data.eur_usd}
          atBought={atBought}
          onDone={() => {
            // Close on the fresh list, so the dialog knows whether its opener is still there.
            void load().then(() => setEditing(null))
            onChanged()
          }}
          onStale={reload}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  )
}
