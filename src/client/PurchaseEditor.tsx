// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { useState } from 'react'
import { postJson } from './api'
import { centsToEuros, formatAmount, formatPnl, paidToCents, type GridPrice } from './format'
import { bestFromPrices, type Venue } from '../shared/fees'

export interface Purchase {
  paid_cents: number
  paid_at: string | null
  source: string | null
  notes: string | null
}

const VENUE: Record<Venue, string> = { steam: 'Steam', csfloat: 'CSFloat', skinport: 'Skinport' }

const formatDate = (iso: string): string =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** What you paid for one item, its P&L against the best venue, and a form to set or clear it. */
export function PurchaseEditor({
  item,
  onSaved,
}: {
  item: { assetid: string; prices: Record<string, GridPrice>; purchase?: Purchase | null }
  onSaved: () => void
}) {
  const purchase = item.purchase ?? null
  const [editing, setEditing] = useState(false)
  const [price, setPrice] = useState('')
  const [date, setDate] = useState('')
  const [source, setSource] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const best = bestFromPrices(item.prices)

  const open = () => {
    setPrice(purchase ? centsToEuros(purchase.paid_cents) : '')
    setDate(purchase?.paid_at ?? '')
    setSource(purchase?.source ?? '')
    setNotes(purchase?.notes ?? '')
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
    const cents = paidToCents(price)
    if (cents == null) {
      setError('Type the price you paid in euros, like 12,50.')
      return
    }
    void send({ paid_cents: cents, paid_at: date || null, source, notes })
  }

  if (!editing) {
    return (
      <div className="purchase">
        <div className="detail-refresh">
          <span className="muted">
            {purchase ? (
              <>
                {`Paid ${formatAmount(purchase.paid_cents)}`}
                {purchase.paid_at && ` · ${formatDate(purchase.paid_at)}`}
                {purchase.source && ` · ${purchase.source}`}
                {best ? (
                  <>
                    {' — P&L '}
                    <span className={best.net_cents < purchase.paid_cents ? 'pnl-neg' : 'pnl-pos'} title="What the best venue nets after its seller fee, minus what you paid">
                      {formatPnl(best.net_cents - purchase.paid_cents, purchase.paid_cents)}
                    </span>
                    {` vs ${VENUE[best.venue]}`}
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
        {purchase?.notes && <p className="muted purchase-notes">{purchase.notes}</p>}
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
      <div className="sell-row">
        <input value={price} onChange={(e) => setPrice(e.target.value)} placeholder="Paid in €" inputMode="decimal" aria-label="Price you paid in euros" autoFocus />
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
