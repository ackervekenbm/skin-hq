// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { memo } from 'react'
import { bestFromPrices, VENUE_LABEL } from '../shared/fees'
import type { GridItem } from '../server/sync'
import { Clock } from './Clock'
import { baseName, formatAmount, formatClock, formatEuro, formatFloat, formatGridPrice, formatUsd, isStatTrak, marketIcon, parseStickers, wearOf } from './format'
import { itemState, ITEM_STATE_LABEL, stateTone } from './itemState'
import { SoldLine } from './SoldLine'
import { StrategyTags } from './StrategyNote'

interface Props {
  item: GridItem
  /** cardTime(item): passed in, so the card renders again when that text changes. */
  when: string
  eurUsd: number | null
  onOpen: (item: GridItem) => void
}

/** One item in the grid. Memoised: a big inventory must not render again on every key press. */
export const ItemCard = memo(function ItemCard({ item, when, eurUsd, onOpen }: Props) {
  const wear = wearOf(item.market_hash_name)
  const st = isStatTrak(item.name, item.market_hash_name)
  const state = itemState(item)
  const steam = item.prices.steam
  const csfloat = item.prices.csfloat
  const skinport = item.prices.skinport
  const best = bestFromPrices(item.prices)
  const stickers = parseStickers(csfloat?.stickers)
  const ownStickersRaw = item.own
    ? (() => {
        try {
          return JSON.parse(item.own.stickers ?? 'null')
        } catch {
          return null
        }
      })()
    : null
  const ownStickerCount =
    ownStickersRaw && Array.isArray(ownStickersRaw.stickers) ? ownStickersRaw.stickers.length : 0
  const stickerCount = item.own ? ownStickerCount : stickers.length
  const isCharm = /^charm \|/i.test(item.name) || /^charm \|/i.test(item.market_hash_name)
  const charmPattern = ownStickersRaw?.keychains?.length ? ownStickersRaw.keychains[0].pattern : null
  const ownStickersArr =
    ownStickersRaw && Array.isArray(ownStickersRaw.stickers)
      ? (ownStickersRaw.stickers as Array<{ stickerId: number; slot: number; wear?: number; name?: string | null; image?: string | null }>)
      : []
  const ownKeychainsArr =
    ownStickersRaw && Array.isArray(ownStickersRaw.keychains)
      ? (ownStickersRaw.keychains as Array<{
          stickerId: number
          slot: number
          pattern?: number
          name?: string | null
          image?: string | null
          steam_cents?: number | null
          csfloat_cents?: number | null
          steam_median_cents?: number | null
          steam_buy_cents?: number | null
          steam_buy_count?: number | null
          steam_volume?: number | null
        }>)
      : []
  const showFloat = isCharm ? false : item.own ? item.own.float_value != null : csfloat?.float_value != null
  const showSeed = isCharm ? false : item.own ? item.own.paint_seed != null : csfloat?.paint_seed != null
  const showIdentity = isCharm || showFloat || showSeed
  return (
    <article className="item-card">
      <div className="c-head">
        <h3 className="c-title">
          {baseName(item.name)}
          {st && <span className="stat-badge">StatTrak</span>}
        </h3>
        <StrategyTags item={item} />
      </div>

      <div className="c-body">
        <div className="c-id">
          <div className="c-img">
            <img src={marketIcon(item)} alt="" loading="lazy" />
          </div>
          {showIdentity && (
            <div className="c-float">
              {wear && <span className="wear-badge">{wear}</span>}
              {isCharm ? (
                <div className="c-frow">
                  <span className="k">Pattern</span>
                  <span className="fv own-float">{charmPattern ?? '—'}</span>
                </div>
              ) : (
                <>
                  {showFloat && (
                    <div className="c-frow">
                      <span className="k">Float</span>
                      <span className={`fv${item.own ? ' own-float' : ''}`}>
                        {item.own ? formatFloat(item.own.float_value) : formatFloat(csfloat?.float_value)}
                      </span>
                    </div>
                  )}
                  {showSeed && (
                    <div className="c-frow">
                      <span className="k">Seed</span>
                      <span className="fv">{item.own ? item.own.paint_seed ?? '—' : csfloat?.paint_seed ?? '—'}</span>
                    </div>
                  )}
                </>
              )}
              {stickerCount > 0 && <span className="vol">{stickerCount} sticker{stickerCount > 1 ? 's' : ''}</span>}
            </div>
          )}
        </div>

        <div className="c-prices">
          <section className="c-sec">
            <h4>Steam</h4>
            <div className="c-row">
              <span className="k" title="Current lowest listed price">
                Floor
              </span>
              <span className="v price">{formatGridPrice(steam)}</span>
            </div>
            {(steam?.median_cents != null || steam?.volume != null) && (
              <div className="c-row sub">
                <span className="k" title="Median of Steam sales in the last 24 h, all floats">
                  Median
                </span>
                <span className="v price">{steam?.median_cents != null ? formatAmount(steam.median_cents) : '—'}</span>
                {steam?.volume != null && <span className="vol">×{steam.volume}</span>}
              </div>
            )}
            {steam?.highest_buy_cents != null && (
              <div className="c-row sub">
                <span className="k" title="Best current buy offer">
                  Buy depth
                </span>
                <span className="v">{formatAmount(steam.highest_buy_cents)}</span>
                {steam?.buy_count != null && <span className="vol">×{steam.buy_count}</span>}
              </div>
            )}
          </section>
          <section className="c-sec">
            <h4>Other markets</h4>
            <div className="c-row">
              <span className="k">CSFloat</span>
              <span className="v price">{formatGridPrice(csfloat)}</span>
            </div>
            <div className="c-row">
              <span className="k">Skinport</span>
              <span className="v price">{formatGridPrice(skinport)}</span>
            </div>
            {best?.runnerUp && (
              <div className="c-row sub c-best">
                <span className="k" title="Most you'd receive after each market's seller fee (Steam pays out wallet money)">
                  Best net
                </span>
                <span className="v">
                  {formatAmount(best.net_cents)} · {VENUE_LABEL[best.venue]}
                </span>
              </div>
            )}
            <SoldLine sold={item.sold} />
          </section>
        </div>
      </div>

      {!isCharm && (ownStickersArr.length > 0 || ownKeychainsArr.length > 0) && (
        <div className="c-subrows">
          <span className="c-subrows-label">Attached</span>
          {ownKeychainsArr.map((k, i) => (
            <div className="c-subrow" key={`ck-${k.stickerId}-${i}`}>
              <div className="sub-head">
                <span className="sub-name">Charm | {k.name ?? `#${k.stickerId}`}</span>
              </div>
              <div className="sub-body">
                <div className="c-id">
                  <div className="c-img">{k.image && <img src={k.image} alt="" loading="lazy" />}</div>
                  <div className="c-float">
                    <div className="c-frow">
                      <span className="k">Pattern</span>
                      <span className="fv own-float">{k.pattern ?? '—'}</span>
                    </div>
                  </div>
                </div>
                <section className="c-sec">
                  <h4>Steam</h4>
                  <div className="c-row">
                    <span className="k" title="Current lowest listed price">
                      Floor
                    </span>
                    <span className="v price">{k.steam_cents != null ? formatAmount(k.steam_cents) : '—'}</span>
                  </div>
                  {(k.steam_median_cents != null || k.steam_volume != null) && (
                    <div className="c-row sub">
                      <span className="k" title="Median of sales in the last 24h">
                        Median
                      </span>
                      <span className="v price">
                        {k.steam_median_cents != null ? formatAmount(k.steam_median_cents) : '—'}
                      </span>
                      {k.steam_volume != null && <span className="vol">×{k.steam_volume}</span>}
                    </div>
                  )}
                  {k.steam_buy_cents != null && (
                    <div className="c-row sub">
                      <span className="k" title="Best current buy offer">
                        Buy depth
                      </span>
                      <span className="v">{formatAmount(k.steam_buy_cents)}</span>
                      {k.steam_buy_count != null && <span className="vol">×{k.steam_buy_count}</span>}
                    </div>
                  )}
                </section>
                <section className="c-sec">
                  <h4>CSFloat</h4>
                  <div className="c-row">
                    <span className="k">Floor</span>
                    <span className="v price">{k.csfloat_cents != null ? formatAmount(k.csfloat_cents) : '—'}</span>
                  </div>
                </section>
              </div>
            </div>
          ))}
          {ownStickersArr.map((s, i) => (
            <div className="c-subrow" key={`cs-${s.stickerId}-${i}`}>
              <div className="sub-head">
                <span className="sub-name">Sticker | {s.name ?? `#${s.stickerId}`}</span>
              </div>
              <div className="sub-body sub-body--narrow">
                <div className="c-id">
                  <div className="c-img">{s.image && <img src={s.image} alt="" loading="lazy" />}</div>
                  <div className="c-float">
                    <div className="c-frow">
                      <span className="k">Slot</span>
                      <span className="fv">{s.slot}</span>
                    </div>
                    {s.wear != null && s.wear > 0 && (
                      <div className="c-frow">
                        <span className="k">Wear</span>
                        <span className="fv">worn</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="c-foot">
        <p
          className="muted c-synced"
          title={item.pricesSyncedAt ? `Prices synced ${new Date(item.pricesSyncedAt).toLocaleString()}` : 'No price snapshots yet'}
        >
          {state === 'awaiting' ? (
            <span className="pending-note" title="Steam is holding this sell until you approve it in the Steam Mobile app">
              Approve in Steam Mobile
              {item.pending && <Clock>{(now) => ` · ${formatClock(now - new Date(item.pending!.created_at).getTime())}`}</Clock>}
            </span>
          ) : state === 'restricted' ? (
            <span title={item.unlocks_at ? `Sellable from ${new Date(item.unlocks_at).toLocaleString()}` : undefined}>
              {when}
            </span>
          ) : (
            when
          )}
        </p>
        <div className="c-foot-right">
          <span className={`badge${stateTone(state)}`}>
            {state === 'csfloat_listed' && item.csfloat
              ? `CSFloat · ${formatUsd(item.csfloat.price_usd_cents)}${eurUsd ? ` (≈ ${formatEuro(Math.round(item.csfloat.price_usd_cents / eurUsd))})` : ''}`
              : ITEM_STATE_LABEL[state]}
          </span>
          <button className="btn btn-primary" onClick={() => onOpen(item)}>
            {state === 'csfloat_sold'
              ? 'Deliver'
              : state === 'listed' || state === 'awaiting' || state.startsWith('csfloat_')
              ? 'Manage listing'
              : state === 'rejected'
                ? 'Try again'
                : state === 'restricted'
                  ? 'Details'
                  : 'Sell'}
          </button>
        </div>
      </div>
    </article>
  )
})
