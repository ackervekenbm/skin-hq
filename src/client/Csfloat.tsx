// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Selling on CSFloat from the detail view, and the to-do lines for CSFloat
// sales (you send the trade offer yourself, on CSFloat with its extension).

import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { postJson } from './api'
import { formatEuro, formatUsd, relTime } from './format'
import { csfloatNetFromPrice, underpriced } from '../shared/fees'
import { usdToCents } from '../shared/money'
import type { CsfloatGrid, CsfloatTodo } from '../server/csfloatSelling'
import { hideSale, parseHidden, shownSales } from './hiddenSales'
import type { GridItem } from '../server/sync'

const TRADES_URL = 'https://csfloat.com/trades'

interface Props {
  item: Pick<GridItem, 'assetid' | 'name' | 'csfloat' | 'prices'>
  info: CsfloatGrid | null
  log: (kind: 'ok' | 'warn' | 'err', text: string) => void
  refresh: () => Promise<unknown>
}

export function CsfloatBox({ item, info, log, refresh }: Props) {
  const [typed, setTyped] = useState('')
  // The price the "list under the market anyway" tick was given for: consent holds for that price only.
  const [consentCents, setConsentCents] = useState<number | null>(null)
  // A price the server refused as too far under the market (its prices can be newer than this grid's).
  const [refusedCents, setRefusedCents] = useState<number | null>(null)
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
      setConsentCents(null)
    } catch (err) {
      const message = (err as Error).message
      setError(message)
      // The server's floor check refused it: offer the tick-box for this price.
      if (/20% under the market/.test(message)) setRefusedCents(usdToCents(typed))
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
            onClick={() => void send('/api/csfloat/delist', { assetid: item.assetid }, `delist ${item.name} on CSFloat`, () => 'done')}
          >
            {busy ? 'Sending…' : 'Delist'}
          </button>
        </div>
        {!cs.listing_id && <p className="hint hint-warn">CSFloat gave no usable listing id: delist it on the CSFloat website.</p>}
        {error && <p className="hint hint-err">{error}</p>}
        <p className="footnote">To change the price, delist it and list it again.</p>
      </div>
    )
  }

  const cents = usdToCents(typed)
  const floorEur = item.prices.csfloat?.lowest_cents
  const floorUsd = floorEur != null && floorEur > 0 ? Math.round(floorEur * rate) : null
  // Bots snipe underpriced buy-now listings: more than 20% under the floor (or the Steam net) needs a tick.
  const under = cents != null && (refusedCents === cents || underpriced(cents, floorEur, item.prices.steam?.lowest_cents, rate))
  const consent = cents != null && consentCents === cents
  const list = () =>
    cents != null &&
    !(under && !consent) &&
    void send('/api/csfloat/list', { assetid: item.assetid, price_usd_cents: cents, accept_below_floor_cents: under ? cents : null }, `list ${item.name} on CSFloat @ ${formatUsd(cents)}`, (r) =>
      r.uncertain ? (r.message ?? 'checking whether it went through') : 'listed',
    )
  return (
    <div className="csfloat-box">
      {floorUsd != null && (
        <div className="quick-prices">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
              setTyped((floorUsd / 100).toFixed(2))
              setConsentCents(null)
            }}>
            CSFloat floor <span className="quick-price-value">≈ {formatUsd(floorUsd)}</span>
          </button>
        </div>
      )}
      <div className="sell-row">
        <input
          placeholder="Buyer pays in $"
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value)
            setConsentCents(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') list()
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
      {typed.trim() !== '' && cents == null && <p className="hint hint-err">Type a dollar amount like 1234.56 (a dot, at most two decimals).</p>}
      {cents != null && (
        <p className="footnote mono">
          {eur(cents)} · you get {eur(csfloatNetFromPrice(cents))} after the 2% fee ({rateText})
        </p>
      )}
      {under && (
        <label className="hint hint-warn">
          <input type="checkbox" checked={consent} onChange={(e) => setConsentCents(e.target.checked ? cents : null)} /> List{' '}
          {formatUsd(cents!)} more than 20% under{' '}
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

const HIDDEN = 'skin-hq-hidden-sales'
const readHidden = (): string[] => {
  try {
    return parseHidden(localStorage.getItem(HIDDEN))
  } catch {
    return [] // storage blocked
  }
}

/** One line per CSFloat sale to deliver, or per listing that needs you (red). */
export function CsfloatTodoBanner({ todo: all }: { todo: CsfloatTodo[] }) {
  const [hidden, setHidden] = useState(readHidden)
  const box = useRef<HTMLDivElement>(null)
  const hiddenAt = useRef(-Infinity)
  const todo = shownSales(all, hidden)
  const hide = (t: CsfloatTodo, at: number) => {
    // The next line moves up under the pointer: a double click must not hide that one too.
    if (at - hiddenAt.current < 500) return
    hiddenAt.current = at
    // Read again: another tab may have hidden one too.
    const next = hideSale(all, [...new Set([...hidden, ...readHidden()])], t)
    flushSync(() => setHidden(next))
    ;(box.current ?? document.querySelector<HTMLElement>('main h2'))?.focus()
    try {
      localStorage.setItem(HIDDEN, JSON.stringify(next))
    } catch {
      /* storage blocked: hidden until a reload */
    }
  }
  if (!todo.length) return null
  return (
    <div ref={box} className="csfloat-todo" role="status" tabIndex={-1}>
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
          {!t.conflict && (
            <button type="button" className="btn btn-ghost btn-sm" aria-label={`Trade sent, hide this: ${t.name}`} onClick={(e) => hide(t, e.timeStamp)}>
              Trade sent, hide this
            </button>
          )}
        </p>
      ))}
    </div>
  )
}
