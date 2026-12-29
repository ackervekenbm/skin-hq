// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useId, useState } from 'react'
import { flushSync } from 'react-dom'
import type { Deposit, LedgerKind } from '../shared/ledger'
import { newFormId, postJson } from './api'
import { Dialog } from './Dialog'
import { CameFrom, DateField, Field, HowYouGotIt, MoneyField } from './Fields'
import { centsToEuros, formatEuro, formatFloat } from './format'
import { estimateEur, gotOf, firstInvalid, ledgerBody, linkLabels, NOT_BOUGHT_HINT, switchCurrency, typedCents, type LedgerFields, type ViewRow } from './ledgerView'

const amount = (cents: number | null | undefined): string => (cents == null ? '' : centsToEuros(cents))

/** Add a row, or edit the given one. */
export function LedgerForm({
  row,
  buys = [],
  deposits,
  eurUsd,
  atBought,
  onDone,
  onStale,
  onClose,
}: {
  row: ViewRow | null
  /** Unsold buys this CSFloat sale may belong to. */
  buys?: ViewRow[]
  deposits: Deposit[]
  eurUsd: number
  /** Opened to add the buy price: start at Bought. */
  atBought?: boolean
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
    ...gotOf(row?.bought_cents, row?.bought_usd_cents, row?.source),
  }))
  const set = (patch: Partial<typeof f>) => setF((prev) => ({ ...prev, ...patch }))
  const [formId] = useState(newFormId)
  const [busy, setBusy] = useState(false)
  // What is wrong, and the name of the field it is about (a server refusal has none).
  const [problem, setProblem] = useState<{ text: string; field?: string } | null>(null)
  const errorId = useId()
  const bad = (field: string) => (problem?.field === field ? { 'aria-invalid': true, 'aria-describedby': errorId } : {})
  const free = f.kind === 'item' && !!f.notBought
  const money = f.currency === 'usd' ? 'half money' : 'money'
  const [buy, setBuy] = useState('')

  const usd = !free && f.currency === 'usd' ? typedCents(f.usd) : null
  const day = f.boughtAt || row?.created_at.slice(0, 10) || new Date().toISOString().slice(0, 10)
  const guess = usd == null || f.eur.trim() ? null : estimateEur(usd, day, deposits, eurUsd)

  const send = async (path: string, body: unknown) => {
    // Disabling it drops the focus: a refusal gives it back.
    const pressed = document.activeElement as HTMLElement | null
    setBusy(true)
    setProblem(null)
    try {
      await postJson(path, body)
      onDone()
    } catch (err) {
      flushSync(() => {
        setProblem({ text: (err as Error).message })
        setBusy(false)
      })
      pressed?.focus()
      if ((err as { status?: number }).status === 409) onStale?.()
    }
  }

  const save = (form: HTMLFormElement) => {
    const invalid = firstInvalid(form)
    if (invalid) {
      flushSync(() => setProblem({ text: invalid.text, field: invalid.field.name }))
      invalid.field.focus()
      return
    }
    const result = ledgerBody(f, row)
    if ('error' in result) {
      flushSync(() => setProblem({ text: result.error, field: result.field }))
      ;(form.elements.namedItem(result.field) as HTMLElement | null)?.focus()
    } else void send('/api/ledger', { ...result.body, form: formId })
  }

  return (
    <Dialog title={row ? 'Edit' : 'Add a buy'} sub={row?.name} size="tall" onClose={onClose} locked={busy}>
      <form
        className="dlg-main"
        noValidate
        // Typing takes the error away again.
        onChange={() => setProblem(null)}
        onClick={(e) => (e.target as Element).closest('.seg, .field-switch') && setProblem(null)}
        onSubmit={(e) => {
          e.preventDefault()
          save(e.currentTarget)
        }}
      >
        <div className="dlg-body">
          <div className="form-grid">
            {row && buys.length > 0 && (
              <div className="full">
                <h3 id={`${errorId}-link`} className="dlg-heading">
                  Is this the sale of a buy already on your list?
                </h3>
                <div className="link-row">
                  <select aria-labelledby={`${errorId}-link`} value={buy} onChange={(e) => setBuy(e.target.value)}>
                    <option value="">Choose a buy…</option>
                    {linkLabels(buys).map((label, i) => (
                      <option key={buys[i].id} value={buys[i].id}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn btn-ghost" disabled={busy || !buy} onClick={() => void send('/api/ledger/link', { from: row.id, to: Number(buy) })}>
                    Move the sale to it
                  </button>
                </div>
              </div>
            )}
            <Field label="Item" cls="full" name="name" data-focus={row ? undefined : true} value={f.name} onText={(name) => set({ name })} required maxLength={200} {...bad('name')} />
            <div className="field half phone-full">
              <label htmlFor={`${errorId}-type`}>Type</label>
              <select id={`${errorId}-type`} value={f.kind} onChange={(e) => set({ kind: e.target.value as LedgerKind })}>
                <option value="item">Item</option>
                <option value="consumable">Consumable (pass, key, sticker you applied)</option>
              </select>
            </div>
            <Field
              label="Quantity"
              cls="sixth"
              name="qty"
              type="number"
              min={1}
              max={1000}
              step={1}
              required
              disabled={row?.assetid != null}
              value={f.qty}
              onText={(qty) => set({ qty })}
              {...bad('qty')}
            />
            {f.kind === 'item' && <Field label="Float" name="float" inputMode="decimal" placeholder="0,1534" value={f.float} onText={(float) => set({ float })} {...bad('float')} />}
            {f.kind === 'item' && row?.link_options && (
              <div className="field full">
                <label htmlFor={`${errorId}-asset`}>Item in your inventory</label>
                <select id={`${errorId}-asset`} value={f.assetid} onChange={(e) => set({ assetid: e.target.value, qty: '1' })}>
                  <option value="">Not linked</option>
                  {row.link_options.map((o) => (
                    <option key={o.assetid} value={o.assetid}>
                      {o.float_value ? `float ${formatFloat(o.float_value)} · ` : `asset …${o.assetid.slice(-4)} · `}
                      {o.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {f.kind === 'item' && row && row.assetid == null && row.sold_cents == null && Number(f.qty) > 1 && (
              <p className="hint full">To link these to items in your inventory, lower the quantity to 1 and the total to the price of one, and add the rest as separate rows.</p>
            )}

            <div className="full form-grid" role="group" aria-labelledby={`${errorId}-bought`}>
              <h3 id={`${errorId}-bought`} className="full">
                Bought
              </h3>
              {f.kind === 'item' && <HowYouGotIt notBought={free} onNotBought={(notBought) => set({ notBought })} focus={atBought} />}
              {free ? (
                <CameFrom got={f.got!} other={f.other!} onChange={set} />
              ) : (
                <>
                  <MoneyField
                    label="Total paid"
                    cls={money}
                    name={f.currency === 'usd' ? 'usd' : 'eur'}
                    data-focus={(atBought && f.kind !== 'item') || undefined}
                    currency={f.currency}
                    onCurrency={(currency) => setF((prev) => switchCurrency(prev, currency))}
                    value={f.currency === 'usd' ? f.usd : f.eur}
                    onText={(v) => set(f.currency === 'usd' ? { usd: v } : { eur: v })}
                    {...bad(f.currency)}
                  />
                  {f.currency === 'usd' && (
                    <Field label="In euros, only if you know it" cls={money} name="eur" prefix="€" placeholder="0,00" inputMode="decimal" value={f.eur} onText={(eur) => set({ eur })} {...bad('eur')} />
                  )}
                </>
              )}
              <DateField
                key="boughtAt"
                label={free ? 'Date you got it' : 'Date'}
                aria-label={free ? 'Date you got it' : 'Date bought'}
                cls={!free && f.currency === 'usd' ? 'half' : ''}
                name="boughtAt"
                value={f.boughtAt}
                onValue={(boughtAt) => set({ boughtAt })}
                invalid={problem?.field === 'boughtAt'}
                errorId={problem?.field === 'boughtAt' ? errorId : undefined}
              />
              {!free && (
                <Field label="From" aria-label="From, where you bought it" cls={f.currency === 'usd' ? 'half' : ''} maxLength={100} value={f.source} onText={(source) => set({ source })} />
              )}
              <p className="hint full" aria-live="polite">
                {free
                  ? NOT_BOUGHT_HINT
                  : guess
                    ? `About ${formatEuro(guess.cents)} at ${guess.from === 'deposit' ? 'your deposit rate' : "today's rate"}. The exact amount is worked out when you save.`
                    : "Leave the price empty if you don't know it. 0 means you got it for free."}
              </p>
            </div>

            <div className="full form-grid" role="group" aria-labelledby={`${errorId}-sold`}>
              <h3 id={`${errorId}-sold`} className="full">
                Sold
              </h3>
              <Field
                label="You got, after fees"
                aria-label="You got, after fees, in euros"
                cls="money"
                name="sold"
                prefix="€"
                placeholder="0,00"
                inputMode="decimal"
                value={f.sold}
                onText={(sold) => set({ sold })}
                {...bad('sold')}
              />
              <DateField
                label="Date"
                aria-label="Date sold"
                name="soldAt"
                value={f.soldAt}
                onValue={(soldAt) => set({ soldAt })}
                invalid={problem?.field === 'soldAt'}
                errorId={problem?.field === 'soldAt' ? errorId : undefined}
              />
              <Field label="On" aria-label="On, where you sold it" maxLength={100} value={f.soldOn} onText={(soldOn) => set({ soldOn })} />
            </div>

            <label className="check full">
              <input type="checkbox" checked={f.used} onChange={(e) => set({ used: e.target.checked })} /> Used up (opened, applied or traded up)
            </label>
            <Field label="Notes" cls="full" maxLength={500} value={f.notes} onText={(notes) => set({ notes })} />
          </div>
        </div>
        <footer className="dlg-foot">
          {problem && (
            <p id={errorId} className="form-line form-line-err" role="alert">
              {problem.text}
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
