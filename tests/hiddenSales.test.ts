// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { hideSale, parseHidden, shownSales } from '../src/client/hiddenSales'

describe('hidden CSFloat sales', () => {
  const a = { assetid: '1', sold_at: '2026-12-01T10:00:00Z', conflict: null }
  const b = { assetid: '2', sold_at: '2026-12-02T10:00:00Z', conflict: null }

  it('hides only that sale: a conflict and a later sale of the same item still show', () => {
    const hidden = hideSale([a, b], [], a)
    expect(shownSales([a, b], hidden)).toEqual([b])
    const conflict = { ...a, conflict: 'left your inventory' }
    const again = { ...a, sold_at: '2026-12-20T10:00:00Z' }
    expect(shownSales([conflict, again], hidden)).toEqual([conflict, again])
  })

  it('forgets a hidden sale that is no longer open', () => {
    expect(hideSale([b], hideSale([a, b], [], a), b)).toEqual(hideSale([b], [], b))
  })

  it('shows everything when the stored value is broken', () => {
    for (const stored of [null, '', '{', '{"a":1}', '[1,null]']) expect(parseHidden(stored)).toEqual([])
  })
})
