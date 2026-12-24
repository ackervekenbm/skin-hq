// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState } from 'react'
import { flushSync } from 'react-dom'
import type { Deposit, LedgerKind } from '../shared/ledger'
import { postJson } from './api'
import { Dialog } from './Dialog'
import { CurrencySwitch, DateField, Field } from './Fields'
import { centsToEuros, formatEuro, formatFloat } from './format'
import { estimateEur, ledgerBody, linkLabels, switchCurrency, typedCents, type LedgerFields, type ViewRow } from './ledgerView'

const amount = (cents: number | null | undefined): string => (cents == null ? '' : centsToEuros(cents))

/** Add a row, or edit the given one. */
export function LedgerForm({
  row,
  buys = [],
  deposits,
  eurUsd,
  onDone,
  onStale,
  onClose,
}: {
  row: ViewRow | null
  /** Unsold buys this CSFloat sale may belong to. */
  buys?: ViewRow[]
  deposits: Deposit[]
  eurUsd: number
  onDone: () => void
  /** A save was refused because the list moved on: read it again, the typed form stays. */
  onStale?: () => void
  onClose: () => void
}) {
  const [f, setF] = useState<LedgerFields>(() => ({
    name: row?.name ?? '',
    kind: row?.kind ?? 'item',
    qty: String(row?.qty ?? 1),
    float: row?.float_value != null ? String(row.float_value) : '',
    currency: row?.bought_usd_cents != null ? 'usd' : 'eur',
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
    assetid: row?.assetid ?? '',
  }))
  const set = (patch: Partial<typeof f>) => setF((prev) => ({ ...prev, ...patch }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [buy, setBuy] = useState('')

  const usd = f.currency === 'usd' ? typedCents(f.usd) : null
  const day = f.boughtAt || row?.created_at.slice(0, 10) || new Date().toISOString().slice(0, 10)
  const guess = usd == null || f.eur.trim() ? null : estimateEur(usd, day, deposits, eurUsd)

  const send = async (path: string, body: unknown) => {
    // Disabling it drops the focus: a refusal gives it back.
    const pressed = document.activeElement as HTMLElement | null
    setBusy(true)
    setError(null)
    try {
      await postJson(path, body)
      onDone()
    } catch (err) {
      flushSync(() => {
        setError((err as Error).message)
        setBusy(false)
      })
      pressed?.focus()
      if ((err as { status?: number }).status === 409) onStale?.()
    }
  }

  const save = () => {
    const result = ledgerBody(f, row)
    if ('error' in result) setError(result.error)
    else void send('/api/ledger', result.body)
  }

  return (
    <Dialog title={row ? 'Edit' : 'Add a buy'} sub={row?.name} size="tall" onClose={onClose} locked={busy}>
      <form
        className="dlg-main"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <div className="dlg-body ledger-form">
        {row && buys.length > 0 && (
          <>
            <label className="field">
              <span>Is this the sale of a buy already on your list?</span>
              <select value={buy} onChange={(e) => setBuy(e.target.value)}>
                <option value="">Choose a buy…</option>
                {linkLabels(buys).map((label, i) => (
                  <option key={buys[i].id} value={buys[i].id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy || !buy}
              onClick={() => void send('/api/ledger/link', { from: row.id, to: Number(buy) })}
            >
              Move the sale to that buy
            </button>
          </>
        )}
        <Field label="Item" data-focus={row ? undefined : true} value={f.name} onText={(name) => set({ name })} required maxLength={200} />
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
        {f.kind === 'item' && row?.link_options && (
          <label className="field">
            <span>Item in your inventory</span>
            <select value={f.assetid} onChange={(e) => set({ assetid: e.target.value, qty: '1' })}>
              <option value="">Not linked</option>
              {row.link_options.map((o) => (
                <option key={o.assetid} value={o.assetid}>
                  {o.float_value ? `float ${formatFloat(o.float_value)} · ` : `asset …${o.assetid.slice(-4)} · `}
                  {o.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {f.kind === 'item' && row && row.assetid == null && row.sold_cents == null && Number(f.qty) > 1 && (
          <p className="hint">To link these to items in your inventory, lower the quantity to 1 and the total to the price of one, and add the rest as separate rows.</p>
        )}

        <fieldset>
          <legend>Bought</legend>
          <CurrencySwitch value={f.currency} onChange={(currency) => setF((prev) => switchCurrency(prev, currency))} />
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
            <DateField label="Date bought" value={f.boughtAt} onValue={(boughtAt) => set({ boughtAt })} />
            <Field label="Bought from" maxLength={100} value={f.source} onText={(source) => set({ source })} />
          </div>
        </fieldset>

        <fieldset>
          <legend>Sold</legend>
          <Field label="Total you got in €, after fees" inputMode="decimal" value={f.sold} onText={(sold) => set({ sold })} />
          <div className="field-row">
            <DateField label="Date sold" value={f.soldAt} onValue={(soldAt) => set({ soldAt })} />
            <Field label="Sold on" maxLength={100} value={f.soldOn} onText={(soldOn) => set({ soldOn })} />
          </div>
        </fieldset>

        <label className="check">
          <input type="checkbox" checked={f.used} onChange={(e) => set({ used: e.target.checked })} /> Used up (opened, applied or
          traded up)
        </label>
        <Field label="Notes" maxLength={500} value={f.notes} onText={(notes) => set({ notes })} />

        </div>
        <footer className="dlg-foot">
          {error && (
            <p className="form-line form-line-err" role="alert">
              {error}
            </p>
          )}
          <div className="dlg-actions">
            {row && !row.sold_ref ? (
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(`Delete "${row.name}" from your list? This cannot be undone.`)) void send('/api/ledger/delete', { id: row.id })
                }}
              >
                Delete
              </button>
            ) : (
              <span />
            )}
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </div>
        </footer>
      </form>
    </Dialog>
  )
}
