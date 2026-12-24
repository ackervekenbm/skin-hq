// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState } from 'react'
import type { ImportChoice, ImportCopy, ImportPreviewData, ImportResult, ImportStatus, PreviewRow } from '../shared/ledger'
import { postJson } from './api'
import { decodeText, formatEuro, formatFloat, formatUsd } from './format'
import { acceptAll, type Picks } from './ledgerView'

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

const choiceOf = (pick: string): ImportChoice => (pick.startsWith('a:') ? { assetid: pick.slice(2) } : (pick as 'used' | 'check' | 'skip'))

/** Picks that a fresh preview still offers. */
const stillValid = (picks: Picks, preview: ImportPreviewData): Picks =>
  Object.fromEntries(
    preview.choices.flatMap((c) => {
      const p = picks[c.line]
      return p && (!p.startsWith('a:') || c.options.some((o) => `a:${o.assetid}` === p)) ? [[c.line, p]] : []
    }),
  )

function copyLabel(o: ImportCopy): string {
  const wear = /\(([^)]*)\)$/.exec(o.name)?.[1]
  const which = o.float_value ? `float ${formatFloat(o.float_value)}` : `asset …${o.assetid.slice(-4)}`
  const has = o.paid_cents == null ? '' : `, already has a price of ${formatEuro(o.paid_cents)}`
  return `${wear ?? o.name}, ${which}${has}`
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
        <span>{totals.rows} rows in the file</span>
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
                      {c.options.map((o) => {
                        const value = `a:${o.assetid}`
                        const elsewhere = picks[c.line] !== value && taken.has(value)
                        return (
                          <option key={o.assetid} value={value} disabled={elsewhere}>
                            {copyLabel(o)}
                            {elsewhere && ' (chosen on another row)'}
                          </option>
                        )
                      })}
                      {c.name && <option value="used">Used (traded up, opened)</option>}
                      {c.name && <option value="check">To check later</option>}
                      <option value="skip">Skip</option>
                    </select>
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

  const run = async (text: string, commit: boolean) => {
    setBusy(true)
    if (commit) onBusy(true)
    setError(null)
    try {
      const choices = Object.fromEntries(Object.entries(picks).map(([line, p]) => [line, choiceOf(p)]))
      const r = await postJson<ImportResult>('/api/purchases/import', commit ? { csv: text, commit, expect: preview?.check, choices } : { csv: text })
      if (commit) {
        setPreview(null)
        setCsv(null)
        setSaved(r.saved)
        onImported()
      } else {
        setPreview(r)
        setPicks((p) => stillValid(p, r))
      }
    } catch (err) {
      const msg = (err as Error).message
      // A failed commit (usually 409: something changed) shows the fresh preview.
      if (commit) await run(text, false)
      else setPreview(null)
      setError(msg)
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
        source, notes, qty or assetid (see the README). You see what changes before anything is saved, and an import never deletes.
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
          onAcceptAll={() => setPicks(acceptAll(preview))}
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
