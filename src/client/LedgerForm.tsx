// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState, type InputHTMLAttributes } from 'react'
import type { Deposit, LedgerKind } from '../shared/ledger'
import { postJson } from './api'
import { CurrencySwitch, Dialog, type Currency } from './Dialog'
import { centsToEuros, formatEuro } from './format'
import { estimateEur, typedCents, type ViewRow } from './ledgerView'

type FieldProps = { label: string; value: string; onText: (v: string) => void } & InputHTMLAttributes<HTMLInputElement>

export function Field({ label, value, onText, ...input }: FieldProps) {
  return (
    <label className="field">
      <span>{label}</span>
      <input {...input} value={value} onChange={(e) => onText(e.target.value)} />
    </label>
  )
}

const amount = (cents: number | null | undefined): string => (cents == null ? '' : centsToEuros(cents))

/** Add a row, or edit the given one. */
export function LedgerForm({
  row,
  deposits,
  eurUsd,
  onDone,
  onClose,
}: {
  row: ViewRow | null
  deposits: Deposit[]
  eurUsd: number
  onDone: () => void
  onClose: () => void
}) {
  const [f, setF] = useState(() => ({
    name: row?.name ?? '',
    kind: (row?.kind ?? 'item') as LedgerKind,
    qty: String(row?.qty ?? 1),
    float: row?.float_value != null ? String(row.float_value) : '',
    currency: (row?.bought_usd_cents != null ? 'usd' : 'eur') as Currency,
    usd: amount(row?.bought_usd_cents),
    // Converted euros are worked out again on save; only euros you typed are kept.
    eur: row?.bought_usd_cents != null && row.bought_rate_source !== 'manual' ? '' : amount(row?.bought_cents),
    boughtAt: row?.bought_at ?? '',
    source: row?.source ?? '',
    sold: amount(row?.sold_cents),
    soldAt: row?.sold_at ?? '',
    soldOn: row?.sold_on ?? '',
    used: row?.used === 1,
    notes: row?.notes ?? '',
  }))
  const set = (patch: Partial<typeof f>) => setF((prev) => ({ ...prev, ...patch }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const usd = f.currency === 'usd' ? typedCents(f.usd) : null
  const day = f.boughtAt || row?.created_at.slice(0, 10) || new Date().toISOString().slice(0, 10)
  const guess = usd == null || f.eur.trim() ? null : estimateEur(usd, day, deposits, eurUsd)

  const send = async (path: string, body: unknown) => {
    setBusy(true)
    setError(null)
    try {
      await postJson(path, body)
      onDone()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  const save = () => {
    // '' is "unknown" (null); anything else has to be an amount.
    const read = (text: string) => (text.trim() ? typedCents(text) : null)
    const bought = read(f.eur)
    const dollars = f.currency === 'usd' ? read(f.usd) : null
    const sold = read(f.sold)
    const float = f.float.trim() ? Number(f.float.trim().replace(',', '.')) : null
    if ((f.eur.trim() && bought == null) || (f.sold.trim() && sold == null) || (f.currency === 'usd' && f.usd.trim() && dollars == null)) {
      setError('Type amounts like 12,50.')
      return
    }
    if (f.currency === 'usd' && dollars == null && bought != null) {
      setError('Fill in the dollar amount, or switch to euro.')
      return
    }
    if (float != null && !(float >= 0 && float <= 1)) {
      setError('A float is a number between 0 and 1, like 0,1534.')
      return
    }
    void send('/api/ledger', {
      id: row?.id,
      kind: f.kind,
      name: f.name,
      qty: Number(f.qty),
      float_value: f.kind === 'item' ? float : null,
      bought_cents: bought,
      bought_usd_cents: dollars,
      bought_at: f.boughtAt || null,
      source: f.source,
      sold_cents: sold,
      sold_at: f.soldAt || null,
      sold_on: f.soldOn,
      used: f.used,
      notes: f.notes,
    })
  }

  return (
    <Dialog label={row ? `Edit ${row.name}` : 'Add a buy'} onClose={onClose}>
      <h2 className="ledger-dialog-title">{row ? 'Edit' : 'Add'}</h2>
      <form
        className="ledger-form"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <Field label="Item" value={f.name} onText={(name) => set({ name })} required maxLength={200} />
        <div className="field-row">
          <label className="field">
            <span>Type</span>
            <select value={f.kind} onChange={(e) => set({ kind: e.target.value as LedgerKind })}>
              <option value="item">Item</option>
              <option value="consumable">Consumable (pass, key, sticker you applied)</option>
            </select>
          </label>
          <Field
            label="Quantity"
            type="number"
            min={1}
            max={1000}
            step={1}
            required
            disabled={row?.assetid != null}
            value={f.qty}
            onText={(qty) => set({ qty })}
          />
        </div>
        {f.kind === 'item' && <Field label="Float" inputMode="decimal" placeholder="0,1534" value={f.float} onText={(float) => set({ float })} />}

        <fieldset>
          <legend>Bought</legend>
          <CurrencySwitch value={f.currency} onChange={(currency) => set({ currency })} />
          {f.currency === 'usd' && <Field label="Total paid in $" inputMode="decimal" value={f.usd} onText={(v) => set({ usd: v })} />}
          <Field
            label={f.currency === 'usd' ? 'Total in € (only if you know it)' : 'Total paid in €'}
            inputMode="decimal"
            value={f.eur}
            onText={(eur) => set({ eur })}
          />
          {guess && (
            <p className="hint" aria-live="polite">
              About {formatEuro(guess.cents)} at {guess.from === 'deposit' ? 'your deposit rate' : "today's rate"}. The exact amount is
              worked out when you save.
            </p>
          )}
          <p className="hint">Leave the price empty if you don't know it. 0 means you got it for free.</p>
          <div className="field-row">
            <Field label="Date bought" type="date" value={f.boughtAt} onText={(boughtAt) => set({ boughtAt })} />
            <Field label="Bought from" maxLength={100} value={f.source} onText={(source) => set({ source })} />
          </div>
        </fieldset>

        <fieldset>
          <legend>Sold</legend>
          <Field label="Total you got in €, after fees" inputMode="decimal" value={f.sold} onText={(sold) => set({ sold })} />
          <div className="field-row">
            <Field label="Date sold" type="date" value={f.soldAt} onText={(soldAt) => set({ soldAt })} />
            <Field label="Sold on" maxLength={100} value={f.soldOn} onText={(soldOn) => set({ soldOn })} />
          </div>
        </fieldset>

        <label className="check">
          <input type="checkbox" checked={f.used} onChange={(e) => set({ used: e.target.checked })} /> Used up (opened, applied or
          traded up)
        </label>
        <Field label="Notes" maxLength={500} value={f.notes} onText={(notes) => set({ notes })} />

        {error && (
          <p className="hint hint-err" role="alert">
            {error}
          </p>
        )}
        <div className="sell-row">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          {row && !row.sold_ref && (
            <button
              type="button"
              className="btn btn-ghost ledger-delete"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`Delete "${row.name}" from your list? This cannot be undone.`)) void send('/api/ledger/delete', { id: row.id })
              }}
            >
              Delete
            </button>
          )}
        </div>
      </form>
    </Dialog>
  )
}
