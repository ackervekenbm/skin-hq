// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// The lines an import cannot place: what the sheet says, and every answer as a radio button.

import type { ReactNode } from 'react'
import type { ImportCopy, ImportListRow, PendingRow, PreviewRow } from '../shared/ledger'
import { formatEuro, formatFloat, formatUsd } from './format'
import { formatDay, pickOf, type Picks } from './ledgerView'

const isStatTrak = (name: string) => /stattrak|^st\s/i.test(name)
const wearOf = (name: string) => /\(([^)]*)\)$/.exec(name)?.[1]

/** Lowest float first, copies without one last. */
const byFloat = (copies: ImportCopy[]) => [...copies].sort((a, b) => (a.float_value || Infinity) - (b.float_value || Infinity) || 0)

const STATUS_WORD: Record<ImportListRow['status'], string> = {
  owned: 'still owned',
  sold: 'sold',
  check: 'to check',
  used: 'used',
  consumable: 'consumable',
}

interface LineProps {
  choice: PendingRow
  row: PreviewRow
  picks: Picks
  /** Which line has picked each copy or row. */
  taken: ReadonlyMap<string, number>
  onPick: (line: number, pick: string) => void
}

function MatchLine({ choice: c, row: r, picks, taken, onPick, showReason }: LineProps & { showReason: boolean }) {
  const pick = picks[c.line]
  const version = c.options.some((o) => isStatTrak(o.name) !== isStatTrak(c.name))
  const wears = new Set([wearOf(c.name), ...c.options.map((o) => wearOf(o.name))]).size > 1
  const says = [
    c.copies > 1 && `${c.copies} copies`,
    r.spent_cents != null && `${formatEuro(r.spent_cents)}${r.usd_cents != null ? ` (${formatUsd(r.usd_cents)})` : ''}`,
    r.sold_cents != null && `sold ${formatEuro(r.sold_cents)}`,
  ]
    .filter(Boolean)
    .join(', ')

  const option = (value: string, body: ReactNode, out = false) => {
    const other = taken.get(value)
    const elsewhere = other != null && other !== c.line
    const suggested = c.suggest != null && pickOf(c.suggest) === value
    return (
      <label
        key={value}
        className={`opt${out ? ' opt-out' : ''}${suggested ? ' opt-hint' : ''}${elsewhere ? ' opt-taken' : ''}`}
        title={elsewhere ? `Chosen on line ${other}` : undefined}
      >
        <input
          type="radio"
          name={`line-${c.line}`}
          value={value}
          checked={pick === value}
          disabled={elsewhere}
          onChange={() => onPick(c.line, value)}
        />
        {body}
        {elsewhere && <small className="sr-only">chosen on line {other}</small>}
        {suggested && <small className="sr-only">suggested</small>}
      </label>
    )
  }

  const same = (s: ImportListRow) => {
    const amounts = [s.bought_cents != null && `Bought ${formatEuro(s.bought_cents)}`, s.sold_cents != null && `sold ${formatEuro(s.sold_cents)}`]
      .filter(Boolean)
      .join(', ')
    const about = [
      s.bought_at && formatDay(s.bought_at),
      s.float_value && `float ${formatFloat(s.float_value)}`,
      s.status === 'sold' && s.sold_at ? `sold ${formatDay(s.sold_at)}` : STATUS_WORD[s.status],
    ]
      .filter(Boolean)
      .join(', ')
    const equal = amounts !== '' && s.bought_cents === (r.spent_cents ?? null) && s.sold_cents === (r.sold_cents ?? null)
    return option(
      `r:${s.id}`,
      <>
        <span>{amounts || 'No amounts'}</span>
        <small>{about}</small>
        {s.name !== c.name && <small>{s.name}</small>}
        {equal && <small className="same">Same amounts as the sheet</small>}
      </>,
    )
  }

  const copy = (o: ImportCopy) =>
    option(
      `a:${o.assetid}`,
      <>
        {version && (
          <span className={isStatTrak(o.name) ? 'version' : 'version version-not'}>{isStatTrak(o.name) ? 'StatTrak™' : 'Not StatTrak™'}</span>
        )}
        <span className="float">{o.float_value ? formatFloat(o.float_value) : `…${o.assetid.slice(-4)}`}</span>
        {wears && wearOf(o.name) && <small>{wearOf(o.name)}</small>}
        {o.paid_cents != null && <small>has {formatEuro(o.paid_cents)}</small>}
      </>,
    )

  const ways: Array<[string, string]> = [
    ...(c.same ? [['new', 'Add as new'] as [string, string]] : !c.nameless ? ([['used', 'Used'], ['check', 'To check later']] as Array<[string, string]>) : []),
    ['skip', 'Skip'],
  ]

  return (
    <fieldset
      className={`match-line${pick ? '' : ' match-open'}`}
      data-line={c.line}
      role="radiogroup"
      aria-label={[`Line ${c.line}`, c.name, says].filter(Boolean).join(', ')}
    >
      <div className="match-says">
        <strong>{says}</strong>
        <span>
          {[`Line ${c.line}`, r.paid_at && formatDay(r.paid_at), r.kind === 'consumable' && 'consumable'].filter(Boolean).join(', ')}
          {showReason && r.reason && (
            <>
              <br />
              {r.reason}
            </>
          )}
        </span>
      </div>
      <div className={c.same ? 'opts opts-rows' : 'opts'}>{c.same ? c.same.map(same) : byFloat(c.options).map(copy)}</div>
      <div className="opts">{ways.map(([value, text]) => option(value, text, true))}</div>
      {pick && (
        <button
          type="button"
          className="btn btn-icon match-clear"
          aria-label={`Clear the choice for line ${c.line}`}
          title="Clear"
          onClick={(e) => {
            const line = e.currentTarget.closest<HTMLElement>('.match-line')
            onPick(c.line, '')
            line?.querySelector<HTMLElement>('input:not(:disabled)')?.focus()
          }}
        >
          ×
        </button>
      )}
    </fieldset>
  )
}

/** Lines with one name and the same copies on offer, under one heading. */
export function MatchGroup({
  lines,
  rows,
  picks,
  taken,
  onPick,
}: Omit<LineProps, 'choice' | 'row'> & { lines: PendingRow[]; rows: ReadonlyMap<number, PreviewRow> }) {
  const reasons = new Set(lines.map((c) => rows.get(c.line)!.reason))
  const [reason] = reasons
  return (
    <section className="match">
      <div className="match-head">
        <h4>{lines[0].name}</h4>
        {reasons.size === 1 && reason && <p>{reason[0].toUpperCase() + reason.slice(1)}</p>}
      </div>
      {lines.map((c) => (
        <MatchLine key={c.line} choice={c} row={rows.get(c.line)!} picks={picks} taken={taken} onPick={onPick} showReason={reasons.size > 1} />
      ))}
    </section>
  )
}
