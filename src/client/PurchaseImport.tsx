// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useState } from 'react'
import { flushSync } from 'react-dom'
import type { ImportPreviewData, ImportResult } from '../shared/ledger'
import { postJson } from './api'
import { Dialog } from './Dialog'
import { decodeText, formatEuro } from './format'
import { ImportPreview, Late } from './ImportPreview'
import { acceptAll, choiceOf, refreshedMessage, type Picks } from './ledgerView'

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

const TITLE = 'Import from a spreadsheet'

/** The drop area and what the file needs; the file input covers the area, so dropping works by itself. */
function ImportStart({ reading, onFile }: { reading: boolean; onFile: (file: File | undefined) => void }) {
  return (
    <div className="dlg-main">
      <div className="dlg-body">
        <label className="import-start">
          <input
            type="file"
            accept=".csv,.tsv,.txt,text/csv"
            aria-label="CSV file"
            disabled={reading}
            onChange={(e) => {
              onFile(e.target.files?.[0])
              e.target.value = '' // so picking the same file again previews it again
            }}
          />
          {reading ? (
            <span role="status">
              Reading…
              <br />
              <Late />
            </span>
          ) : (
            <>
              <span className="btn btn-primary">Choose a CSV file</span>
              <span className="hint">or drop it here, up to 1 MB</span>
            </>
          )}
        </label>
        <dl className="import-columns">
          <dt>Needs</dt>
          <dd>name, and price or sold</dd>
          <dt>Can have</dt>
          <dd>float, wear, date, sold date, total, currency, type, source, notes, qty, assetid</dd>
          <dt>Dates</dt>
          <dd>day first, like 27/11/2026</dd>
        </dl>
        <p className="hint">After an import, change things here in the app: a changed sheet line will ask you what to do.</p>
      </div>
    </div>
  )
}

/** Focuses the first of these the open dialog has. */
const focus = (...selectors: string[]) => {
  const dialog = document.querySelector('.dlg[open]')
  selectors.map((s) => dialog?.querySelector<HTMLElement>(s)).find(Boolean)?.focus()
}

/** Pick a CSV, see what it would change, choose where it is unsure, then import it. */
export function PurchaseImport({ onImported, onClose }: { onImported: () => void; onClose: () => void }) {
  const [csv, setCsv] = useState<string | null>(null)
  const [file, setFile] = useState('')
  const [preview, setPreview] = useState<ImportResult | null>(null)
  const [picks, setPicks] = useState<Picks>({})
  const [saved, setSaved] = useState<ImportResult['saved'] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [committing, setCommitting] = useState(false)

  const load = async (text: string) => {
    const r = await postJson<ImportResult>('/api/purchases/import', { csv: text })
    setPreview(r)
    setPicks((p) => stillValid(p, r))
    const kept = stillValid(picks, r)
    return Object.keys(picks).filter((line) => !(line in kept)).map(Number)
  }

  const run = async (text: string, commit: boolean) => {
    setBusy(true)
    setCommitting(commit)
    setError(null)
    try {
      if (!commit) {
        await load(text)
        return
      }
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
        setError(refreshedMessage(msg, await load(text)))
      } catch (again) {
        setPreview(null)
        setError((again as Error).message)
      }
    } finally {
      flushSync(() => {
        setBusy(false)
        setCommitting(false)
      })
      // What had the focus is gone or was disabled.
      focus(...(commit ? ['.dlg-foot .btn-primary:not(:disabled)'] : []), 'h2')
    }
  }

  const reset = () => {
    flushSync(() => {
      setPreview(null)
      setPicks({})
      setSaved(null)
      setError(null)
    })
    focus('input[type="file"]')
  }

  const pick = async (chosen: File | undefined) => {
    setPreview(null)
    setPicks({})
    setSaved(null)
    setError(null)
    if (!chosen) return
    if (chosen.size > MAX_BYTES) {
      setError('The file is larger than 1 MB.')
      return
    }
    const text = decodeText(await chosen.arrayBuffer())
    setFile(chosen.name)
    setCsv(text)
    await run(text, false)
  }

  const added = saved?.filter((s) => !s.updated).length ?? 0
  const updated = (saved?.length ?? 0) - added
  const sub = saved
    ? file
    : preview
      ? `${file}: ${preview.totals.rows + preview.summary.invalid} lines, ${formatEuro(preview.totals.spent_cents)} spent, ${formatEuro(preview.totals.received_cents)} received`
      : 'You see every change before anything is saved. An import never deletes.'

  return (
    <Dialog title={TITLE} sub={sub} size="wide" locked={committing} onClose={onClose}>
      {error && (
        <p className="dlg-error" role="alert">
          {error}
        </p>
      )}
      {saved ? (
        <div className="dlg-main">
          <div className="dlg-body">
            <h3 className="dlg-heading" role="status">
              {saved.length === 0
                ? 'Nothing to change: your list already has this file.'
                : `Imported: ${[added && `${added} new`, updated && `${updated} updated`].filter(Boolean).join(', ')}`}
            </h3>
            {saved.length > 0 && (
              <table className="import-table">
                <tbody>
                  {saved.map((s, i) => (
                    <tr key={i}>
                      <td>{s.name}</td>
                      <td className="muted">{s.updated ? 'updated' : 'added'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <footer className="dlg-foot">
            <div className="dlg-actions">
              <button type="button" className="btn btn-ghost" onClick={reset}>
                Import another file
              </button>
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Done
              </button>
            </div>
          </footer>
        </div>
      ) : preview ? (
        <ImportPreview
          preview={preview}
          picks={picks}
          busy={busy}
          onPick={(line, value) =>
            setPicks((p) => {
              const next = { ...p, [line]: value }
              if (!value) delete next[line]
              return next
            })
          }
          onAcceptAll={() => setPicks((p) => acceptAll(preview, p))}
          onImport={() => csv && void run(csv, true)}
          onCancel={reset}
        />
      ) : (
        <ImportStart reading={busy} onFile={(chosen) => void pick(chosen)} />
      )}
    </Dialog>
  )
}
