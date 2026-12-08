// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { describe, expect, it } from 'vitest'
import { decodeSsrOrderbook } from '../src/server/orderbook'

const HASH = '★ Skeleton Knife | Doppler (Factory New)'

// Rebuild the page shape Steam serves: the react-query cache is a JSON string
// held inside `renderContext`, a JSON object embedded verbatim in a JS string
// literal (`window.SSR.renderContext = JSON.parse("...")`).
function pageFor(hash: string, data: unknown, appid = 730): string {
  const cache = {
    queries: [
      {
        queryKey: ['market', 'orderbook', appid, hash],
        state: { status: 'success', data },
      },
    ],
  }
  const rc = { localizationSettings: { languages: [] }, queryData: JSON.stringify(cache) }
  const embedded = JSON.stringify(rc).replaceAll('"', '\\"')
  return [
    '<!doctype html><html><head>',
    '<script>window.__something = 1;</script>',
    `<script>window.SSR=${JSON.stringify({ loaderData: [] })};window.SSR.renderContext=JSON.parse("${embedded}");</script>`,
    '</head><body></body></html>',
  ].join('')
}

describe('decodeSsrOrderbook', () => {
  it('extracts the order book for the matching hash', () => {
    const html = pageFor(HASH, {
      amtMaxBuyOrder: 65125,
      amtMinSellOrder: 66450,
      eCurrency: 3,
      cBuyOrders: 856,
      cSellOrders: 73,
      rgCompactBuyOrders: [65125, 1],
      rgCompactSellOrders: [66450, 1],
    })
    expect(decodeSsrOrderbook(html, HASH)).toEqual({
      amtMaxBuyOrder: 65125,
      amtMinSellOrder: 66450,
      eCurrency: 3,
      cBuyOrders: 856,
      cSellOrders: 73,
      buyLevels: [[65125, 1]],
    })
  })

  it('reads the buy depth as [price, quantity] levels, best first', () => {
    const book = (rg: unknown, top = 11) => decodeSsrOrderbook(pageFor(HASH, { amtMaxBuyOrder: top, rgCompactBuyOrders: rg }), HASH)?.buyLevels
    expect(book([11, 5157, 10, 63353, 9, 338033])).toEqual([[11, 5157], [10, 63353], [9, 338033]])
  })

  it.each([
    ['an odd tail', [11, 5, 10]],
    ['a non-number', [11, 'x', 10, 2]],
    ['rising prices', [10, 5, 11, 2]],
    ['a repeated price', [11, 5, 11, 2]],
    ['a zero quantity', [11, 0, 10, 2]],
    ['a negative price', [11, 5, -1, 2]],
    ['a fractional price', [11, 5, 10.5, 2]],
    ['a fractional quantity', [11, 1.5]],
    ['a top that is not the top bid', [12, 5, 10, 2]],
    ['an empty list', []],
    ['no list', undefined],
    ['a string', '11,5'],
  ])('trusts no depth with %s', (_why, rg) => {
    expect(decodeSsrOrderbook(pageFor(HASH, { amtMaxBuyOrder: 11, rgCompactBuyOrders: rg }), HASH)?.buyLevels).toEqual([])
  })

  it('matches non-ASCII hash names (★, ™, pipe, parens)', () => {
    const hash = '★ StatTrak™ AWP | Atheris (Field-Tested)'
    const html = pageFor(hash, { amtMaxBuyOrder: 100, amtMinSellOrder: 200, eCurrency: 3, cBuyOrders: 1, cSellOrders: 2 })
    expect(decodeSsrOrderbook(html, hash)?.amtMinSellOrder).toBe(200)
  })

  it('returns null when another appid is requested', () => {
    const html = pageFor(HASH, { amtMaxBuyOrder: 5, amtMinSellOrder: 6, eCurrency: 3, cBuyOrders: 0, cSellOrders: 0 })
    expect(decodeSsrOrderbook(html, HASH, 440)).toBeNull()
  })

  it('returns null when the hash has no orderbook entry', () => {
    const html = pageFor('Some Other Hash', { amtMaxBuyOrder: 5, amtMinSellOrder: 6, eCurrency: 3, cBuyOrders: 0, cSellOrders: 0 })
    expect(decodeSsrOrderbook(html, HASH)).toBeNull()
  })

  it('returns null when the page has no renderContext block', () => {
    expect(decodeSsrOrderbook('<html><body>no data</body></html>', HASH)).toBeNull()
  })

  it('returns null on corrupted embedded JSON', () => {
    const html = '<script>window.SSR.renderContext=JSON.parse("{\\"broken' + '</script>'
    expect(decodeSsrOrderbook(html, HASH)).toBeNull()
  })
})