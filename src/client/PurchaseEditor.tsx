// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { postJson } from './api'
import { CameFrom, DateField, Field, HowYouGotIt, MoneyField, type Currency } from './Fields'
import { centsToEuros, formatEuro, formatPnl, formatUsd, paidToCents, type GridPrice } from './format'
import { firstInvalid, formatDay, gotOf, gotSource, NOT_BOUGHT_HINT, switchCurrency, typedCents } from './ledgerView'
import { bestFromPrices, VENUE_LABEL } from '../shared/fees'
import { isFree } from '../shared/ledger'

export interface Purchase {
  paid_cents: number
  paid_at: string | null
  source: string | null
  notes: string | null
  paid_usd_cents?: number
  rate_source?: string | null
  updated_at?: string
}

/** What you paid for one item, its P&L against the best venue, and a form to set or clear it. */
export function PurchaseEditor({
  item,
  onSaved,
}: {
  item: { assetid: string; prices: Record<string, GridPrice>; purchase?: Purchase | null; purchase_notes?: string; notes_updated_at?: string }
  onSaved: () => void
}) {
  const purchase = item.purchase ?? null
  const [editing, setEditing] = useState(false)
  const [price, setPrice] = useState('')
  const [currency, setCurrency] = useState<Currency>('eur')
  const [usd, setUsd] = useState('')
  const [date, setDate] = useState('')
  const [source, setSource] = useState('')
  const [notes, setNotes] = useState('')
  const [got, setGot] = useState(() => gotOf())
  // Which version of the purchase the form was opened on: the server refuses a save over a newer one.
  const [seen, setSeen] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<{ text: string; field?: string } | null>(null)
  const errorId = useId()
  const form = useRef<HTMLFormElement>(null)
  const bad = (field: string) => (problem?.field === field ? { 'aria-invalid': true, 'aria-describedby': errorId } : {})
  // Closing the form drops the focus: give it back to the button that opened it.
  const [closed, setClosed] = useState(false)
  const backHere = (button: HTMLButtonElement | null) => {
    if (!button || !closed) return
    setClosed(false)
    button.focus()
  }
  const close = () => {
    setEditing(false)
    setClosed(true)
  }

  const best = bestFromPrices(item.prices)

  const open = () => {
    const paidUsd = purchase?.paid_usd_cents
    setCurrency(paidUsd != null ? 'usd' : 'eur')
    setUsd(paidUsd != null ? centsToEuros(paidUsd) : '')
    // Converted euros are worked out again on save; only euros you typed are kept.
    setPrice(purchase && (paidUsd == null || purchase.rate_source === 'manual') ? centsToEuros(purchase.paid_cents) : '')
    setDate(purchase?.paid_at ?? '')
    setSource(purchase?.source ?? '')
    setNotes(purchase?.notes ?? item.purchase_notes ?? '')
    setSeen(purchase?.updated_at ?? item.notes_updated_at ?? null)
    const opening = gotOf(purchase?.paid_cents, paidUsd, purchase?.source)
    setGot(opening)
    setProblem(null)
    flushSync(() => setEditing(true))
    // The first thing to change: the amount, or "Didn't buy it" when that is what is stored.
    form.current?.querySelector<HTMLElement>(opening.notBought ? '[role="group"] [aria-pressed="true"]' : 'input[name="usd"], input[name="eur"]')?.focus()
  }

  const send = async (body: Record<string, unknown>) => {
    const pressed = document.activeElement as HTMLElement | null
    setBusy(true)
    setProblem(null)
    try {
      await postJson('/api/purchase', { assetid: item.assetid, seen, ...body })
      setBusy(false)
      close()
      onSaved()
    } catch (err) {
      flushSync(() => {
        setProblem({ text: (err as Error).message })
        setBusy(false)
      })
      pressed?.focus()
      // Read it again, so opening the form once more shows the newer one.
      if ((err as { status?: number }).status === 409) onSaved()
    }
  }

  const save = (form: HTMLFormElement) => {
    const refuse = (field: string, text: string) => {
      flushSync(() => setProblem({ text, field }))
      ;(form.elements.namedItem(field) as HTMLElement | null)?.focus()
    }
    const invalid = firstInvalid(form)
    if (invalid) return refuse(invalid.field.name, invalid.text)
    const rest = { paid_at: date || null, source, notes }
    if (got.notBought) return void send({ ...rest, paid_cents: 0, source: gotSource(got) })
    const cents = paidToCents(price)
    if (currency === 'usd') {
      const dollars = typedCents(usd)
      if (dollars == null || (price.trim() && cents == null)) {
        return refuse(dollars == null ? 'usd' : 'eur', 'Type the price you paid in dollars, like 12.50. Euros are optional.')
      }
      return void send({ paid_usd_cents: dollars, paid_cents: cents ?? undefined, ...rest })
    }
    if (cents == null) return refuse('eur', 'Type the price you paid in euros, like 12,50.')
    void send({ paid_cents: cents, ...rest })
  }

  if (!editing) {
    const shownNotes = purchase?.notes ?? item.purchase_notes
    const notBought = isFree(purchase?.paid_cents, purchase?.paid_usd_cents)
    const paidAt = purchase?.paid_at ? formatDay(purchase.paid_at) : null
    const from = !notBought && purchase?.source ? `from ${purchase.source}` : null
    return (
      <div className="purchase">
        <div className="purchase-line">
          {purchase ? (
            <>
              <div>
                <strong>
                  {notBought
                    ? `Not bought${purchase.source ? `, from ${purchase.source}` : ''}`
                    : `Paid ${formatEuro(purchase.paid_cents)}${purchase.paid_usd_cents != null ? ` (${formatUsd(purchase.paid_usd_cents)})` : ''}`}
                </strong>
                <span className="ledger-sub">{[paidAt, from].filter(Boolean).join(', ')}</span>
              </div>
              <div className="pnl">
                {best ? (
                  <>
                    <strong className={best.net_cents < purchase.paid_cents ? 'pnl-neg' : 'pnl-pos'} title="What the best venue nets after its seller fee, minus what you paid">
                      {formatPnl(best.net_cents - purchase.paid_cents, purchase.paid_cents)}
                    </strong>
                    <span className="ledger-sub">if sold on {VENUE_LABEL[best.venue]}</span>
                  </>
                ) : (
                  <span className="ledger-sub">no price yet</span>
                )}
              </div>
            </>
          ) : (
            <span className="muted">No buy price yet</span>
          )}
          <button type="button" ref={backHere} className="btn btn-ghost btn-sm" aria-label={purchase ? 'Edit the buy price' : undefined} onClick={open}>
            {purchase ? 'Edit' : 'Add buy price'}
          </button>
        </div>
        {shownNotes && <p className="purchase-note">{shownNotes}</p>}
      </div>
    )
  }

  const half = currency === 'usd' && !got.notBought ? 'half' : ''
  return (
    <form
      ref={form}
      className="purchase"
      noValidate
      // A choice or a currency makes an old error stale, like typing does.
      onClick={(e) => (e.target as Element).closest('.seg, .field-switch') && setProblem(null)}
      onChange={() => setProblem(null)}
      onSubmit={(e) => {
        e.preventDefault()
        save(e.currentTarget)
      }}
    >
      <div className="form-grid">
        <HowYouGotIt notBought={got.notBought} onNotBought={(notBought) => setGot({ ...got, notBought })} />
        {got.notBought ? (
          <CameFrom got={got.got} other={got.other} onChange={(patch) => setGot({ ...got, ...patch })} />
        ) : (
          <>
            <MoneyField
              label="Paid"
              cls={`${half} money`}
              name={currency === 'usd' ? 'usd' : 'eur'}
              currency={currency}
              onCurrency={(to) => {
                const next = switchCurrency({ currency, usd, eur: price }, to)
                setCurrency(next.currency)
                setUsd(next.usd)
                setPrice(next.eur)
              }}
              value={currency === 'usd' ? usd : price}
              onText={currency === 'usd' ? setUsd : setPrice}
              {...bad(currency)}
            />
            {currency === 'usd' && (
              <Field label="In euros, only if you know it" cls="half money" name="eur" prefix="€" placeholder="0,00" inputMode="decimal" value={price} onText={setPrice} {...bad('eur')} />
            )}
          </>
        )}
        <DateField
          key="date"
          label={got.notBought ? 'Date you got it' : 'Date'}
          aria-label={got.notBought ? 'Date you got it' : 'Date bought'}
          cls={half}
          name="date"
          value={date}
          onValue={setDate}
          invalid={problem?.field === 'date'}
          errorId={problem?.field === 'date' ? errorId : undefined}
        />
        {!got.notBought && <Field label="From" aria-label="From, where you bought it" cls={half} maxLength={100} value={source} onText={setSource} />}
        {got.notBought && <p className="hint full">{NOT_BOUGHT_HINT}</p>}
        <Field label="Notes" cls="full" maxLength={500} value={notes} onText={setNotes} />
      </div>
      {problem && (
        <p id={errorId} className="form-line form-line-err" role="alert">
          {problem.text}
        </p>
      )}
      <div className="dlg-actions">
        {purchase ? (
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Clear the purchase price of this item?')) void send({ paid_cents: null })
            }}
          >
            Clear price
          </button>
        ) : (
          <span />
        )}
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={close}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}
