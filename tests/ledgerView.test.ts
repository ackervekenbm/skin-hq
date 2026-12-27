// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { gotOf, isNotBought, estimateEur, euroOrDash, formatDay, groupChoices, hasNoFloat, importCounts, ledgerBody, parseDay, profitOf, refreshedMessage, switchCurrency, typedCents, typedDay, viewRows, type LedgerFields, type ViewRow } from '../src/client/ledgerView'
import type { ImportPreviewData, PendingRow } from '../src/shared/ledger'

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
    expect(ledgerBody(fields, dollarRow)).toEqual({ error: 'Type the euro amount, or switch back to dollar.', field: 'eur' })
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

describe('dates, day first', () => {
  const today = '2026-12-24'
  it.each(['27/11/2026', '27-11-2026', '27.11.2026', '27 11 2026', '27112026', '2026-11-27', ' 27/11/26 '])('reads %s', (text) => {
    expect(parseDay(text, today)).toEqual({ iso: '2026-11-27' })
  })

  it('reads short days and months, and knows leap years', () => {
    expect(parseDay('1/3/26', today)).toEqual({ iso: '2026-03-01' })
    expect(parseDay('29/02/2024', today)).toEqual({ iso: '2024-02-29' })
    expect(parseDay('29/02/2026', today)).toEqual({ error: 'That date does not exist.' })
    expect(parseDay('24/12/2026', today)).toEqual({ iso: today })
  })

  it.each([
    ['11/27/2026', 'There is no month 27. The day goes first: 27/11/2026.'],
    ['31/02/2026', 'That date does not exist.'],
    ['13/13/2026', 'That date does not exist.'],
    ['25/12/2026', 'That day has not come yet.'],
    ['27/11', 'Type a date as day/month/year, like 27/11/2026.'],
    ['yesterday', 'Type a date as day/month/year, like 27/11/2026.'],
  ])('refuses %s', (text, error) => {
    expect(parseDay(text, today)).toEqual({ error })
  })

  it('shows them the same way in any locale', () => {
    expect(parseDay(typedDay('2026-03-01'), today)).toEqual({ iso: '2026-03-01' })
    expect(formatDay('2026-11-27')).toBe('27 Nov 2026')
  })
})

describe('import groups and counts', () => {
  const copy = (assetid: string, paid_cents?: number) => ({ assetid, name: 'Invented Knife', float_value: null, paid_cents })
  const choice = (line: number, options: ReturnType<typeof copy>[]): PendingRow => ({ line, name: 'Invented Knife', copies: 1, options })
  const choices = [choice(2, [copy('1'), copy('2', 100)]), choice(3, [copy('3')]), choice(4, [copy('1'), copy('2', 100)])]

  it('puts lines with the same name and copies together, in file order', () => {
    expect(groupChoices(choices).map((g) => g.map((c) => c.line))).toEqual([[2, 4], [3]])
  })

  it('counts what an import would add and update', () => {
    const preview = { summary: { new: 2, update: 1, override: 0 }, choices } as unknown as ImportPreviewData
    expect(importCounts(preview, {})).toEqual({ added: 2, updated: 1, skipped: 0, toWrite: 3 })
    // A copy that already has a price is updated, a row of the list too; skip writes nothing.
    expect(importCounts(preview, { 2: 'a:2', 3: 'skip', 4: 'r:9' })).toEqual({ added: 2, updated: 3, skipped: 1, toWrite: 5 })
    expect(importCounts(preview, { 2: 'a:1', 3: 'used' })).toEqual({ added: 4, updated: 1, skipped: 0, toWrite: 5 })
  })
})

describe('a refused import', () => {
  it('names the lines whose choice is gone', () => {
    const base = 'Changed. The preview was refreshed: check it and import again.'
    expect(refreshedMessage('Changed.', [])).toBe(base)
    expect(refreshedMessage('Changed.', [7])).toBe(`${base} Your choice for line 7 no longer applies.`)
    expect(refreshedMessage('Changed.', [7, 8, 9])).toBe(`${base} Your choice for lines 7, 8 and 9 no longer applies.`)
  })
})

describe('items you did not buy', () => {
  const typed = { name: 'Invented Knife', kind: 'item' as const, qty: '1', float: '', currency: 'usd' as const, usd: '12.50', eur: '', boughtAt: '2026-05-01', source: 'Skinport', sold: '', soldAt: '', soldOn: '', used: false, notes: '' }

  it('opens a price of 0 as not bought, and an empty or dollar price as bought', () => {
    expect(gotOf(0, null, 'Case')).toEqual({ notBought: true, got: 'Case', other: '' })
    expect(gotOf(0, null, 'A gift')).toEqual({ notBought: true, got: 'Other', other: 'A gift' })
    expect(gotOf(null, null, null).notBought).toBe(false)
    expect(gotOf(0, 500, null).notBought).toBe(false)
    // A bought row keeps its source when you switch to "Didn't buy it".
    expect(gotOf(1000, null, 'A gift')).toEqual({ notBought: false, got: 'Other', other: 'A gift' })
    expect(isNotBought({ kind: 'item', bought_cents: 0, bought_usd_cents: 500 } as never)).toBe(false)
  })

  it('sends 0 euros, no dollars and the choice as source, and leaves what was typed', () => {
    const free = { ...typed, notBought: true, got: 'Armory Pass', other: '' }
    const result = ledgerBody(free, null)
    expect(result).toMatchObject({ body: { bought_cents: 0, bought_usd_cents: null, source: 'Armory Pass' } })
    expect(free).toMatchObject({ usd: '12.50', source: 'Skinport' })
    expect(ledgerBody({ ...free, got: 'Other', other: 'A gift' }, null)).toMatchObject({ body: { source: 'A gift' } })
    // Switched back, or a consumable: the typed price again.
    expect(ledgerBody({ ...free, notBought: false }, null)).toMatchObject({ body: { bought_usd_cents: 1250, source: 'Skinport' } })
    expect(ledgerBody({ ...free, kind: 'consumable' }, null)).toMatchObject({ body: { bought_usd_cents: 1250 } })
  })

  it('does not check the float of a consumable, which has none', () => {
    expect(ledgerBody({ ...typed, kind: 'consumable', float: '2' }, null)).toHaveProperty('body.float_value', null)
  })

  it('names the field an amount error is about', () => {
    expect(ledgerBody({ ...typed, usd: 'x' }, null)).toMatchObject({ field: 'usd' })
    expect(ledgerBody({ ...typed, sold: 'x' }, null)).toMatchObject({ field: 'sold' })
    expect(ledgerBody({ ...typed, float: '2' }, null)).toMatchObject({ field: 'float' })
  })
})
