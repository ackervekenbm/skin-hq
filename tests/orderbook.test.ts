// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { decodeOrderbook } from '../src/server/orderbook'

// The shape of GET /market/orderbook?q=Load (checked against Steam on 2026-12-15).
const answer = (book: unknown, success: unknown = true) => JSON.stringify({ data: { success, data: book } })

describe('decodeOrderbook', () => {
  it('reads the book', () => {
    expect(
      decodeOrderbook(
        answer({
          amtMaxBuyOrder: 65125,
          amtMinSellOrder: 66450,
          eCurrency: 3,
          cBuyOrders: 856,
          cSellOrders: 73,
          rgCompactBuyOrders: [65125, 1],
          rgCompactSellOrders: [66450, 1],
        }),
      ),
    ).toEqual({
      amtMaxBuyOrder: 65125,
      amtMinSellOrder: 66450,
      eCurrency: 3,
      cBuyOrders: 856,
      cSellOrders: 73,
      buyLevels: [[65125, 1]],
    })
  })

  it('keeps a book without buy orders (a null top bid)', () => {
    const book = decodeOrderbook(answer({ amtMaxBuyOrder: null, amtMinSellOrder: 3, eCurrency: 3, cBuyOrders: 0, cSellOrders: 108766, rgCompactBuyOrders: [] }))
    expect(book).toMatchObject({ amtMaxBuyOrder: null, amtMinSellOrder: 3, buyLevels: [] })
  })

  it('reads the buy depth as [price, quantity] levels, best first', () => {
    const book = decodeOrderbook(answer({ amtMaxBuyOrder: 11, rgCompactBuyOrders: [11, 5157, 10, 63353, 9, 338033] }))
    expect(book?.buyLevels).toEqual([[11, 5157], [10, 63353], [9, 338033]])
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
    expect(decodeOrderbook(answer({ amtMaxBuyOrder: 11, rgCompactBuyOrders: rg }))?.buyLevels).toEqual([])
  })

  it.each([
    ['an unsuccessful answer', answer({ amtMaxBuyOrder: 5 }, false)],
    ['no book', answer(null)],
    ['another shape', JSON.stringify({ success: true, amtMaxBuyOrder: 5 })],
    ['JSON null', 'null'],
    ['an HTML page', '<html>'],
  ])('returns null for %s', (_why, body) => {
    expect(decodeOrderbook(body)).toBeNull()
  })
})
