// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState } from 'react'
import { postJson } from './api'
import { CurrencySwitch, type Currency } from './Fields'
import { centsToEuros, formatEuro, formatPnl, formatUsd, paidToCents, type GridPrice } from './format'
import { formatDay, switchCurrency, typedCents } from './ledgerView'
import { bestFromPrices, VENUE_LABEL } from '../shared/fees'

export interface Purchase {
  paid_cents: number
  paid_at: string | null
  source: string | null
  notes: string | null
  paid_usd_cents?: number
  rate_source?: string | null
}

/** What you paid for one item, its P&L against the best venue, and a form to set or clear it. */
export function PurchaseEditor({
  item,
  onSaved,
}: {
  item: { assetid: string; prices: Record<string, GridPrice>; purchase?: Purchase | null; purchase_notes?: string }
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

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
    setError(null)
    setEditing(true)
  }

  const send = async (body: Record<string, unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await postJson('/api/purchase', { assetid: item.assetid, ...body })
      setEditing(false)
      onSaved()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const save = () => {
    const rest = { paid_at: date || null, source, notes }
    const cents = paidToCents(price)
    if (currency === 'usd') {
      const dollars = typedCents(usd)
      if (dollars == null || (price.trim() && cents == null)) {
        setError('Type the price you paid in dollars, like 12.50. Euros are optional.')
        return
      }
      void send({ paid_usd_cents: dollars, paid_cents: cents ?? undefined, ...rest })
      return
    }
    if (cents == null) {
      setError('Type the price you paid in euros, like 12,50.')
      return
    }
    void send({ paid_cents: cents, ...rest })
  }

  if (!editing) {
    return (
      <div className="purchase">
        <div className="detail-refresh">
          <span className="muted">
            {purchase ? (
              <>
                {purchase.paid_cents === 0
                  ? `Not bought${purchase.source ? `, from ${purchase.source}` : ''}`
                  : `Paid ${formatEuro(purchase.paid_cents)}`}
                {purchase.paid_cents !== 0 && purchase.paid_usd_cents != null && ` (${formatUsd(purchase.paid_usd_cents)})`}
                {purchase.paid_at && ` · ${formatDay(purchase.paid_at)}`}
                {purchase.paid_cents !== 0 && purchase.source && ` · ${purchase.source}`}
                {best ? (
                  <>
                    {' — P&L '}
                    <span className={best.net_cents < purchase.paid_cents ? 'pnl-neg' : 'pnl-pos'} title="What the best venue nets after its seller fee, minus what you paid">
                      {formatPnl(best.net_cents - purchase.paid_cents, purchase.paid_cents)}
                    </span>
                    {` vs ${VENUE_LABEL[best.venue]}`}
                  </>
                ) : (
                  ' — no price yet'
                )}
              </>
            ) : (
              'No purchase price'
            )}
          </span>
          <button className="btn btn-ghost btn-sm" onClick={open}>
            {purchase ? 'Edit' : 'Add purchase price'}
          </button>
        </div>
        {(purchase?.notes ?? item.purchase_notes) && <p className="muted purchase-notes">{purchase?.notes ?? item.purchase_notes}</p>}
      </div>
    )
  }

  return (
    <form
      className="purchase purchase-form"
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
    >
      <CurrencySwitch
        value={currency}
        onChange={(to) => {
          const next = switchCurrency({ currency, usd, eur: price }, to)
          setCurrency(next.currency)
          setUsd(next.usd)
          setPrice(next.eur)
        }}
      />
      {currency === 'usd' && (
        <div className="sell-row">
          <input value={usd} onChange={(e) => setUsd(e.target.value)} placeholder="Paid in $" inputMode="decimal" aria-label="Price you paid in dollars" />
        </div>
      )}
      <div className="sell-row">
        <input
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          placeholder={currency === 'usd' ? 'In € (optional)' : 'Paid in €'}
          inputMode="decimal"
          aria-label={currency === 'usd' ? 'What that was in euros, if you know it' : 'Price you paid in euros'}
          autoFocus
        />
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Date bought" />
      </div>
      <div className="sell-row">
        <input value={source} onChange={(e) => setSource(e.target.value)} placeholder="Source (Skinport, trade, drop…)" maxLength={100} aria-label="Source" />
      </div>
      <div className="sell-row">
        <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes" maxLength={500} aria-label="Notes" />
      </div>
      {error && <p className="hint hint-err">{error}</p>}
      <div className="sell-row">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          Save
        </button>
        {purchase && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Clear the purchase price of this item?')) void send({ paid_cents: null })
            }}
          >
            Clear
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditing(false)}>
          Cancel
        </button>
      </div>
    </form>
  )
}
