// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState } from 'react'
import type { Deposit } from '../shared/ledger'
import { postJson } from './api'
import { centsToEuros, formatEuro, formatUsd } from './format'
import { Field } from './LedgerForm'
import { formatDay, typedCents } from './ledgerView'

const EMPTY = { id: undefined as number | undefined, date: '', eur: '', usd: '' }

/** The money you sent to CSFloat: it sets the rate of later dollar buys. */
export function Deposits({ deposits, onChanged }: { deposits: Deposit[]; onChanged: () => void }) {
  const [f, setF] = useState(EMPTY)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const send = async (path: string, body: unknown) => {
    setBusy(true)
    setError(null)
    try {
      await postJson(path, body)
      setF(EMPTY)
      onChanged()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="deposits" aria-labelledby="deposits-title">
      <h3 id="deposits-title">Deposits</h3>
      <p className="hint">
        Money you sent to CSFloat. A buy in dollars uses the rate of your last deposit on or before that day. Deposits are not counted as
        spending.
      </p>
      {deposits.length > 0 && (
        <ul>
          {[...deposits].reverse().map((d) => (
            <li key={d.id}>
              <span>
                {formatDay(d.deposited_at)} · {formatEuro(d.eur_cents)} sent · {formatUsd(d.usd_cents)} received ·{' '}
                <span className="muted">€{(d.eur_cents / d.usd_cents).toFixed(4)} per $</span>
              </span>
              <span className="deposit-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  aria-label={`Edit the deposit of ${formatDay(d.deposited_at)}`}
                  onClick={() => setF({ id: d.id, date: d.deposited_at, eur: centsToEuros(d.eur_cents), usd: centsToEuros(d.usd_cents) })}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  aria-label={`Delete the deposit of ${formatDay(d.deposited_at)}`}
                  onClick={() => {
                    if (window.confirm('Delete this deposit? The dollar buys that used its rate are worked out again.')) {
                      void send('/api/deposits/delete', { id: d.id })
                    }
                  }}
                >
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <form
        className="deposit-form"
        onSubmit={(e) => {
          e.preventDefault()
          const eur = typedCents(f.eur)
          const usd = typedCents(f.usd)
          if (!eur || !usd) setError('Fill in both amounts, like 100,00.')
          else void send('/api/deposits', { id: f.id, deposited_at: f.date, eur_cents: eur, usd_cents: usd })
        }}
      >
        <Field label="Date" type="date" required value={f.date} onText={(date) => setF({ ...f, date })} />
        <Field label="€ sent" inputMode="decimal" required value={f.eur} onText={(eur) => setF({ ...f, eur })} />
        <Field label="$ received" inputMode="decimal" required value={f.usd} onText={(usd) => setF({ ...f, usd })} />
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          {f.id ? 'Save deposit' : 'Add deposit'}
        </button>
        {f.id && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setF(EMPTY)}>
            Cancel
          </button>
        )}
      </form>
      {error && (
        <p className="hint hint-err" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
