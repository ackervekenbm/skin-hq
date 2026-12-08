// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Dump: sell copies of one item into the highest Steam buy orders. A quote
// reads the order book and says what you would get; the dump reads it again,
// refuses when the bid dropped (or the book thinned out) since the quote, and
// sells every copy at one price through sellAndTrack, paced like a relist.

import { getItem, listMyListings, type ItemRow } from './db'
import { steamNetFromBuyerPrice } from './fees'
import { isSteamId } from './guard'
import { markPendingSell, pendingByAssetId } from './listings'
import { csfloatBlock, RELIST_GAP_MS, sellAndTrack, sleep } from './selling'
import * as steam from './steam'
import { sync } from './sync'
import { DUMP_MAX, type DumpResult } from '../shared/dump'

export { DUMP_MAX }
export type { DumpResult }
// Steam's lowest buyer price is 3 cents (1 + 1 cent fee + 1 cent game fee).
const MIN_BID_CENTS = 3
const MAX_BID_CENTS = 10_000_000

/**
 * The price every one of `n` copies has to be listed at so all of them fill:
 * the level where the cumulative quantity reaches `n`. One price for all
 * copies, because Steam Mobile approves them in no promised order and each
 * fills against whatever bid is on top at that moment. Null when the book is
 * thinner than `n`.
 */
export function fillPrice(levels: Array<[number, number]>, n: number): number | null {
  if (n < 1) return null
  let cum = 0
  for (const [price, qty] of levels) {
    cum += qty
    if (cum >= n) return price
  }
  return null
}

/** True when the fresh fill price dropped more than 2% (floored) below the quoted one; on cheap items any drop. */
export function staleRefusal(expected: number, fresh: number): boolean {
  return fresh < expected - Math.floor(expected * 0.02)
}

/** True when `fill` is more than 20% under the lowest sell listing, or there is no listing to compare with. */
export function belowMarket(fill: number, lowestSell: number | null): boolean {
  return lowestSell == null || fill < Math.floor(lowestSell * 0.8)
}

export interface DumpBody {
  assetids: string[]
  expected_cents: number
  /** The fill price you saw when you ticked "sell under the market anyway"; consent holds for that price or higher only. */
  accept_below_market_cents: number | null
}

const isBid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= MIN_BID_CENTS && v <= MAX_BID_CENTS

/** Validates a quote (`needExpected` false) or dump body; a string is the 400 message. */
export function parseDumpBody(body: unknown, needExpected: boolean): DumpBody | string {
  const b = (body ?? {}) as Record<string, unknown>
  const ids = b.assetids
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > DUMP_MAX || !ids.every(isSteamId)) {
    return `assetids must be 1 to ${DUMP_MAX} numeric asset ids`
  }
  if (new Set(ids).size !== ids.length) return 'assetids must not repeat'
  const e = b.expected_cents
  if (needExpected && !isBid(e)) return 'expected_cents must be the quoted price in whole cents (quote first)'
  const accept = b.accept_below_market_cents
  if (accept != null && !isBid(accept)) return 'accept_below_market_cents must be the quoted price in whole cents'
  return { assetids: ids, expected_cents: needExpected ? (e as number) : 0, accept_below_market_cents: accept ?? null }
}

export interface Refusal {
  status: 400 | 409
  error: string
}

interface Plan {
  name: string
  eligible: ItemRow[]
  skipped: Array<{ assetid: string; message: string }>
}

let busy = false

/** True while a dump sells; /api/sell and /api/relist wait for it. */
export const dumpRunning = (): boolean => busy

/** Why no quote or dump can run right now, or null. */
function refusal(): Refusal | null {
  if (busy) return { status: 409, error: 'a dump is already running' }
  if (sync.status().running) return { status: 409, error: 'a sync is running and reads the same market pages; try again when it finishes' }
  return null
}

// Checked on the server, never trusted from the client: what can be dumped now.
function plan(assetids: string[]): Plan | Refusal {
  const listed = new Set(listMyListings().map((l) => l.assetid))
  const pending = pendingByAssetId()
  const items = assetids.map((id) => ({ id, item: getItem(id) }))
  const names = new Set(items.flatMap((i) => (i.item ? [i.item.market_hash_name] : [])))
  if (names.size !== 1) return { status: 400, error: names.size ? 'a dump takes copies of one item only' : 'none of these items is in your inventory' }
  const [name] = names
  // Earlier, unapproved sells of this item still count as bids in the book, so a
  // second dump would compete with them for the same buy orders.
  if ([...pending.values()].some((p) => p.state === 'awaiting' && p.market_hash_name === name)) {
    return { status: 409, error: 'approve or decline the earlier sells of this item in Steam Mobile first' }
  }
  const out: Plan = { name, eligible: [], skipped: [] }
  for (const { id, item } of items) {
    // A CSFloat copy is skipped here, so it neither deepens the fill nor counts as a Steam refusal.
    const why = !item ? 'not in your inventory' : !item.marketable ? 'not marketable' : listed.has(id) ? 'already listed' : csfloatBlock(id)
    if (why) out.skipped.push({ assetid: id, message: why })
    else out.eligible.push(item!)
  }
  return out
}

export interface Book {
  fill_cents: number | null
  net_cents: number
  top_bid_cents: number | null
  lowest_sell_cents: number | null
  below_market: boolean
  /** Why this book cannot take the dump: 'thin' (not enough buy orders) or 'too_cheap' (fill under 3 cents). */
  problem: 'thin' | 'too_cheap' | null
}

async function readBook(name: string, n: number): Promise<Book> {
  const spread = await steam.marketOrderSpread(name)
  const fill = fillPrice(spread.buy_levels, n)
  return {
    fill_cents: fill,
    net_cents: fill == null ? 0 : steamNetFromBuyerPrice(fill),
    top_bid_cents: spread.buy_levels[0]?.[0] ?? spread.highest_buy_cents,
    lowest_sell_cents: spread.lowest_sell_cents,
    below_market: fill != null && belowMarket(fill, spread.lowest_sell_cents),
    problem: fill == null ? 'thin' : fill < MIN_BID_CENTS ? 'too_cheap' : null,
  }
}

const EMPTY_BOOK: Book = { fill_cents: null, net_cents: 0, top_bid_cents: null, lowest_sell_cents: null, below_market: false, problem: null }

export type Quote = Book & { market_hash_name: string; count: number; skipped: Plan['skipped'] }

export async function quote(assetids: string[]): Promise<Quote | Refusal> {
  const r = refusal() ?? plan(assetids)
  if ('status' in r) return r
  const book = r.eligible.length ? await readBook(r.name, r.eligible.length) : EMPTY_BOOK
  return { market_hash_name: r.name, count: r.eligible.length, skipped: r.skipped, ...book }
}

/**
 * Sells every dumpable copy at the fresh fill price, one at a time with the
 * relist gap before each sell. Stops (the rest `aborted`) when there is no
 * session or after two refusals in a row; nothing already posted is undone.
 */
export async function dump(body: DumpBody): Promise<{ market_hash_name: string; results: DumpResult[] } | Refusal> {
  const r = refusal() ?? plan(body.assetids)
  if ('status' in r) return r
  busy = true
  try {
    const results: DumpResult[] = r.skipped.map((s) => ({ ...s, status: 'skipped' as const }))
    if (!r.eligible.length) return { market_hash_name: r.name, results }
    let book: Book
    try {
      book = await readBook(r.name, r.eligible.length)
    } catch (err) {
      const message = `could not read the buy orders: ${(err as Error).message}`
      return { market_hash_name: r.name, results: [...results, ...r.eligible.map((i) => ({ assetid: i.assetid, status: 'failed' as const, message }))] }
    }
    const fill = book.fill_cents
    const reason: Extract<DumpResult, { status: 'stale' }>['reason'] | null =
      book.problem ??
      (staleRefusal(body.expected_cents, fill!) ? 'dropped' : book.below_market && !(body.accept_below_market_cents != null && fill! >= body.accept_below_market_cents) ? 'below_market' : null)
    if (reason) {
      const stale = { status: 'stale' as const, reason, expected_cents: body.expected_cents, fresh_bid_cents: fill, fresh_net_cents: book.net_cents }
      return { market_hash_name: r.name, results: [...results, ...r.eligible.map((i) => ({ assetid: i.assetid, ...stale }))] }
    }
    let strikes = 0
    let stop: string | null = null
    for (const item of r.eligible) {
      if (stop) {
        results.push({ assetid: item.assetid, status: 'aborted', message: stop })
        continue
      }
      await sleep(RELIST_GAP_MS)
      try {
        const sold = await sellAndTrack(item.assetid, item.contextid, book.net_cents)
        if (sold.success) {
          strikes = 0
          results.push({ assetid: item.assetid, status: 'listed', bid_cents: fill!, net_cents: book.net_cents, needs_mobile_confirmation: sold.needs_mobile_confirmation })
          continue
        }
        results.push({ assetid: item.assetid, status: 'failed', message: sold.message ?? 'Steam refused the listing' })
        if (++strikes >= 2) stop = 'stopped after Steam refused two sells in a row'
      } catch (err) {
        const message = (err as Error).message
        if (/not logged in/i.test(message)) {
          // Refused before or at Steam's door: nothing was sold, and nothing more will be.
          results.push({ assetid: item.assetid, status: 'failed', message })
          stop = `stopped: ${message}`
          continue
        }
        // A timeout or a garbled answer: Steam may have taken the sell. Watch it
        // like an accepted one, so it cannot be dumped again until it resolves.
        markPendingSell({ assetid: item.assetid, market_hash_name: item.market_hash_name, price_cents: book.net_cents })
        results.push({ assetid: item.assetid, status: 'unknown', message: `${message}: check Steam Mobile before dumping again` })
        if (++strikes >= 2) stop = 'stopped after two sells in a row went wrong'
      }
    }
    return { market_hash_name: r.name, results }
  } finally {
    busy = false
  }
}
