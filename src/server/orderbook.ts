// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

// Decodes the Steam Market orderbook that the React SSR listing page embeds.
//
// The classic listing page (Market_LoadOrderSpread globals) is gone; Steam now
// renders the market as a React SSR app. The listing page embeds the full order
// book inside `window.SSR.renderContext = JSON.parse("...")` as a react-query
// cache entry keyed ["market","orderbook",<appid>,"<hash>"], and no cheap
// endpoint exposes the item_nameid the classic itemordershistogram API needs.

export interface SsrOrderbook {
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

// The renderContext payload is a JSON string literal embedded in a JS string
// literal; each level is escaped once, so the raw slice must be un-escaped
// before JSON.parse. Handle \uXXXX escapes too (some control chars).
function jsUnescape(s: string): string {
  const esc: Record<string, string> = {
    n: '\n', t: '\t', r: '\r', b: '\b', f: '\f',
    '\\': '\\', '"': '"', "'": "'", '/': '/',
  }
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c !== '\\') {
      out += c
      continue
    }
    const n = s[i + 1]
    if (n === 'u') {
      out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16))
      i += 5
    } else if (n in esc) {
      out += esc[n]
      i += 1
    } else {
      out += n ?? ''
      i += 1
    }
  }
  return out
}

function num(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return v
}

export function decodeSsrOrderbook(
  html: string,
  hashName: string,
  appid = 730,
): SsrOrderbook | null {
  const marker = 'SSR.renderContext=JSON.parse("'
  const start = html.indexOf(marker)
  if (start === -1) return null
  const contentStart = start + marker.length
  const end = html.indexOf('")', contentStart)
  if (end === -1) return null
  let rc: { queryData?: string }
  try {
    rc = JSON.parse(jsUnescape(html.slice(contentStart, end))) as { queryData?: string }
  } catch {
    return null
  }
  if (typeof rc.queryData !== 'string') return null
  const cache = JSON.parse(rc.queryData) as {
    queries?: Array<{ queryKey?: unknown[]; state?: { data?: unknown } }>
  }
  for (const q of cache.queries ?? []) {
    const key = q.queryKey ?? []
    if (key[0] === 'market' && key[1] === 'orderbook' && key[2] === appid && key[3] === hashName) {
      const d = q.state?.data
      if (typeof d !== 'object' || d == null) return null
      const top = num((d as Record<string, unknown>).amtMaxBuyOrder)
      return {
        amtMaxBuyOrder: top,
        amtMinSellOrder: num((d as Record<string, unknown>).amtMinSellOrder),
        eCurrency: num((d as Record<string, unknown>).eCurrency),
        cBuyOrders: num((d as Record<string, unknown>).cBuyOrders),
        cSellOrders: num((d as Record<string, unknown>).cSellOrders),
        buyLevels: levels((d as Record<string, unknown>).rgCompactBuyOrders, top),
      }
    }
  }
  return null
}