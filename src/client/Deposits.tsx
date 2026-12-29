// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useState } from 'react'
import { flushSync } from 'react-dom'
import type { Deposit } from '../shared/ledger'
import { newFormId, postJson } from './api'
import { Dialog } from './Dialog'
import { BinIcon, DateField, Field, PencilIcon } from './Fields'
import { centsToEuros, formatEuro, formatUsd } from './format'
import { formatDay, typedCents } from './ledgerView'

type FieldName = 'date' | 'eur' | 'usd'
const EMPTY = { id: undefined as number | undefined, date: '', dateError: null as string | null, eur: '', usd: '' }
const NO_DATE = 'Type a date as day/month/year, like 27/11/2026.'
const rate = (eur: number, usd: number) => (eur / usd).toFixed(4)
const focus = (selector: string) => document.querySelector<HTMLElement>(selector)?.focus()

/** The money you sent to CSFloat: it sets the rate of later dollar buys. */
export function Deposits({ deposits, onChanged, onClose }: { deposits: Deposit[]; onChanged: () => void; onClose: () => void }) {
  const [f, setF] = useState(EMPTY)
  // A new round starts the form afresh, and with it the typed date.
  const [round, setRound] = useState(newFormId)
  const [asked, setAsked] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ text: string; field?: FieldName } | null>(null)

  const show = (next: typeof EMPTY, ask: number | null = null) => {
    setF(next)
    setRound(newFormId())
    setAsked(ask)
    setError(null)
  }
  const patch = (p: Partial<typeof EMPTY>) => {
    setF((prev) => ({ ...prev, ...p }))
    setError(null)
  }

  const send = async (path: string, body: unknown, then: string) => {
    // Disabling it drops the focus: a refusal gives it back.
    const pressed = document.activeElement as HTMLElement | null
    setBusy(true)
    setError(null)
    try {
      await postJson(path, body)
      flushSync(() => {
        setBusy(false)
        show(EMPTY)
      })
      focus(then)
      onChanged()
    } catch (err) {
      flushSync(() => {
        setBusy(false)
        setError({ text: (err as Error).message })
      })
      pressed?.focus()
    }
  }

  const save = () => {
    const eur = typedCents(f.eur)
    const usd = typedCents(f.usd)
    const field: FieldName | null = !f.date ? 'date' : !eur ? 'eur' : !usd ? 'usd' : null
    if (field) {
      setError({ text: field === 'date' ? (f.dateError ?? NO_DATE) : 'Type an amount like 100,00.', field })
      focus(`#deposit-${field}`)
    } else void send('/api/deposits', { form: round, id: f.id, deposited_at: f.date, eur_cents: eur, usd_cents: usd }, '#deposit-date')
  }

  const sorted = [...deposits].sort((a, b) => b.deposited_at.localeCompare(a.deposited_at) || b.id - a.id)
  const eurSum = deposits.reduce((sum, d) => sum + d.eur_cents, 0)
  const usdSum = deposits.reduce((sum, d) => sum + d.usd_cents, 0)
  const ask = deposits.find((d) => d.id === asked)
  const typedEur = typedCents(f.eur)
  const typedUsd = typedCents(f.usd)
  const preview = [f.date && formatDay(f.date), typedEur && typedUsd && `€${rate(typedEur, typedUsd)} per $`].filter(Boolean).join(', ')
  const amount = (field: 'eur' | 'usd', label: string, prefix: string, name: string) => (
    <Field
      id={`deposit-${field}`}
      label={label}
      prefix={prefix}
      aria-label={name}
      inputMode="decimal"
      placeholder="0,00"
      autoComplete="off"
      aria-describedby="deposit-line"
      aria-invalid={error?.field === field || undefined}
      value={f[field]}
      onText={(v) => patch({ [field]: v })}
    />
  )

  return (
    <Dialog
      title="Deposits"
      sub="Money you sent to CSFloat, not counted as spending. A dollar buy uses the rate of the last one on or before that day."
      locked={busy}
      onClose={onClose}
    >
      <div className="dlg-main">
        <div className="dlg-body deposits-body">
          {sorted.length === 0 ? (
            <p className="muted">No deposits yet. Add the first one below: until then, dollar buys use the bank rate of their day.</p>
          ) : (
            <table className="deposits-table">
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">Sent</th>
                  <th scope="col">Received</th>
                  <th scope="col" className="rate">
                    € per $
                  </th>
                  <th scope="col" className="acts">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((d) => (
                  <tr key={d.id} aria-current={d.id === f.id || d.id === asked ? 'true' : undefined}>
                    <th scope="row">
                      {formatDay(d.deposited_at)}
                      <span className="rate-sub">€{rate(d.eur_cents, d.usd_cents)} per $</span>
                    </th>
                    <td>{formatEuro(d.eur_cents)}</td>
                    <td>{formatUsd(d.usd_cents)}</td>
                    <td className="rate">{rate(d.eur_cents, d.usd_cents)}</td>
                    <td className="acts">
                      <button
                        type="button"
                        className="btn btn-icon icon-btn"
                        data-edit={d.id}
                        title="Edit"
                        aria-label={`Edit the deposit of ${formatDay(d.deposited_at)}`}
                        disabled={busy}
                        onClick={() => {
                          flushSync(() =>
                            show({ id: d.id, date: d.deposited_at, dateError: null, eur: centsToEuros(d.eur_cents), usd: centsToEuros(d.usd_cents) }),
                          )
                          focus('#deposit-date')
                        }}
                      >
                        <PencilIcon />
                      </button>
                      <button
                        type="button"
                        className="btn btn-icon icon-btn"
                        data-delete={d.id}
                        title="Delete"
                        aria-label={`Delete the deposit of ${formatDay(d.deposited_at)}`}
                        disabled={busy}
                        onClick={() => {
                          flushSync(() => show(EMPTY, d.id))
                          focus('#deposit-keep')
                        }}
                      >
                        <BinIcon />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">
                    Total of {sorted.length}
                    <span className="rate-word">, average rate</span>
                    <span className="rate-sub">€{rate(eurSum, usdSum)} average</span>
                  </th>
                  <td>{formatEuro(eurSum)}</td>
                  <td>{formatUsd(usdSum)}</td>
                  <td className="rate">{rate(eurSum, usdSum)}</td>
                  <td className="acts" />
                </tr>
              </tfoot>
            </table>
          )}
        </div>
        <footer className="dlg-foot">
          {ask ? (
            <>
              <div className="deposit-ask" role="group" aria-labelledby="deposit-ask">
                <p id="deposit-ask">
                  Delete the deposit of {formatDay(ask.deposited_at)}?
                  <span className="ledger-sub">Dollar buys that used its rate are worked out again.</span>
                </p>
                <div className="deposit-buttons">
                  <button
                    type="button"
                    id="deposit-keep"
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => {
                      flushSync(() => show(EMPTY))
                      focus(`[data-delete="${ask.id}"]`)
                    }}
                  >
                    Keep
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() => void send('/api/deposits/delete', { id: ask.id }, '.dlg[open] h2')}
                  >
                    {busy ? 'Deleting…' : 'Delete'}
                  </button>
                </div>
              </div>
              <p className="form-line form-line-err" role="alert">
                {error?.text}
              </p>
            </>
          ) : (
            <>
              <form
                key={round}
                className="deposit-form"
                aria-label={f.id ? 'Edit deposit' : 'Add a deposit'}
                noValidate
                onSubmit={(e) => {
                  e.preventDefault()
                  save()
                }}
              >
                <DateField
                  id="deposit-date"
                  label="Date"
                  value={f.date}
                  errorId="deposit-line"
                  invalid={error?.field === 'date'}
                  disabled={busy}
                  onValue={(date, dateError) => patch({ date, dateError })}
                  onBlur={() => f.dateError && setError({ text: f.dateError, field: 'date' })}
                />
                {amount('eur', 'Sent', '€', 'Sent, in euros')}
                {amount('usd', 'Received', '$', 'Received, in dollars')}
                <div className="deposit-buttons">
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    {busy ? 'Saving…' : f.id ? 'Save' : 'Add deposit'}
                  </button>
                  {f.id != null && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => {
                        flushSync(() => show(EMPTY))
                        focus(`[data-edit="${f.id}"]`)
                      }}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
              <p
                id="deposit-line"
                className={`form-line${error ? ' form-line-err' : ''}`}
                role={error ? 'alert' : undefined}
                aria-live={error ? undefined : 'polite'}
              >
                {error?.text ?? (preview || 'Type the day first, like 27/11/2026.')}
              </p>
            </>
          )}
        </footer>
      </div>
    </Dialog>
  )
}
