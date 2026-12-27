// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useState } from 'react'
import { postJson } from './api'
import { dumpable, dumpBody, dumpWarnings, staleText, type DumpQuote, type DumpResult } from './dump'
import { formatEuro } from './format'
import { RELIST_GAP_DEFAULT_MS } from '../shared/dump'

interface DumpItem {
  assetid: string
  name: string
  purchase?: { paid_cents: number } | null
}

const STATUS_LABEL: Record<DumpResult['status'], string> = {
  listed: 'sent',
  stale: 'not sold',
  skipped: 'skipped',
  failed: 'failed',
  aborted: 'not tried',
  unknown: 'unknown',
}

/**
 * The Dump box in the detail view: quote the copies against Steam's fresh buy
 * orders, show what you get and what it costs, then send them in one request.
 */
export function DumpDialog({
  ids,
  items,
  onClose,
  onDone,
}: {
  /** The copies to dump; `items` only supplies names and purchase prices, and may lose a copy that left the grid. */
  ids: string[]
  items: DumpItem[]
  onClose: () => void
  onDone: (results: DumpResult[], name: string) => void
}) {
  const [quote, setQuote] = useState<DumpQuote | null>(null)
  const [results, setResults] = useState<DumpResult[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  const [acceptBelow, setAcceptBelow] = useState(false)
  const key = ids.join(',')

  // No synchronous setState here: the mount effect calls it.
  const fetchQuote = useCallback(
    () =>
      postJson<DumpQuote>('/api/dump/quote', { assetids: key.split(',') })
        .then(
          (q) => {
            // A tick only ever covers the price it was given for.
            setQuote(q)
            setAcceptBelow(false)
          },
          (err: Error) => setError(err.message),
        )
        .finally(() => setBusy(false)),
    [key],
  )

  useEffect(() => {
    void fetchQuote()
  }, [fetchQuote])

  const requote = () => {
    setBusy(true)
    setError(null)
    setResults(null)
    setQuote(null)
    setAcceptBelow(false)
    void fetchQuote()
  }

  const send = async () => {
    const body = quote && dumpBody(ids, quote, acceptBelow)
    if (!body) return
    setBusy(true)
    setError(null)
    try {
      const r = await postJson<{ market_hash_name: string; results: DumpResult[] }>('/api/dump', body)
      setResults(r.results)
      onDone(r.results, r.market_hash_name)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const name = (id: string) => items.find((i) => i.assetid === id)?.name ?? id
  const sendable = quote != null && dumpable(quote)
  const warnings = quote ? dumpWarnings(quote, items.filter((i) => !quote.skipped.some((s) => s.assetid === i.assetid)).map((i) => i.purchase?.paid_cents)) : []
  const listed = results?.filter((r) => r.status === 'listed') ?? []

  return (
    <section className="dump-box" aria-label="Dump into the highest buy order" aria-busy={busy}>
      <h3 className="dump-title">Dump {ids.length === 1 ? 'this copy' : `${ids.length} copies`}</h3>
      {busy && !quote && !results && <p className="hint">Checking the buy orders…</p>}
      {error && <p className="hint hint-err" role="alert">{error}</p>}
      {!quote && !results && !busy && (
        <div className="sell-row">
          <button className="btn btn-primary" onClick={requote}>
            Retry
          </button>
          <button className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        </div>
      )}

      {quote && !results && (
        <>
          {sendable && (
            <p className="mono">
              {quote.count} × {formatEuro(quote.net_cents)} (buyers pay {formatEuro(quote.fill_cents)}) · total you get{' '}
              <strong>{formatEuro(quote.count * quote.net_cents)}</strong>
            </p>
          )}
          {warnings.map((w) => (
            <p key={w} className="hint hint-warn">{w}</p>
          ))}
          {quote.skipped.map((s) => (
            <p key={s.assetid} className="hint">{name(s.assetid)}: {s.message}, left out.</p>
          ))}
          {sendable && quote.below_market && (
            <label className="dump-accept">
              <input type="checkbox" checked={acceptBelow} onChange={(e) => setAcceptBelow(e.target.checked)} /> Sell more than 20% under the
              lowest listing anyway
            </label>
          )}
          <p className="footnote">
            Dump lists every copy at the highest buy order that fills them all. Each sells the moment you approve it in Steam Mobile, if that
            buy order is still there; otherwise it stays listed at this price. If the top buy order is your own, you buy it back and pay the fee.
            Approve them in Steam Mobile now; if you can't, decline them there.
          </p>
          <div className="sell-row">
            <button className="btn btn-primary" disabled={busy || !dumpBody(ids, quote, acceptBelow)} onClick={() => void send()}>
              {busy ? `Listing ${quote.count}, about ${Math.ceil((quote.count * RELIST_GAP_DEFAULT_MS) / 1000)} s…` : `Confirm dump (${formatEuro(quote.count * quote.net_cents)})`}
            </button>
            <button className="btn btn-ghost" disabled={busy} onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      )}

      {results && (
        <>
          <ul className="dump-results" aria-live="polite">
            {results.map((r) => (
              <li key={r.assetid} className={`dump-${r.status}`}>
                {name(r.assetid)}: {STATUS_LABEL[r.status]}
                {r.status === 'listed' && ` at ${formatEuro(r.bid_cents)}, you get ${formatEuro(r.net_cents)}`}
                {r.status === 'stale' && `: ${staleText(r)}`}
                {'message' in r && `: ${r.message}`}
              </li>
            ))}
          </ul>
          {listed.length > 0 && (
            <p className="hint hint-warn">
              Approve these in Steam Mobile now. If you can't, decline them there: approved later, they list at this price even if the buy order
              is gone.
            </p>
          )}
          <div className="sell-row">
            {results.some((r) => r.status === 'stale') && (
              <button className="btn btn-primary" disabled={busy} onClick={requote}>
                Re-quote
              </button>
            )}
            <button className="btn btn-ghost" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      )}
    </section>
  )
}
