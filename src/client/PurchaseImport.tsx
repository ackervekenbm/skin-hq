// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState } from 'react'
import { postJson } from './api'
import { decodeText, formatAmount } from './format'

type Status = 'new' | 'update' | 'override' | 'unchanged' | 'ambiguous' | 'unmatched' | 'invalid'

interface ImportResult {
  summary: Record<Status, number>
  rows: Array<{ line: number; name: string; status: Status; reason?: string; paid_cents?: number; previous_paid_cents?: number; paid_at?: string }>
  committed: number
  /** Fingerprint of the plan; a commit sends it back and gets 409 if the plan changed. */
  check: string
}

const LABEL: Record<Status, string> = {
  new: 'new',
  update: 'update',
  override: 'overrides manual edit',
  unchanged: 'unchanged',
  ambiguous: 'ambiguous',
  unmatched: 'not matched',
  invalid: 'invalid',
}
const MAX_BYTES = 1024 * 1024

/** Settings section: pick a CSV, see what it would change, then import it. */
export function PurchaseImport({ onImported }: { onImported: () => void }) {
  const [csv, setCsv] = useState<string | null>(null)
  const [preview, setPreview] = useState<ImportResult | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = async (text: string, commit: boolean) => {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const r = await postJson<ImportResult>('/api/purchases/import', commit ? { csv: text, commit, expect: preview?.check } : { csv: text })
      if (commit) {
        setPreview(null)
        setCsv(null)
        setMessage(`Imported ${r.committed} purchase price${r.committed === 1 ? '' : 's'}.`)
        onImported()
      } else setPreview(r)
    } catch (err) {
      const msg = (err as Error).message
      // A failed commit (usually 409: the inventory changed) shows the fresh preview.
      if (commit) await run(text, false)
      else setPreview(null)
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  const pick = async (file: File | undefined) => {
    setPreview(null)
    setMessage(null)
    if (!file) return
    if (file.size > MAX_BYTES) {
      setError('The file is larger than 1 MB.')
      return
    }
    const text = decodeText(await file.arrayBuffer())
    setCsv(text)
    await run(text, false)
  }

  const toWrite = preview ? preview.summary.new + preview.summary.update + preview.summary.override : 0
  const shown = preview?.rows.filter((r) => r.status !== 'unchanged') ?? []

  return (
    <section className="settings-sec">
      <span className="settings-heading">Purchase prices</span>
      <p className="settings-sub">
        Import what you paid from a CSV export of your spreadsheet (columns: name, price, and optionally float, wear, date, source,
        notes, qty or assetid; see the README). You see what changes before anything is saved, and an import never deletes.
      </p>
      <div className="settings-row">
        <input
          type="file"
          accept=".csv,.tsv,.txt,text/csv"
          aria-label="Purchase prices CSV"
          disabled={busy}
          onChange={(e) => {
            void pick(e.target.files?.[0])
            e.target.value = '' // so picking the same file again previews it again
          }}
        />
      </div>
      {error && <p className="hint hint-err">{error}</p>}
      {message && <p className="hint">{message}</p>}
      {preview && (
        <>
          <p className="hint">
            {(Object.keys(LABEL) as Status[])
              .filter((s) => preview.summary[s] > 0)
              .map((s) => `${preview.summary[s]} ${LABEL[s]}`)
              .join(' · ') || 'No rows.'}
          </p>
          {shown.length > 0 && (
            <div className="import-preview">
              <table>
                <thead>
                  <tr>
                    <th>Line</th>
                    <th>Item</th>
                    <th>Status</th>
                    <th>Paid</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.line} className={`import-${r.status}`}>
                      <td>{r.line}</td>
                      <td>{r.name}</td>
                      <td>
                        {LABEL[r.status]}
                        {r.reason && <span className="muted">: {r.reason}</span>}
                      </td>
                      <td>
                        {r.previous_paid_cents != null && `${formatAmount(r.previous_paid_cents)} → `}
                        {r.paid_cents != null && formatAmount(r.paid_cents)}
                      </td>
                      <td>{r.paid_at ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="settings-row">
            <button className="btn btn-primary btn-sm" disabled={busy || toWrite === 0 || !csv} onClick={() => csv && void run(csv, true)}>
              {`Import ${toWrite} row${toWrite === 1 ? '' : 's'}`}
            </button>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </button>
          </div>
        </>
      )}
    </section>
  )
}
