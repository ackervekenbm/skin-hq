// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { MATCHED_BY_PRICE, type ImportPreviewData, type PreviewRow } from '../shared/ledger'
import { formatEuro, formatFloat, formatUsd } from './format'
import { MatchGroup } from './ImportMatch'
import { acceptAll, formatDay, groupChoices, importCounts, isExclusive, type Picks } from './ledgerView'

type View = 'decide' | 'ready' | 'out'

const euroCell = (cents: number | null | undefined) => (cents == null ? '–' : formatEuro(cents))

type TableRow = Partial<Omit<PreviewRow, 'sold_cents'>> & { name: string; bought_cents?: number | null; sold_cents?: number | null }

function ImportTable({ rows, floats = false, dates = true }: { rows: TableRow[]; floats?: boolean; dates?: boolean }) {
  return (
    <table className="import-table">
      <thead>
        <tr>
          <th scope="col">Item</th>
          {floats && <th scope="col">Float</th>}
          <th scope="col">Bought</th>
          <th scope="col">Sold</th>
          {dates && (
            <th scope="col" className="hide-phone">
              Date
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => {
          const bought = r.spent_cents ?? r.bought_cents
          return (
            <tr key={r.line ?? i}>
              <td>
                {r.name}
                <small>
                  {[
                    r.line && `Line ${r.line}`,
                    r.qty && `${r.qty} copies`,
                    r.kind === 'consumable' && 'consumable',
                    r.status === 'update' && 'updates your list',
                    r.status === 'override' && 'replaces your manual edit',
                    r.reason !== MATCHED_BY_PRICE && r.reason,
                  ]
                    .filter(Boolean)
                    .join(', ')}
                </small>
              </td>
              {floats && <td>{r.float_value ? formatFloat(r.float_value) : '–'}</td>}
              <td>
                {euroCell(bought)}
                {r.usd_cents != null && <small>{formatUsd(r.usd_cents)}</small>}
                {r.previous_paid_cents != null && r.previous_paid_cents !== r.spent_cents && <small>was {formatEuro(r.previous_paid_cents)}</small>}
              </td>
              <td>{euroCell(r.sold_cents)}</td>
              {dates && <td className="hide-phone">{r.paid_at ? formatDay(r.paid_at) : '–'}</td>}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

/** Shows `before`, and after 3 seconds why it takes so long: dollar lines wait for the bank's rates. Mount it when the wait starts. */
export function Late({ before = null }: { before?: ReactNode }) {
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 3000)
    return () => clearTimeout(timer)
  }, [])
  return late ? <span className="hint">Getting exchange rates, this can take half a minute.</span> : before
}

/** A titled part of a view; nothing when it is empty. */
function Part({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null
  return (
    <section className="import-sec">
      <h3 className="dlg-heading">
        {title} <span className="ledger-count">{count}</span>
      </h3>
      {children}
    </section>
  )
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** The bar, the three views and the footer of a previewed file. Nothing moves while you decide. */
export function ImportPreview({
  preview,
  picks,
  busy,
  onPick,
  onAcceptAll,
  onImport,
  onCancel,
}: {
  preview: ImportPreviewData
  picks: Picks
  busy: boolean
  /** '' clears the line's pick. */
  onPick: (line: number, pick: string) => void
  onAcceptAll: () => void
  onImport: () => void
  onCancel: () => void
}) {
  const [picked, setView] = useState<View>(preview.choices.length ? 'decide' : 'ready')
  const view = picked === 'decide' && !preview.choices.length ? 'ready' : picked
  // Where "Next open line" goes on from.
  const last = useRef(0)
  const root = useRef<HTMLFieldSetElement>(null)
  const go = useRef<HTMLButtonElement>(null)

  const rows = new Map(preview.rows.map((r) => [r.line, r]))
  const asked = new Set(preview.choices.map((c) => c.line))
  const rest = preview.rows.filter((r) => !asked.has(r.line))
  const invalid = rest.filter((r) => r.status === 'invalid')
  const ready = rest.filter((r) => r.status !== 'invalid')
  const matched = ready.filter((r) => r.reason === MATCHED_BY_PRICE)
  const others = ready.filter((r) => r.reason !== MATCHED_BY_PRICE)
  const changed = others.filter((r) => r.status !== 'unchanged')
  const unchanged = others.filter((r) => r.status === 'unchanged')

  const groups = groupChoices(preview.choices)
  const suggested = groups.filter((g) => g.every((c) => c.suggest))
  const alone = groups.filter((g) => !g.every((c) => c.suggest))
  const taken = new Map(
    preview.choices.flatMap((c) => (picks[c.line] && isExclusive(picks[c.line]) ? [[picks[c.line], c.line] as const] : [])),
  )

  const left = preview.choices.filter((c) => !picks[c.line]).length
  const offered = Object.keys(acceptAll(preview, picks)).length - Object.keys(picks).length
  const { added, updated, skipped, toWrite } = importCounts(preview, picks)
  const sum = [
    [`${added} new`, updated && `${updated} updated`, skipped && `${skipped} skipped`].filter(Boolean).join(', ') + (left ? ' so far' : ''),
    invalid.length && `${invalid.length} can't be read`,
  ]
    .filter(Boolean)
    .join(', ')

  const pick = (line: number, value: string) => {
    last.current = value ? line : 0
    // At once, so whoever cleared a line can focus the freed option.
    flushSync(() => onPick(line, value))
  }

  const next = () => {
    flushSync(() => setView('decide'))
    const all = [...root.current!.querySelectorAll<HTMLElement>('.match-line')]
    const open = all.filter((el) => el.classList.contains('match-open'))
    const at = all.findIndex((el) => Number(el.dataset.line) === last.current)
    const to = open.find((el) => all.indexOf(el) > at) ?? open[0]
    if (!to) return
    last.current = Number(to.dataset.line)
    to.scrollIntoView({ block: 'center' })
    to.querySelector<HTMLElement>('input:not(:disabled)')?.focus({ preventScroll: true })
  }

  const tab = (id: View, label: string, count: number) => (
    <button type="button" className="btn btn-ghost btn-sm" aria-pressed={view === id} onClick={() => setView(id)}>
      {label} <span className="ledger-count">{count}</span>
    </button>
  )

  const part = (title: string, list: typeof groups, hint?: string) => (
    <Part title={title} count={list.flat().length}>
      {hint && <p className="hint">{hint}</p>}
      {list.map((g) => (
        <MatchGroup key={g[0].line} lines={g} rows={rows} picks={picks} taken={taken} onPick={pick} />
      ))}
    </Part>
  )

  return (
    <fieldset ref={root} className="dlg-main" disabled={busy}>
      <div className="import-bar">
        <div className="seg" role="group" aria-label="Show">
          {preview.choices.length > 0 && tab('decide', 'Decide', preview.choices.length)}
          {tab('ready', 'Ready', ready.length)}
          {tab('out', 'Left out', invalid.length + preview.missing.length)}
        </div>
        {offered > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={`Accept ${plural(offered, 'suggestion')}`}
            onClick={() => {
              flushSync(onAcceptAll)
              if (Object.keys(acceptAll(preview, picks)).length < preview.choices.length) next()
              else go.current?.focus()
            }}
          >
            <span>
              Accept {offered}
              <span className="long"> {offered === 1 ? 'suggestion' : 'suggestions'}</span>
            </span>
          </button>
        )}
      </div>

      {/* Keyed by view: each one starts at its top. */}
      <div className="dlg-body" key={view}>
        {view === 'decide' && (
          <>
            {!preview.synced && (
              <p className="dlg-note">
                Your inventory has not been read since SkinHQ started, so fewer lines match. Close this, sync, and import again.
              </p>
            )}
            <p className="import-help">
              Pick which copy each line of your sheet is. <b>Used</b>: traded up or opened. <b>To check later</b>: you may still have it, for
              example in a storage unit. <b>Skip</b>: leave the line out.
            </p>
            {part('Only you know', alone)}
            {part('With a suggestion', suggested, 'The dashed option is the suggestion.')}
          </>
        )}
        {view === 'ready' && (
          <>
            {ready.length === 0 && <p className="muted">Nothing is ready yet: every line waits for your choice.</p>}
            <Part title="Matched by price and float" count={matched.length}>
              <p className="hint">
                The file has as many buys of these skins as you have copies: the highest price went to the lowest float, the least worn.
              </p>
              <ImportTable rows={matched} floats={matched.some((r) => r.float_value)} />
            </Part>
            <Part title="Added or updated" count={changed.length}>
              <ImportTable rows={changed} />
            </Part>
            <Part title="Already on your list, nothing changes" count={unchanged.length}>
              <ImportTable rows={unchanged} />
            </Part>
          </>
        )}
        {view === 'out' && (
          <>
            {invalid.length + preview.missing.length === 0 && <p className="muted">Nothing is left out.</p>}
            <Part title="Not imported: the line can't be read" count={invalid.length}>
              <table className="import-table">
                <tbody>
                  {invalid.map((r) => (
                    <tr key={r.line}>
                      <td>
                        {r.name}
                        <small>Line {r.line}</small>
                      </td>
                      <td className="import-why">{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Part>
            <Part title="From an earlier import, not in this file" count={preview.missing.length}>
              <p className="hint">They stay on your list.</p>
              <ImportTable rows={preview.missing} dates={false} />
            </Part>
          </>
        )}
      </div>

      <footer className="dlg-foot">
        <div className="import-progress" aria-hidden="true">
          <i style={{ width: `${preview.choices.length ? (100 * (preview.choices.length - left)) / preview.choices.length : 100}%` }} />
        </div>
        <div className="dlg-actions import-actions">
          <div className="import-sum" aria-live="polite">
            <strong>{busy ? 'Importing…' : left ? `${plural(left, 'line')} left to decide` : 'Ready to import'}</strong>
            {busy ? <Late before={sum} /> : sum}
          </div>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          {left > 0 && (
            <button type="button" className="btn btn-ghost" onClick={next}>
              Next open line
            </button>
          )}
          <button
            ref={go}
            type="button"
            className="btn btn-primary"
            disabled={busy || left > 0 || (toWrite === 0 && preview.links === 0)}
            onClick={onImport}
          >
            {`Import ${plural(toWrite, 'row')}`}
          </button>
        </div>
      </footer>
    </fieldset>
  )
}
