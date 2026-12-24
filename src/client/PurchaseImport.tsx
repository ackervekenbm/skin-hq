// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState } from 'react'
import type { ImportCopy, ImportListRow, ImportPreviewData, ImportResult, ImportStatus, PreviewRow } from '../shared/ledger'
import { postJson } from './api'
import { decodeText, formatEuro, formatFloat, formatUsd } from './format'
import { acceptAll, choiceOf, formatDay, isExclusive, refreshedMessage, STATUS_LABEL, type Picks } from './ledgerView'

const LABEL: Record<ImportStatus, string> = {
  new: 'new',
  update: 'update',
  override: 'overrides manual edit',
  unchanged: 'unchanged',
  ambiguous: 'needs a choice',
  unmatched: 'not matched',
  invalid: 'invalid',
}
const MAX_BYTES = 1024 * 1024

/** Picks that a fresh preview still offers. */
const stillValid = (picks: Picks, preview: ImportPreviewData): Picks =>
  Object.fromEntries(
    preview.choices.flatMap((c) => {
      const p = picks[c.line]
      const offered = c.same
        ? p === 'new' || c.same.some((r) => `r:${r.id}` === p)
        : p === 'used' || p === 'check' || c.options.some((o) => `a:${o.assetid}` === p)
      return p && (p === 'skip' || offered) ? [[c.line, p]] : []
    }),
  )

// What matters most comes first: a select cuts a long option off.
function copyLabel(o: ImportCopy, line: string): string {
  const wear = /\(([^)]*)\)$/.exec(o.name)?.[1]
  const which = o.float_value ? `float ${formatFloat(o.float_value)}` : `asset …${o.assetid.slice(-4)}`
  const has = o.paid_cents == null ? '' : `Has ${formatEuro(o.paid_cents)} · `
  const st = /stattrak/i.test(o.name)
  const version = st ? 'StatTrak™ ' : /stattrak|^st\s/i.test(line) ? 'not StatTrak™, ' : ''
  return `${has}${wear ? version + wear : o.name}, ${which}`
}

function rowLabel(r: ImportListRow): string {
  return [
    `Same as: ${r.status === 'owned' ? 'still in your inventory' : STATUS_LABEL[r.status]}`,
    r.bought_cents != null && `bought ${formatEuro(r.bought_cents)}${r.bought_at ? ` on ${formatDay(r.bought_at)}` : ''}`,
    r.sold_cents != null && `sold ${formatEuro(r.sold_cents)}${r.sold_at ? ` on ${formatDay(r.sold_at)}` : ''}`,
    r.float_value ? `float ${formatFloat(r.float_value)}` : null,
    r.name,
  ]
    .filter(Boolean)
    .join(' · ')
}

function amounts(r: PreviewRow): string {
  return [
    `line ${r.line}`,
    r.qty && `${r.qty}×`,
    r.spent_cents != null &&
      `${r.kind === 'consumable' ? 'consumable, ' : ''}bought ${formatEuro(r.spent_cents)}${r.usd_cents != null ? ` (${formatUsd(r.usd_cents)})` : ''}`,
    r.previous_paid_cents != null && r.previous_paid_cents !== r.spent_cents && `was ${formatEuro(r.previous_paid_cents)}`,
    r.sold_cents != null && `sold ${formatEuro(r.sold_cents)}`,
    r.paid_at,
  ]
    .filter(Boolean)
    .join(' · ')
}

function Rows({ rows }: { rows: PreviewRow[] }) {
  return (
    <ul className="import-list">
      {rows.map((r) => (
        <li key={r.line}>
          {r.name}
          <span className="ledger-sub">
            {amounts(r)} · {LABEL[r.status]}
            {r.reason && `: ${r.reason}`}
          </span>
        </li>
      ))}
    </ul>
  )
}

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
  onPick: (line: number, pick: string) => void
  onAcceptAll: () => void
  onImport: () => void
  onCancel: () => void
}) {
  const byLine = new Map(preview.rows.map((r) => [r.line, r]))
  const asked = new Set(preview.choices.map((c) => c.line))
  const rest = preview.rows.filter((r) => !asked.has(r.line))
  const changed = rest.filter((r) => r.status === 'new' || r.status === 'update' || r.status === 'override')
  const unchanged = rest.filter((r) => r.status === 'unchanged')
  const invalid = rest.filter((r) => r.status === 'invalid')
  const taken = new Set(Object.values(picks))
  const left = preview.choices.filter((c) => !picks[c.line]).length
  const { new: added, update, override } = preview.summary
  const toWrite = added + update + override + preview.choices.filter((c) => picks[c.line] && picks[c.line] !== 'skip').length
  const { totals } = preview
  return (
    <>
      <p className="ledger-totals">
        <span>
          {totals.rows + preview.summary.invalid} rows read, {preview.summary.invalid} invalid
        </span>
        <span>Spent {formatEuro(totals.spent_cents)}</span>
        <span>Received {formatEuro(totals.received_cents)}</span>
      </p>

      {preview.choices.length > 0 && (
        <section aria-label="Needs a choice">
          <h4 className="settings-heading">Needs a choice ({preview.choices.length})</h4>
          <p className="settings-sub">
            {preview.synced
              ? 'Items in a storage unit are not in your inventory: pick “To check later” for those, not “Used”.'
              : 'Your inventory has not been read since SkinHQ started. Sync first to match more rows; items in a storage unit never show up.'}
          </p>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onAcceptAll}>
            Accept all suggestions
          </button>
          <ul className="import-list">
            {preview.choices.map((c) => {
              const r = byLine.get(c.line)!
              return (
                <li key={c.line}>
                  <label className="field">
                    <span className="import-name">
                      {c.name}
                      {c.copies > 1 && ` (${c.copies} copies)`}
                    </span>
                    <span>
                      {amounts(r)}
                      {r.reason && ` · ${r.reason}`}
                    </span>
                    <select value={picks[c.line] ?? ''} disabled={busy} onChange={(e) => onPick(c.line, e.target.value)}>
                      <option value="">Choose…</option>
                      {(c.same
                        ? c.same.map((r) => ({ value: `r:${r.id}`, text: rowLabel(r) }))
                        : c.options.map((o) => ({ value: `a:${o.assetid}`, text: copyLabel(o, c.name) }))
                      ).map(({ value, text }) => {
                        const elsewhere = picks[c.line] !== value && taken.has(value)
                        return (
                          <option key={value} value={value} disabled={elsewhere}>
                            {text}
                            {elsewhere && ' (chosen on another row)'}
                          </option>
                        )
                      })}
                      {c.same && <option value="new">Add as a new row</option>}
                      {!c.same && c.name && <option value="used">Used (traded up, opened)</option>}
                      {!c.same && c.name && <option value="check">To check later</option>}
                      <option value="skip">Skip</option>
                    </select>
                    {/* The closed select cuts a long label off: the pick in full, under it. */}
                    {picks[c.line] && isExclusive(picks[c.line]) && (
                      <span>
                        {c.same
                          ? c.same.filter((r) => `r:${r.id}` === picks[c.line]).map(rowLabel)
                          : c.options.filter((o) => `a:${o.assetid}` === picks[c.line]).map((o) => copyLabel(o, c.name))}
                      </span>
                    )}
                  </label>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {changed.length > 0 && (
        <section aria-label="Added or updated">
          <h4 className="settings-heading">Added or updated ({changed.length})</h4>
          <Rows rows={changed} />
        </section>
      )}
      {unchanged.length > 0 && (
        <details>
          <summary>Unchanged ({unchanged.length})</summary>
          <Rows rows={unchanged} />
        </details>
      )}
      {invalid.length > 0 && (
        <section aria-label="Invalid">
          <h4 className="settings-heading">Invalid, not imported ({invalid.length})</h4>
          <Rows rows={invalid} />
        </section>
      )}
      {preview.missing.length > 0 && (
        <details>
          <summary>From an earlier import, not in this file ({preview.missing.length}). They stay on your list.</summary>
          <ul className="import-list">
            {preview.missing.map((m) => (
              <li key={m.id}>
                {m.name}
                <span className="ledger-sub">
                  {[m.bought_cents != null && `bought ${formatEuro(m.bought_cents)}`, m.sold_cents != null && `sold ${formatEuro(m.sold_cents)}`]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <p className="hint" aria-live="polite">
        {left > 0 ? `${left} row${left === 1 ? ' still needs' : 's still need'} a choice.` : ''}
      </p>
      <div className="settings-row">
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || left > 0 || (toWrite === 0 && preview.links === 0)} onClick={onImport}>
          {`Import ${toWrite} row${toWrite === 1 ? '' : 's'}`}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </>
  )
}

/** Pick a CSV, see what it would change, choose where it is unsure, then import it. */
export function PurchaseImport({ onImported, onBusy }: { onImported: () => void; onBusy: (busy: boolean) => void }) {
  const [csv, setCsv] = useState<string | null>(null)
  const [preview, setPreview] = useState<ImportResult | null>(null)
  const [picks, setPicks] = useState<Picks>({})
  const [saved, setSaved] = useState<ImportResult['saved'] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = async (text: string) => {
    const r = await postJson<ImportResult>('/api/purchases/import', { csv: text })
    setPreview(r)
    setPicks((p) => stillValid(p, r))
  }

  const run = async (text: string, commit: boolean) => {
    setBusy(true)
    onBusy(commit)
    setError(null)
    try {
      if (!commit) return await load(text)
      const choices = Object.fromEntries(Object.entries(picks).map(([line, p]) => [line, choiceOf(p)]))
      const r = await postJson<ImportResult>('/api/purchases/import', { csv: text, commit, expect: preview?.check, choices })
      setPreview(null)
      setCsv(null)
      setSaved(r.saved)
      onImported()
    } catch (err) {
      const msg = (err as Error).message
      if (!commit) {
        setPreview(null)
        setError(msg)
        return
      }
      // A refused commit (usually 409: something changed) shows the fresh preview.
      try {
        await load(text)
        setError(refreshedMessage(msg))
      } catch (again) {
        setPreview(null)
        setError((again as Error).message)
      }
    } finally {
      setBusy(false)
      onBusy(false)
    }
  }

  const pick = async (file: File | undefined) => {
    setPreview(null)
    setPicks({})
    setSaved(null)
    setError(null)
    if (!file) return
    if (file.size > MAX_BYTES) {
      setError('The file is larger than 1 MB.')
      return
    }
    const text = decodeText(await file.arrayBuffer())
    setCsv(text)
    await run(text, false)
  }

  const added = saved?.filter((s) => !s.updated).length ?? 0
  return (
    <>
      <h3 className="ledger-dialog-title">Import from a spreadsheet</h3>
      <p className="settings-sub">
        A CSV export with the columns name and price or sold, and optionally float, wear, date, sold date, total, currency, type,
        source, notes, qty or assetid (see the README). You see what changes before anything is saved, and an import never deletes. After an
        import, change things here in the app: a changed sheet line will ask you what to do.
      </p>
      <label className="field">
        CSV file
        <input
          type="file"
          accept=".csv,.tsv,.txt,text/csv"
          disabled={busy}
          onChange={(e) => {
            void pick(e.target.files?.[0])
            e.target.value = '' // so picking the same file again previews it again
          }}
        />
      </label>
      {busy && !preview && <p className="muted">Reading…</p>}
      {error && (
        <p className="hint hint-err" role="alert">
          {error}
        </p>
      )}
      {saved && (
        <div role="status">
          <p className="hint">
            {saved.length === 0 ? 'Nothing to change: your list already has this file.' : `Imported: ${added} added, ${saved.length - added} updated.`}
          </p>
          <ul className="import-list">
            {saved.map((s, i) => (
              <li key={i}>
                {s.name}
                <span className="ledger-sub">{s.updated ? 'updated' : 'added'}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview && (
        <ImportPreview
          preview={preview}
          picks={picks}
          busy={busy}
          onPick={(line, value) => setPicks((p) => ({ ...p, [line]: value }))}
          onAcceptAll={() => setPicks((p) => acceptAll(preview, p))}
          onImport={() => csv && void run(csv, true)}
          onCancel={() => {
            setPreview(null)
            setPicks({})
          }}
        />
      )}
    </>
  )
}
