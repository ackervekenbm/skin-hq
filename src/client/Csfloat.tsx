// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Selling on CSFloat from the detail view, and the to-do lines for CSFloat
// sales (you send the trade offer yourself, on CSFloat with its extension).

import { useState } from 'react'
import { postJson } from './api'
import { eurosToCents, formatEuro, formatUsd, relTime } from './format'
import { csfloatNetFromPrice, steamNetFromBuyerPrice } from '../shared/fees'

export interface CsfloatItemState {
  state: 'creating' | 'listed' | 'sold'
  price_usd_cents: number
  listing_id: string | null
  external: boolean
}

export interface CsfloatTodo {
  assetid: string
  name: string
  state: CsfloatItemState['state']
  price_usd_cents: number
  sold_at: string | null
  trade_url: string | null
  conflict: string | null
}

export interface CsfloatInfo {
  eur_usd: number
  rate_date: string | null
  rate_fallback: boolean
  todo: CsfloatTodo[]
}

const TRADES_URL = 'https://csfloat.com/trades'

interface Props {
  item: {
    assetid: string
    name: string
    csfloat?: CsfloatItemState | null
    prices: Record<string, { lowest_cents: number | null } | undefined>
  }
  info: CsfloatInfo | null
  log: (kind: 'ok' | 'warn' | 'err', text: string) => void
  refresh: () => Promise<unknown>
}

export function CsfloatBox({ item, info, log, refresh }: Props) {
  const [typed, setTyped] = useState('')
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!info) return <p className="hint">CSFloat is off: set CSFLOAT_API_KEY to sell there.</p>

  const rate = info.eur_usd
  // CSFloat pays out in USD: every euro figure here is an estimate at today's rate.
  const eur = (usd: number): string => `≈ ${formatEuro(Math.round(usd / rate))}`
  const rateText = info.rate_fallback ? 'rate: fallback' : `ECB ${rate.toFixed(4)}${info.rate_date ? ` · ${info.rate_date}` : ''}`
  const cs = item.csfloat

  async function send(path: string, body: unknown, what: string, done: (r: { uncertain?: boolean; message?: string }) => string) {
    setBusy(true)
    setError(null)
    try {
      const r = await postJson<{ uncertain?: boolean; message?: string }>(path, body)
      log(r.uncertain ? 'warn' : 'ok', `${what}: ${done(r)}`)
      setTyped('')
      setConsent(false)
    } catch (err) {
      const message = (err as Error).message
      setError(message)
      log('err', `${what}: ${message}`)
    } finally {
      setBusy(false)
      await refresh()
    }
  }

  if (cs?.state === 'creating') {
    return <p className="hint hint-warn">Checking with CSFloat whether the listing went through. This updates by itself.</p>
  }
  if (cs?.state === 'sold') {
    return (
      <p className="hint hint-warn">
        Sold on CSFloat for {formatUsd(cs.price_usd_cents)}. Accept the sale and send the trade offer on CSFloat (needs the CSFloat
        extension).{' '}
        <a href={TRADES_URL} target="_blank" rel="noopener noreferrer">
          Open CSFloat trades
        </a>
      </p>
    )
  }
  if (cs?.state === 'listed') {
    const p = cs.price_usd_cents
    return (
      <div className="csfloat-box">
        <p className="mono price">
          Listed at {formatUsd(p)} {eur(p)} · you get {eur(csfloatNetFromPrice(p))} after the 2% fee ({rateText})
          {cs.external ? ' · listed on the website' : ''}
        </p>
        <div className="sell-row">
          <button
            className="btn btn-ghost"
            disabled={busy || !cs.listing_id}
            title={cs.listing_id ? undefined : 'CSFloat gave no usable listing id: delist it on the CSFloat website'}
            onClick={() => void send('/api/csfloat/delist', { assetid: item.assetid }, `delist ${item.name} on CSFloat`, () => 'done')}
          >
            {busy ? 'Sending…' : 'Delist'}
          </button>
        </div>
        {error && <p className="hint hint-err">{error}</p>}
        <p className="footnote">To change the price, delist it and list it again.</p>
      </div>
    )
  }

  const cents = eurosToCents(typed.replace(/\$/g, ''))
  const floorEur = item.prices.csfloat?.lowest_cents
  const floorUsd = floorEur != null ? Math.round(floorEur * rate) : null
  const steamEur = item.prices.steam?.lowest_cents
  // Bots snipe underpriced buy-now listings: more than 20% under the floor (or the Steam net) needs a tick.
  const ref = floorUsd ?? (steamEur != null ? Math.round(steamNetFromBuyerPrice(steamEur) * rate) : null)
  const under = cents != null && ref != null && cents < Math.floor(ref * 0.8)
  const list = () =>
    cents != null &&
    void send('/api/csfloat/list', { assetid: item.assetid, price_usd_cents: cents }, `list ${item.name} on CSFloat @ ${formatUsd(cents)}`, (r) =>
      r.uncertain ? (r.message ?? 'checking whether it went through') : 'listed',
    )
  return (
    <div className="csfloat-box">
      {floorUsd != null && (
        <div className="quick-prices">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTyped((floorUsd / 100).toFixed(2))}>
            CSFloat floor <span className="quick-price-value">≈ {formatUsd(floorUsd)}</span>
          </button>
        </div>
      )}
      <div className="sell-row">
        <input
          placeholder="Buyer pays in $"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !(under && !consent)) list()
          }}
          disabled={busy}
          inputMode="decimal"
          autoComplete="off"
          aria-label="CSFloat price in US dollars, what the buyer pays"
        />
        <button className="btn btn-primary" onClick={list} disabled={busy || cents == null || (under && !consent)}>
          {busy ? 'Sending…' : 'List on CSFloat'}
        </button>
      </div>
      {cents != null && (
        <p className="footnote mono">
          {eur(cents)} · you get {eur(csfloatNetFromPrice(cents))} after the 2% fee ({rateText})
        </p>
      )}
      {under && (
        <label className="hint hint-warn">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> List more than 20% under{' '}
          {floorUsd != null ? 'the CSFloat floor' : 'the Steam price'} anyway
        </label>
      )}
      {error && <p className="hint hint-err">{error}</p>}
      <p className="footnote">
        You type what the buyer pays, in US dollars; CSFloat keeps 2%. The item stays in your Steam inventory and SkinHQ won't sell
        it on Steam while it is listed. When it sells, send the trade offer on CSFloat with its browser extension.
      </p>
    </div>
  )
}

/** One line per CSFloat sale to deliver, or per listing that needs you (red). */
export function CsfloatTodoBanner({ todo }: { todo: CsfloatTodo[] }) {
  if (!todo.length) return null
  return (
    <div className="csfloat-todo" role="status">
      {todo.map((t) => (
        <p key={t.assetid} className={`hint ${t.conflict ? 'hint-err' : 'hint-warn'}`}>
          {t.conflict
            ? `${t.name}: ${t.conflict}.`
            : `Sold on CSFloat: ${t.name} for ${formatUsd(t.price_usd_cents)}${t.sold_at ? ` · ${relTime(t.sold_at)}` : ''}. Accept the sale and send the trade offer on CSFloat (needs the CSFloat extension).`}{' '}
          <a href={TRADES_URL} target="_blank" rel="noopener noreferrer">
            Open CSFloat trades
          </a>
          {t.trade_url && !t.conflict && (
            <>
              {' · '}
              <a href={t.trade_url} target="_blank" rel="noopener noreferrer">
                Buyer's trade link
              </a>
            </>
          )}
        </p>
      ))}
    </div>
  )
}
