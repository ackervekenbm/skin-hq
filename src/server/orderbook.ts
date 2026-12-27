// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Decodes the Steam Market order book of one item, as the React market loads
// it: GET /market/orderbook?q=Load&qp=[<appid>,"<market_hash_name>"] with
// x-valve-request-type: queryAction answers { data: { success, data: book } }.
// (The listing page no longer helps: /market/listings/<appid>/<name> redirects
// to the skin's group page, which embeds the book of one default wear only.)

export interface Orderbook {
  amtMaxBuyOrder: number | null
  amtMinSellOrder: number | null
  eCurrency: number | null
  cBuyOrders: number | null
  cSellOrders: number | null
  /** [buyer cents, quantity at that price] per buy level, best first (rgCompactBuyOrders, not cumulative). */
  buyLevels: Array<[number, number]>
}

// rgCompactBuyOrders is a flat [price, qty, price, qty, ...] list. Dump sells
// at these prices, so anything unexpected gives [] (no depth, so no dump):
// every price and quantity a positive integer, prices strictly falling, an
// even length, and the first price equal to the top bid. Called after num().
function levels(v: unknown, top: number | null): Array<[number, number]> {
  if (!Array.isArray(v) || v.length === 0 || v.length % 2 !== 0) return []
  const out: Array<[number, number]> = []
  for (let i = 0; i < v.length; i += 2) {
    const [price, qty] = [v[i], v[i + 1]] as unknown[]
    if (!Number.isSafeInteger(price) || !Number.isSafeInteger(qty) || (price as number) <= 0 || (qty as number) <= 0) return []
    if (out.length && (price as number) >= out[out.length - 1][0]) return []
    out.push([price as number, qty as number])
  }
  return out[0][0] === top ? out : []
}

function num(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return v
}

/** The book from the answer's text; null for an unreadable or unsuccessful answer. */
export function decodeOrderbook(text: string): Orderbook | null {
  let body: { data?: { success?: unknown; data?: unknown } } | null
  try {
    body = JSON.parse(text) as typeof body
  } catch {
    return null
  }
  const outer = body?.data
  if (outer?.success !== true || typeof outer.data !== 'object' || outer.data == null) return null
  const d = outer.data as Record<string, unknown>
  const top = num(d.amtMaxBuyOrder)
  return {
    amtMaxBuyOrder: top,
    amtMinSellOrder: num(d.amtMinSellOrder),
    eCurrency: num(d.eCurrency),
    cBuyOrders: num(d.cBuyOrders),
    cSellOrders: num(d.cSellOrders),
    buyLevels: levels(d.rgCompactBuyOrders, top),
  }
}
