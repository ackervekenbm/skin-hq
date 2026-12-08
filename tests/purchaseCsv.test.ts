// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// All rights reserved.

import { describe, expect, it } from 'vitest'
import type { ItemRow, PurchaseRow } from '../src/server/db'
import {
  hasFloat,
  isIsoDate,
  itemKey,
  parseCsv,
  parseDate,
  parseFloatCell,
  parsePaid,
  planImport,
  readPurchaseRows,
  type CsvPurchase,
} from '../src/server/purchaseCsv'

const NOW = new Date('2026-12-08T12:00:00Z')
const cells = (text: string) => parseCsv(text).map((r) => r.cells)

describe('parseCsv', () => {
  it('reads a Google Sheets export: commas, quoted decimal commas, CRLF', () => {
    expect(cells('name,price\r\n"AK-47 | Redline (Field-Tested)","12,50"\r\n')).toEqual([
      ['name', 'price'],
      ['AK-47 | Redline (Field-Tested)', '12,50'],
    ])
  })

  it('strips a BOM and picks ; or tab from the header line', () => {
    expect(cells('﻿name;price\nA;12,50')).toEqual([['name', 'price'], ['A', '12,50']])
    expect(cells('name\tprice\nA, B\t3')).toEqual([['name', 'price'], ['A, B', '3']])
  })

  it('falls back to a comma on a tie and ignores delimiters inside quotes', () => {
    expect(cells('"a;b",c;d\n1,2;3')).toEqual([['a;b', 'c;d'], ['1', '2;3']])
  })

  it('skips an Excel sep= line', () => {
    expect(parseCsv('sep=;\nname;price\nA;1')).toEqual([
      { line: 2, cells: ['name', 'price'] },
      { line: 3, cells: ['A', '1'] },
    ])
  })

  it('handles "" escapes, newlines in quotes and trailing blank lines, and counts source lines', () => {
    expect(parseCsv('n,notes\nA,"say ""hi""\nthere"\n\nB,x\n\n\n')).toEqual([
      { line: 1, cells: ['n', 'notes'] },
      { line: 2, cells: ['A', 'say "hi"\nthere'] },
      { line: 5, cells: ['B', 'x'] },
    ])
  })

  it('returns nothing for an empty file', () => {
    expect(parseCsv('')).toEqual([])
    expect(parseCsv('﻿\r\n')).toEqual([])
  })
})

describe('parsePaid', () => {
  it.each([
    ['12,50', 1250], ['12.50', 1250], ['€12,50', 1250], ['€ 12,50', 1250], ['12,50 €', 1250], ['12,50 EUR', 1250],
    ['EUR 3', 300], ['1.234,56', 123456], ['1,234.56', 123456], ['1 234,56', 123456], ['0,5', 50], ['12', 1200],
    ['0', 0], ['0,00', 0], ['€0', 0], ['12.5', 1250], ['12.345,67', 1234567],
  ])('%s → %i cents', (raw, cents) => {
    expect(parsePaid(raw)).toBe(cents)
  })

  it.each([
    ['$12', /EUR only/], ['12 USD', /EUR only/], ['-3', /negative/], ['abc', /not an amount/], ['', /no price/],
    ['100000,01', /over/], ['1,234', /ambiguous/], ['12.345', /ambiguous/], ['1.234', /ambiguous/],
    ['1.234.567', /not an amount/], ['1,234,567', /not an amount/], ['12.34.56', /not an amount/], ['1,23,45', /not an amount/],
    ['1.2.3', /not an amount/], ['1..2', /not an amount/], ['1.23,4', /not an amount/], ['12,3456', /not an amount/],
    ['1.234.56', /not an amount/], ['1.234.567,89', /over/],
  ])('%s is invalid', (raw, reason) => {
    expect(parsePaid(raw)).toMatch(reason)
  })
})

describe('dates', () => {
  it('reads ISO and day-first dates', () => {
    expect(parseDate('2026-03-04', NOW)).toBe('2026-03-04')
    expect(parseDate('3/4/2026', NOW)).toBe('2026-04-03')
    expect(parseDate('03-04-2026', NOW)).toBe('2026-04-03')
    expect(parseDate('3.4.2026', NOW)).toBe('2026-04-03')
  })

  it('rejects impossible, future, serial and unknown dates', () => {
    expect(parseDate('31/2/2026', NOW)).toEqual({ error: expect.stringMatching(/not a date/) })
    expect(parseDate('2026-12-10', NOW)).toEqual({ error: expect.stringMatching(/future/) })
    expect(parseDate('45383', NOW)).toEqual({ error: expect.stringMatching(/number/) })
    expect(parseDate('March 4', NOW)).toEqual({ error: expect.stringMatching(/not a date/) })
  })

  it('allows tomorrow in UTC, for users ahead of the server', () => {
    expect(parseDate('2026-12-09', NOW)).toBe('2026-12-09')
  })

  it('isIsoDate checks the calendar', () => {
    expect(isIsoDate('2028-02-29')).toBe(true)
    expect(isIsoDate('2026-02-29')).toBe(false)
    expect(isIsoDate('2026-2-1')).toBe(false)
  })
})

describe('floats', () => {
  it('reads a decimal comma or point and keeps the typed precision', () => {
    expect(parseFloatCell('0,1534')).toEqual({ value: 0.1534, decimals: 4 })
    expect(parseFloatCell('0.07')).toEqual({ value: 0.07, decimals: 2 })
    expect(parseFloatCell('1.2')).toMatch(/between 0 and 1/)
    expect(parseFloatCell('x')).toMatch(/not a number/)
  })

  it('treats 0 as no float', () => {
    expect([hasFloat(0), hasFloat(null), hasFloat(undefined), hasFloat(0.01)]).toEqual([false, false, false, true])
  })
})

describe('itemKey', () => {
  it('folds case, spacing, ★, StatTrak and the wear', () => {
    const key = itemKey('★ StatTrak™ Karambit | Doppler (Factory New)')
    expect(key).toBe('stattrak karambit | doppler (fn)')
    expect(itemKey('ST karambit|doppler', 'FN')).toBe(key)
    expect(itemKey('StatTrak Karambit  |  Doppler (factory new)')).toBe(key)
    expect(itemKey('AK-47 | Redline', 'Field-Tested')).toBe(itemKey('AK-47 | Redline (Field-Tested)'))
  })

  it('keeps StatTrak and Souvenir apart from the plain item', () => {
    expect(itemKey('AK-47 | Redline (FT)')).not.toBe(itemKey('StatTrak™ AK-47 | Redline (Field-Tested)'))
    expect(itemKey('Souvenir AWP | Safari Mesh (BS)')).toBe('souvenir awp | safari mesh (bs)')
  })

  it('leaves a non-wear bracket alone', () => {
    expect(itemKey('Sticker | Team (Holo)')).toBe('sticker | team (holo)')
  })
})

describe('readPurchaseRows', () => {
  const read = (text: string) => readPurchaseRows(text, NOW)

  it('maps header aliases in any case and ignores unknown columns', () => {
    const r = read('Naam;Aankoopprijs;Datum;Bron;Opmerking;Whatever\nAK-47 | Redline (FT);12,50;3/4/2026;Skinport;gift;x')
    expect(r).toMatchObject({
      rows: [{ line: 2, name: 'AK-47 | Redline (FT)', key: 'ak-47 | redline (ft)', paid_cents: 1250, paid_at: '2026-04-03', source: 'Skinport', notes: 'gift', qty: 1 }],
      invalid: [],
    })
    expect('columns' in r && [...r.columns]).toEqual(['name', 'price', 'date', 'source', 'notes'])
  })

  it('fails the whole file without a price or a name/assetid column', () => {
    expect(read('name,date\nA,2026-01-01')).toEqual({ error: expect.stringMatching(/price/) })
    expect(read('price,date\n1,2026-01-01')).toEqual({ error: expect.stringMatching(/name/) })
    expect(read('')).toEqual({ error: expect.stringMatching(/empty/) })
  })

  it('reads a header-only file as no rows', () => {
    expect(read('name,price\n')).toMatchObject({ rows: [], invalid: [] })
  })

  it('takes short and long rows, and empty cells as "no value"', () => {
    const r = read('name,price,date,source\nA,1\nB,2,,, ,')
    expect(r).toMatchObject({ rows: [{ name: 'A', paid_cents: 100 }, { name: 'B', paid_cents: 200 }] })
    if ('rows' in r) expect(r.rows[0].paid_at).toBeUndefined()
  })

  it('refuses a row with more filled cells than the header: an unquoted decimal comma', () => {
    const r = read('name,price\nAK,12,50')
    expect(r).toMatchObject({ rows: [], invalid: [{ line: 2, reason: expect.stringMatching(/more cells than the header/) }] })
    expect(read('name,price,qty\nCase,0,80,3')).toMatchObject({ rows: [], invalid: [{ reason: expect.stringMatching(/more cells/) }] })
  })

  it('needs a quantity in plain digits', () => {
    for (const qty of ['1e2', '2.0', ' +3', '0x2']) {
      expect(read(`name,price,qty\nCase,1,"${qty}"`)).toMatchObject({ invalid: [{ reason: expect.stringMatching(/quantity/) }] })
    }
  })

  it('refuses a wear column that contradicts the name', () => {
    expect(read('name,wear,price\nAK-47 | Redline (Field-Tested),MW,1')).toMatchObject({ invalid: [{ reason: expect.stringMatching(/wear/) }] })
    expect(read('name,wear,price\nAK-47 | Redline (Field-Tested),FT,1')).toMatchObject({ invalid: [], rows: [{ key: 'ak-47 | redline (ft)' }] })
  })

  it('lists invalid rows with their line and reason', () => {
    const r = read('name,assetid,price,float,qty,date\n,12a,1\nA,,$5\nB,,1,2\nC,,1,,0\n,,1\nD,,1,,,31/2/2026\nE,123,1,,2')
    expect('invalid' in r && r.invalid).toEqual([
      { line: 2, name: '12a', reason: expect.stringMatching(/asset id/) },
      { line: 3, name: 'A', reason: 'EUR only' },
      { line: 4, name: 'B', reason: expect.stringMatching(/between 0 and 1/) },
      { line: 5, name: 'C', reason: expect.stringMatching(/quantity/) },
      { line: 6, name: '', reason: 'no name or asset id' },
      { line: 7, name: 'D', reason: expect.stringMatching(/not a date/) },
      { line: 8, name: 'E', reason: expect.stringMatching(/quantity above 1/) },
    ])
  })

  it('rejects overlong source or notes', () => {
    const r = read(`name,price,source,notes\nA,1,${'s'.repeat(101)}\nB,1,,${'n'.repeat(501)}`)
    expect('invalid' in r && r.invalid.map((e) => e.reason)).toEqual([expect.stringMatching(/source/), expect.stringMatching(/notes/)])
  })

  it('refuses a month-first file', () => {
    expect(read('name,price,date\nA,1,1/2/2026\nB,1,4/13/2026')).toEqual({ error: expect.stringMatching(/month first/) })
  })

  it('caps the rows, quantities included', () => {
    expect(read(`name,price,qty\nA,1,1000\n`.repeat(1) + 'A,1,1000\n'.repeat(5))).toEqual({ error: expect.stringMatching(/5000/) })
  })

  it('treats a float of 0 as no float', () => {
    expect(read('name,price,float\nCharm | X,1,0')).toMatchObject({ rows: [{ float: null }] })
  })
})

const item = (assetid: string, market_hash_name: string, own_float: number | null = null): ItemRow => ({
  assetid,
  appid: 730,
  contextid: '2',
  market_hash_name,
  name: market_hash_name,
  type: null,
  icon_url: null,
  tradable: 1,
  marketable: 1,
  raw: '{}',
  own_float,
  own_seed: null,
  own_stickers: null,
  updated_at: 'T',
})

const purchase = (assetid: string, over: Partial<PurchaseRow> = {}): PurchaseRow => ({
  assetid,
  market_hash_name: 'x',
  float_value: null,
  paid_cents: 1000,
  paid_at: null,
  source: null,
  notes: null,
  origin: 'import',
  updated_at: 'T',
  ...over,
})

function plan(csv: string, items: ItemRow[], purchases: PurchaseRow[] = []) {
  const read = readPurchaseRows(csv, NOW)
  if ('error' in read) throw new Error(read.error)
  return planImport(read, items, new Map(purchases.map((p) => [p.assetid, p])))
}

const REDLINE = 'AK-47 | Redline (Field-Tested)'
const CASE = 'Kilowatt Case'

describe('planImport', () => {
  it('matches an asset id, and does not fall back to the name when it is gone', () => {
    const p = plan(`assetid,name,price\n11,${REDLINE},5\n99,"${REDLINE}",6`, [item('11', REDLINE, 0.2)])
    expect(p.rows.map((r) => [r.status, r.assetid, r.reason])).toEqual([
      ['new', '11', undefined],
      ['unmatched', undefined, 'not in your inventory'],
    ])
    expect(p.writes).toEqual([{ assetid: '11', market_hash_name: REDLINE, float_value: 0.2, paid_cents: 500, paid_at: null, source: null, notes: null }])
  })

  it('matches a unique name through the normalised key, and reports a missing one', () => {
    const p = plan('name,wear,price\nak-47 | redline,FT,5\nAWP | Nope,FN,1', [item('11', REDLINE, 0.2)])
    expect(p.rows.map((r) => [r.status, r.reason])).toEqual([
      ['new', undefined],
      ['unmatched', 'no item called "awp | nope (fn)"'],
    ])
  })

  it('matches name + float at the typed precision, truncated or rounded', () => {
    const items = [item('1', REDLINE, 0.27259123), item('2', REDLINE, 0.31)]
    expect(plan(`name,float,price\n${REDLINE},0.2725,5`, items).rows[0]).toMatchObject({ status: 'new', assetid: '1' })
    expect(plan(`name,float,price\n${REDLINE},"0,2726",5`, items).rows[0]).toMatchObject({ status: 'new', assetid: '1' })
    expect(plan(`name,float,price\n${REDLINE},0.5,5`, items).rows[0]).toMatchObject({ status: 'unmatched', reason: 'no copy with float 0.5' })
    expect(plan(`name,float,price\n${REDLINE},0.3,5`, items).rows[0]).toMatchObject({ status: 'ambiguous', reason: expect.stringMatching(/0.27259123, 0.31/) })
  })

  it('asks for the float when copies have floats', () => {
    const p = plan(`name,price\n${REDLINE},5`, [item('1', REDLINE, 0.2), item('2', REDLINE, 0.3)])
    expect(p.rows[0]).toMatchObject({ status: 'ambiguous', reason: '2 copies, add the float' })
  })

  it('fills float-less copies in asset id order, also when floats are 0 (charms)', () => {
    const charms = [item('30', 'Charm | Lil SAS', 0), item('4', 'Charm | Lil SAS', 0)]
    const p = plan('name,price\nCharm | Lil SAS,1\nCharm | Lil SAS,2\nCharm | Lil SAS,3', charms)
    expect(p.rows.map((r) => [r.status, r.assetid, r.reason])).toEqual([
      ['new', '30', undefined],
      ['new', '4', undefined],
      ['unmatched', undefined, 'more rows than copies'],
    ])
  })

  it('expands a quantity and reports one line', () => {
    const cases = [item('1', CASE), item('2', CASE), item('3', CASE)]
    const p = plan(`name,price,qty\n${CASE},0.5,5`, cases)
    expect(p.summary).toMatchObject({ new: 3, unmatched: 2 })
    expect(p.rows).toEqual([{ line: 2, name: CASE, status: 'unmatched', reason: '3 of 5 copies matched, more rows than copies', paid_cents: 50, assetid: undefined, previous_paid_cents: undefined, paid_at: undefined }])
    expect(p.writes.map((w) => [w.assetid, w.paid_cents])).toEqual([['1', 50], ['2', 50], ['3', 50]])
  })

  it('marks a second row for the same asset as a duplicate', () => {
    const p = plan(`assetid,name,price\n1,,5\n,${REDLINE},6`, [item('1', REDLINE, 0.2)])
    expect(p.rows[1]).toMatchObject({ status: 'ambiguous', reason: 'same item as line 2' })
  })

  it('compares with stored purchases: new, update, override, unchanged', () => {
    const items = [item('1', 'A'), item('2', 'B'), item('3', 'C'), item('4', 'D')]
    const stored = [purchase('2', { paid_cents: 100 }), purchase('3', { paid_cents: 100, origin: 'manual' }), purchase('4', { paid_cents: 400 })]
    const p = plan('name,price\nA,1\nB,2\nC,3\nD,4', items, stored)
    expect(p.rows.map((r) => [r.status, r.previous_paid_cents])).toEqual([
      ['new', undefined],
      ['update', 100],
      ['override', 100],
      ['unchanged', 400],
    ])
    expect(p.summary).toEqual({ new: 1, update: 1, override: 1, unchanged: 1, ambiguous: 0, unmatched: 0, invalid: 0 })
    expect(p.writes.map((w) => w.assetid)).toEqual(['1', '2', '3'])
  })

  it('keeps fields the file leaves out or blank', () => {
    const stored = [purchase('1', { paid_cents: 500, paid_at: '2026-01-02', source: 'trade', notes: 'mine', origin: 'manual' })]
    const p = plan('name,price,source\nA,5,', [item('1', 'A')], stored)
    expect(p.rows[0].status).toBe('unchanged')
    const q = plan('name,price,notes\nA,6,new note', [item('1', 'A')], stored)
    expect(q.writes[0]).toMatchObject({ paid_cents: 600, paid_at: '2026-01-02', source: 'trade', notes: 'new note' })
  })

  it('is idempotent: the same file after a commit changes nothing', () => {
    const items = [item('1', CASE), item('2', CASE), item('3', REDLINE, 0.2)]
    const csv = `name,price,float,date\n${CASE},1,,1/2/2026\n${CASE},2,,\n${REDLINE},3,0.2,`
    const first = plan(csv, items)
    const stored = first.writes.map((w) => purchase(w.assetid, { ...w, origin: 'import' }))
    expect(plan(csv, items, stored).summary).toMatchObject({ unchanged: 3, new: 0, update: 0 })
  })

  it('lists invalid rows in line order with the rest', () => {
    const p = plan('name,price\nA,1\nB,$2', [item('1', 'A')])
    expect(p.rows.map((r) => [r.line, r.status])).toEqual([[2, 'new'], [3, 'invalid']])
    expect(p.summary.invalid).toBe(1)
  })

  it('uses a typed shape for rows', () => {
    const r: CsvPurchase = { line: 1, name: 'A', key: 'a', assetid: null, float: null, paid_cents: 0, qty: 1 }
    expect(planImport({ rows: [r], invalid: [] }, [item('1', 'A')], new Map()).summary.new).toBe(1)
  })
})
