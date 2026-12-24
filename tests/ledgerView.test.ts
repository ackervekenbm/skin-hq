// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { describe, expect, it } from 'vitest'
import { estimateEur, euroOrDash, hasNoFloat, ledgerBody, profitOf, switchCurrency, typedCents, viewRows, type LedgerFields, type ViewRow } from '../src/client/ledgerView'

const row = (id: number, over: Partial<ViewRow>): ViewRow =>
  ({
    id,
    kind: 'item',
    name: `Weapon | Item ${id}`,
    status: 'owned',
    float_value: null,
    bought_cents: null,
    bought_at: null,
    source: null,
    sold_cents: null,
    sold_at: null,
    sold_on: null,
    sold_state: null,
    notes: null,
    ...over,
  }) as ViewRow

const rows = [
  row(1, { bought_at: '2026-01-01', bought_cents: 100, float_value: 0.2 }),
  row(2, { bought_at: '2026-01-05', sold_at: '2026-03-01', sold_cents: 300, bought_cents: 100, status: 'sold', sold_on: 'Market' }),
  row(3, { kind: 'consumable', status: 'consumable' }),
  row(4, { bought_at: '2026-02-01', status: 'check', float_value: 0, notes: 'storage box' }),
]
const ids = (list: ViewRow[]) => list.map((r) => r.id)

describe('viewRows', () => {
  it('puts the newest first and undated rows last, either way', () => {
    expect(ids(viewRows(rows, 'all', '', { key: 'date', desc: true }))).toEqual([2, 4, 1, 3])
    expect(ids(viewRows(rows, 'all', '', { key: 'date', desc: false }))).toEqual([1, 4, 2, 3])
    expect(ids(viewRows(rows, 'all', '', { key: 'item', desc: false }))).toEqual([1, 2, 3, 4])
  })

  it.each([
    ['float', [1, 4]],
    ['bought', [2, 1]],
    ['sold', [2]],
    ['profit', [2]],
    ['where', [2]],
  ] as const)('sorts on %s, rows without it last', (key, first) => {
    expect(ids(viewRows(rows, 'all', '', { key, desc: true })).slice(0, first.length).sort()).toEqual([...first].sort())
  })

  it('filters and searches', () => {
    const show = (f: Parameters<typeof viewRows>[1], q = '') => ids(viewRows(rows, f, q, { key: 'item', desc: false }))
    expect(show('owned')).toEqual([1])
    expect(show('sold')).toEqual([2])
    expect(show('consumables')).toEqual([3])
    expect(show('used')).toEqual([])
    expect(show('check')).toEqual([4])
    expect(show('float')).toEqual([2, 4])
    expect(show('all', 'STORAGE item')).toEqual([4])
    expect(show('all', 'market')).toEqual([2])
  })
})

describe('amounts', () => {
  it('shows an unknown amount as a dash and no profit for an unsure sale', () => {
    expect(euroOrDash(null)).toBe('–')
    expect(euroOrDash(0)).toBe('€0.00')
    expect(profitOf(rows[1])).toBe(200)
    expect(profitOf(rows[0])).toBeNull()
    expect(profitOf({ ...rows[1], sold_state: 'probable' })).toBeNull()
  })

  it('reads typed amounts and estimates dollars', () => {
    expect(typedCents('$ 12.50')).toBe(1250)
    expect(typedCents('0')).toBe(0)
    expect(typedCents('1,234')).toBeNull()
    const deposits = [{ id: 1, deposited_at: '2026-03-01', eur_cents: 900, usd_cents: 1000 }]
    expect(estimateEur(1000, '2026-03-02', deposits, 1.25)).toEqual({ cents: 900, from: 'deposit' })
    expect(estimateEur(1000, '2026-02-02', deposits, 1.25)).toEqual({ cents: 800, from: 'today' })
  })
})

describe('the form', () => {
  const fields: LedgerFields = {
    name: 'Invented Knife', kind: 'item', qty: '1', float: '', currency: 'eur', usd: '', eur: '', boughtAt: '',
    source: '', sold: '', soldAt: '', soldOn: '', used: false, notes: '',
  }

  it('refuses to save a dollar row switched to euro without an amount', () => {
    const dollarRow = row(1, { bought_usd_cents: 1000 })
    expect(ledgerBody(fields, dollarRow)).toEqual({ error: 'Type the euro amount, or switch back to dollar.' })
    expect(ledgerBody({ ...fields, eur: '9' }, dollarRow)).toMatchObject({ body: { bought_cents: 900, bought_usd_cents: null } })
    expect(ledgerBody(fields, null)).toMatchObject({ body: { bought_cents: null } })
  })

  it('moves a typed euro amount along to an empty dollar field', () => {
    expect(switchCurrency({ ...fields, eur: '12,50' }, 'usd')).toMatchObject({ currency: 'usd', usd: '12,50', eur: '' })
    expect(switchCurrency({ ...fields, usd: '9', eur: '8' }, 'usd')).toMatchObject({ usd: '9', eur: '8' })
    expect(switchCurrency({ ...fields, currency: 'usd', usd: '9' }, 'eur')).toMatchObject({ currency: 'eur', usd: '9', eur: '' })
  })
})

describe('float missing', () => {
  it.each([
    ['AK-47 | Invented (Field-Tested)', true],
    ['★ Invented Knife | Pattern', true],
    ['Invented Case', false],
    ['Sticker | Invented (Holo)', false],
    ['Charm | Invented', false],
    ['StatTrak™ Music Kit | Invented', false],
    ['Sealed Graffiti | Invented', false],
    ['Patch | Invented', false],
  ])('%s', (name, expected) => {
    expect(hasNoFloat(row(1, { name }))).toBe(expected)
  })
})
