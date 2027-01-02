// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useRef, useState } from 'react'
import { DUMP_MAX, type DumpResult } from '../shared/dump'
import { steamBuyerPriceFromSeller, VENUE_LABEL, type BestCashOut } from '../shared/fees'
import type { CompareRow } from '../server/compare'
import type { GridItem, GridResponse } from '../server/sync'
import { api, postJson } from './api'
import { Clock } from './Clock'
import { CsfloatBox } from './Csfloat'
import { DumpDialog } from './DumpDialog'
import {
  centsToEuros,
  CSFLOAT_OFF,
  eurosToCents,
  formatEuro,
  formatClock,
  formatFloat,
  formatMoment,
  formatUnlock,
  isStatTrak,
  marketIcon,
  parseStickers,
  quickPrices,
  relTime,
  wearOf,
} from './format'
import { canCancel, canSell, itemState, ITEM_STATE_LABEL, stateTone } from './itemState'
import { PriceTable } from './PriceTable'
import { PurchaseEditor } from './PurchaseEditor'
import { SoldTable } from './SoldTable'
import { StrategyNote } from './StrategyNote'
import { StrategyPicker } from './StrategyPicker'

const money = (cents: number | null | undefined): string | null => (cents != null ? formatEuro(cents) : null)

/** "CSFloat nets 4.2% more than Steam." for the detail view; null with a single venue. */
function verdictText(best: BestCashOut | null): string | null {
  if (!best?.runnerUp || best.deltaPercent == null) return null
  const wallet = best.venue === 'steam' || best.runnerUp === 'steam' ? ' (before wallet-vs-cash trade-offs)' : ''
  return best.deltaPercent === 0
    ? `${VENUE_LABEL[best.venue]} and ${VENUE_LABEL[best.runnerUp]} net the same${wallet}.`
    : `${VENUE_LABEL[best.venue]} nets ${best.deltaPercent.toFixed(1)}% more than ${VENUE_LABEL[best.runnerUp]}${wallet}.`
}

/** What a sell button is doing. */
export type SellAction = 'sell' | 'relist' | 'cancel'

// Retry is above the message: on a small screen that would be out of sight.
const intoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'nearest' })

interface Props {
  /** The item as it was when opened; its current state comes from the grid. */
  item: GridItem
  grid: GridResponse
  /** The typed ask, kept per asset by the app so it survives closing the view. */
  ask: string
  onAsk: (text: string) => void
  /** A sell, relist or cancel of this item is on its way to Steam. */
  sending?: SellAction
  onSell: (item: GridItem, retryCents?: number) => void
  onRelist: (item: GridItem) => void
  onCancel: (item: GridItem) => void
  /** Why the last sell, relist or cancel of this item failed. */
  refused?: string
  clearRefused: () => void
  onDumped: (results: DumpResult[], name: string) => void
  onSaved: () => void
  onClose: () => void
  refreshGrid: (opts?: { silent?: boolean }) => Promise<unknown>
  log: (kind: 'ok' | 'warn' | 'err', text: string) => void
}

/** One item's prices, purchase and selling. Rendered with the asset id as key on its Overlay: everything it keeps is about that item. */
export function DetailModal({ item, grid, ask, onAsk, sending, refused, clearRefused, onSell, onRelist, onCancel, onDumped, onSaved, onClose, refreshGrid, log }: Props) {
  const [compare, setCompare] = useState<CompareRow | null>(null)
  const [compareLoading, setCompareLoading] = useState(true)
  const [refreshingPrices, setRefreshingPrices] = useState(false)
  // Bumped after every manual refresh so the sold table fetches again.
  const [soldRev, setSoldRev] = useState(0)
  const [venue, setVenue] = useState<'steam' | 'csfloat'>('steam')
  // The copies the Dump box is selling, or null when it is closed.
  const [dumpIds, setDumpIds] = useState<string[] | null>(null)

  const current = grid.items.find((i) => i.assetid === item.assetid) ?? item
  const hash = item.market_hash_name
  useEffect(() => {
    let cancelled = false
    api<{ compare: CompareRow | null }>(`/api/compare?hash=${encodeURIComponent(hash)}`)
      .then((r) => {
        if (!cancelled) setCompare(r.compare)
      })
      .catch((err: Error) => log('err', `compare: ${err.message}`))
      .finally(() => {
        if (!cancelled) setCompareLoading(false)
      })
    return () => {
      cancelled = true
    }
    // Again when the item's prices change: a refresh can finish after the view was closed and reopened.
  }, [hash, log, current.pricesSyncedAt])

  async function refreshPrices() {
    setRefreshingPrices(true)
    try {
      const r = await postJson<{ compare: CompareRow | null; errors: string[] }>('/api/price/refresh', { hash })
      setCompare(r.compare)
      for (const e of r.errors) log('warn', `prices ${item.name}: ${e}`)
      if (r.errors.length === 0) log('ok', `prices ${item.name}: refreshed`)
      await refreshGrid({ silent: true })
    } catch (err) {
      log('err', `prices ${item.name}: ${(err as Error).message}`)
    } finally {
      setRefreshingPrices(false)
      setSoldRev((n) => n + 1)
    }
  }

  const busy = sending != null
  // A disabled button loses the focus: give it back once Steam has answered.
  const pressed = useRef<HTMLElement | null>(null)
  const run = (action: () => void) => {
    pressed.current = document.activeElement as HTMLElement | null
    action()
  }
  useEffect(() => {
    if (busy || !pressed.current) return
    const from = pressed.current
    pressed.current = null
    if (document.activeElement?.closest('.modal-panel')) return
    if (from.isConnected) from.focus()
    if (document.activeElement !== from) document.querySelector<HTMLElement>('.modal-panel h2')?.focus()
  }, [busy])

  const state = itemState(current)
  const sellable = canSell(current)
  const listed = canCancel(current) && current.listing != null
  const priceable = sellable || listed
  const submit = () => run(() => (listed ? onRelist(current) : onSell(current)))
  const onCsfloat = state.startsWith('csfloat_')
  const shownVenue = onCsfloat ? 'csfloat' : sellable ? venue : 'steam'
  const steamBox = shownVenue === 'steam'
  const chips = quickPrices(current.prices.steam)
  const typedAsk = eurosToCents(ask)
  const wear = wearOf(item.market_hash_name)
  const st = isStatTrak(item.name, item.market_hash_name)
  const isCharm = /^charm \|/i.test(item.name) || /^charm \|/i.test(item.market_hash_name)
  const idParts: string[] = []
  if (!isCharm) {
    if (item.own?.float_value != null) idParts.push(`Float ${formatFloat(item.own.float_value)}`)
    if (item.own?.paint_seed != null) idParts.push(`Seed ${item.own.paint_seed}`)
  }
  let stickerCount = 0
  try {
    const own = item.own?.stickers ? (JSON.parse(item.own.stickers) as { stickers?: unknown[] }) : null
    if (own && Array.isArray(own.stickers)) stickerCount = own.stickers.length
  } catch {
    /* ignore malformed sticker payloads */
  }
  if (stickerCount === 0) stickerCount = parseStickers(item.prices.csfloat?.stickers).length
  return (
    <div className="modal-panel">
      <div className="detail-head">
        <div className="detail-img">
          <img src={marketIcon(item)} alt="" loading="lazy" />
        </div>
        <div className="detail-title">
          <h2 tabIndex={-1}>{item.name}</h2>
          <div className="detail-meta">
            {wear && <span className="wear-badge">{wear}</span>}
            {st && <span className="stat-badge">StatTrak</span>}
            {item.rarity?.name && <span className="badge">{item.rarity.name}</span>}
          </div>
          <p className="muted mono">{item.market_hash_name}</p>
          {(idParts.length > 0 || stickerCount > 0) && (
            <p className="muted detail-id">
              {idParts.join(' · ')}
              {stickerCount > 0 && `${idParts.length > 0 ? ' · ' : ''}${stickerCount} sticker${stickerCount > 1 ? 's' : ''} attached`}
            </p>
          )}
          {(() => {
            const copies = grid.items.filter((i) => i.market_hash_name === current.market_hash_name)
            return (
              <StrategyPicker
                key={current.assetid}
                assetid={current.assetid}
                strategy={current.strategy ?? null}
                scope={current.strategy_scope ?? null}
                copies={copies.length}
                overrides={copies.filter((i) => i.strategy_scope === 'asset').length}
                onSaved={onSaved}
              />
            )
          })()}
        </div>
        <button className="btn btn-icon modal-close" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="detail-body">
        <PurchaseEditor key={current.assetid} item={current} onSaved={onSaved} />
        <div className="detail-refresh">
          <span className="muted">
            {compare?.steam.fetched_at ? `Prices from ${relTime(compare.steam.fetched_at)}` : 'No prices fetched yet'}
          </span>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => void refreshPrices()}
            disabled={refreshingPrices}
            title="Fetch this item's prices from every price source now"
          >
            {refreshingPrices ? 'Refreshing…' : 'Refresh prices'}
          </button>
        </div>
        {!compare ? (
          <p className="muted">{compareLoading ? 'Loading prices…' : 'No price data for this item yet.'}</p>
        ) : (
          <>
            {verdictText(compare.best) && <p className="verdict">{verdictText(compare.best)}</p>}
            <div className="compare-cols">
              <PriceTable
                title={`Steam (${compare.listed ? 'listed' : 'not listed'})`}
                rows={[
                  ['Floor (buyer pays)', money(compare.steam.lowest_cents)],
                  ['Volume 24h', compare.steam.volume],
                  ['Top buy order', money(compare.steam.highest_buy_cents)],
                  ['Buy order quantity', compare.steam.buy_count],
                ]}
                net={['Net after ~15% fee', compare.steam.net_cents]}
                error={compare.steam.error}
              />
              <PriceTable
                title="CSFloat cash-out"
                rows={[
                  ['Floor (buyer pays)', money(compare.csfloat?.lowest_cents)],
                  [<span title="Fetched with the Refresh prices button only">Top buy order (on refresh)</span>, money(compare.csfloat?.highest_buy_cents)],
                  ['Float ref', formatFloat(compare.csfloat?.float_value)],
                  ['Paint seed', compare.csfloat?.paint_seed],
                  ['Stickers', compare.csfloat?.stickers?.map((s) => (s.slot > 0 ? `[${s.slot}] ` : '') + s.name).join(', ') || null],
                ]}
                net={['Net after 2% fee', compare.csfloat?.net_cents ?? null]}
                error={compare.csfloat?.error}
                empty={compare.csfloat ? undefined : !grid.providers.includes('csfloat') ? CSFLOAT_OFF : 'No CSFloat data synced for this item yet.'}
              />
              <PriceTable
                title="Skinport cash-out"
                rows={[
                  ['Floor (buyer pays)', money(compare.skinport?.lowest_cents)],
                  ['Listings', compare.skinport?.sell_count],
                  ['Median price', money(compare.skinport?.median_cents)],
                ]}
                net={['Net after 8% fee', compare.skinport?.net_cents ?? null]}
                error={compare.skinport?.error}
                empty={compare.skinport ? undefined : 'No Skinport data synced for this item yet.'}
              />
            </div>
            <p className="muted footnote">
              All prices in EUR; CSFloat converted from USD at the ECB daily rate (or FX_EUR_USD while it can't be fetched).
              Steam proceeds stay in your wallet (not cash); CSFloat and Skinport pay out cash.
            </p>
          </>
        )}
        <SoldTable
          key={`${current.assetid}-${soldRev}`}
          assetid={current.assetid}
          empty={!grid.providers.includes('csfloat') ? CSFLOAT_OFF : 'No sales recorded yet.'}
        />
      </div>

      <div className="modal-sell">
        <div className="c-status">
          <span className={`badge${stateTone(state)}`}>{ITEM_STATE_LABEL[state]}</span>
          {(() => {
            // Steam's listing price, like the sell box, is what you receive; buyers pay Steam's fee on top.
            const ask = state === 'listed' ? current.listing?.price_cents : state === 'awaiting' ? current.pending?.price_cents : null
            return ask != null ? (
              <span className="mono price">
                you get {formatEuro(ask)} · buyers see {formatEuro(steamBuyerPriceFromSeller(ask))}
              </span>
            ) : null
          })()}
        </div>

        {state === 'awaiting' && current.pending && (
          <p className="hint" aria-live="off">
            Steam is holding this sell until you approve it in the Steam Mobile app. Nothing is live on the market yet, and
            this card updates by itself once you do.{' '}
            <Clock>
              {(now) => {
                const p = current.pending!
                const at = (iso: string) => new Date(iso).getTime()
                return (
                  <>
                    <span className="mono">Waiting {formatClock(now - at(p.created_at))}.</span>
                    {p.checks_at && p.gives_up_at && (
                      <>
                        {' '}
                        {now < at(p.checks_at)
                          ? `The app asks Steam whether it went through in ${formatClock(at(p.checks_at) - now)}`
                          : 'The app is checking with Steam'}
                        , and stops waiting in {formatClock(at(p.gives_up_at) - now)}.
                      </>
                    )}
                  </>
                )
              }}
            </Clock>
          </p>
        )}
        {state === 'restricted' && (
          <p className="hint">
            Steam doesn't let you sell this on the Market yet
            {current.unlocks_at
              ? `: it unlocks ${formatUnlock(current.unlocks_at)} (${formatMoment(current.unlocks_at)}).`
              : '.'}
          </p>
        )}
        {state === 'rejected' && (
          <div className="hint hint-warn retry">
            <p>
              That sell wasn't approved in Steam Mobile: it was declined there, or the confirmation expired (Steam doesn't say
              which). Nothing was listed and the item is available again.
            </p>
            {current.pending?.price_cents != null && (
              <button
                className="btn btn-primary btn-sm"
                onClick={() => run(() => onSell(current, current.pending?.price_cents ?? undefined))}
                disabled={busy}
              >
                Retry at {formatEuro(current.pending.price_cents)}
              </button>
            )}
          </div>
        )}

        {((sellable && grid.csfloat) || onCsfloat) && (
          <div className="venue-switch" role="group" aria-label="Sell on">
            {(['steam', 'csfloat'] as const).map((v) => (
              <button
                key={v}
                type="button"
                className={`btn btn-sm ${shownVenue === v ? 'btn-primary' : 'btn-ghost'}`}
                aria-pressed={shownVenue === v}
                disabled={v === 'steam' ? onCsfloat : !grid.csfloat}
                onClick={() => {
                  clearRefused()
                  setVenue(v)
                }}
              >
                {v === 'steam' ? 'Steam' : 'CSFloat'}
              </button>
            ))}
          </div>
        )}
        {shownVenue === 'csfloat' && (
          <CsfloatBox key={current.assetid} item={current} info={grid.csfloat} log={log} refresh={() => refreshGrid()} />
        )}

        {steamBox && priceable && (
          <StrategyNote
            item={current}
            listed={listed}
            onFill={(cents) => onAsk(centsToEuros(cents))}
          />
        )}
        {steamBox && priceable && chips.length > 0 && (
          <div className="quick-prices">
            <span className="quick-prices-label">Quick ask · you get / buyers see</span>
            {chips.map((chip) => (
              <button
                key={chip.label}
                type="button"
                className="btn btn-ghost btn-sm"
                title={chip.title}
                onClick={() => onAsk(centsToEuros(chip.cents))}
              >
                {chip.label}
                <span className="quick-price-value">{formatEuro(chip.cents)}</span>
                <span className="quick-price-buyer" aria-label={`buyers see ${formatEuro(chip.buyerCents)}`}>
                  / {formatEuro(chip.buyerCents)}
                </span>
              </button>
            ))}
          </div>
        )}

        {steamBox && (
        <div className="sell-row">
          <input
            placeholder={listed ? 'New ask in €' : sellable ? 'Your ask in €' : '—'}
            value={ask}
            onChange={(e) => onAsk(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
            }}
            disabled={!priceable}
            readOnly={busy}
            inputMode="decimal"
            autoComplete="off"
            aria-label="Your ask price in euros"
          />
          {priceable && (
            <button
              className="btn btn-primary"
              onClick={submit}
              disabled={busy}
              title={listed ? 'Cancel the current listing and list it again at this price' : undefined}
            >
              {sending && sending !== 'cancel' ? 'Sending…' : listed ? 'Relist' : state === 'rejected' ? 'Try again' : 'Sell'}
            </button>
          )}
          {canCancel(current) && current.listing && (
            <button className="btn btn-ghost" disabled={busy} onClick={() => run(() => onCancel(current))}>
              {sending === 'cancel' ? 'Cancelling…' : 'Cancel listing'}
            </button>
          )}
        </div>
        )}
        {refused && (
          <p ref={intoView} className="hint hint-err" role="alert">
            {refused}
          </p>
        )}
        {(() => {
          // The box stays open after the dump, when the copies are no longer sellable, to show the outcome.
          if (dumpIds) {
            const copies = grid.items.filter((i) => dumpIds.includes(i.assetid))
            return <DumpDialog key={dumpIds.join(',')} ids={dumpIds} items={copies} onClose={() => setDumpIds(null)} onDone={onDumped} />
          }
          if (!steamBox || !sellable || current.prices.steam?.highest_buy_cents == null) return null
          const all = grid.items.filter((i) => i.market_hash_name === current.market_hash_name && canSell(i) && i.assetid !== current.assetid)
          const copies = [current, ...all].slice(0, DUMP_MAX)
          const total = all.length + 1
          const title = `Sell into the highest Steam buy order (${formatEuro(current.prices.steam.highest_buy_cents)})`
          // The Dump strategy makes these the main buttons.
          const cls = current.strategy === 'dump' ? 'btn btn-primary' : 'btn btn-ghost'
          return (
            <div className="sell-row">
              <button className={cls} title={title} onClick={() => setDumpIds([current.assetid])}>
                Dump
              </button>
              {copies.length > 1 && (
                <button className={cls} title={title} onClick={() => setDumpIds(copies.map((i) => i.assetid))}>
                  {copies.length < total ? `Dump ${copies.length} of ${total} copies` : `Dump all ${total} copies`}
                </button>
              )}
            </div>
          )
        })()}
        {steamBox && priceable && typedAsk == null && !/^\s*€?\s*(\d+[.,]|0?|[.,])\s*$/.test(ask) && (
          <p className="hint hint-err">Type an amount like 12,50 or 1234,50 (1,234 could mean two things).</p>
        )}
        {steamBox && priceable && (
          <p className="footnote">
            You type the amount you receive; Steam adds its fee on top
            {typedAsk != null ? `, so buyers will see ${formatEuro(steamBuyerPriceFromSeller(typedAsk))}.` : '.'} The quick
            asks above already account for it.
            {listed && ' Relist cancels the current listing first, then lists it at the new price for you to approve in Steam Mobile.'}
          </p>
        )}
      </div>
    </div>
  )
}
